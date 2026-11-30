/**
 * The little ASN.1 that keys need: a DER reader and writer (definite lengths,
 * the universal types of PKCS#1, PKCS#8, SPKI, SEC1 and X.509), PEM armor,
 * and big-endian integer conversion.
 */
import { Buffer } from './buffer.js'
import { concat, unsupportedKey } from './crypto-util.js'

export const TAG = Object.freeze({ INTEGER: 0x02, BIT_STRING: 0x03, OCTET_STRING: 0x04, NULL: 0x05, OID: 0x06, SEQUENCE: 0x30, SET: 0x31 })

// --- integers ------------------------------------------------------------------------------------

/** Big-endian bytes → BigInt. */
export function bytesToBigInt(bytes) {
  let hex = ''
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0')
  return hex ? BigInt(`0x${hex}`) : 0n
}

/** BigInt → big-endian bytes, left-padded with zeros to `length` (the minimal length when omitted). */
export function bigIntToBytes(value, length) {
  let hex = value.toString(16)
  if (hex.length % 2) hex = `0${hex}`
  const size = hex.length / 2
  if (length !== undefined && size > length) throw new RangeError('Integer too large')
  const result = new Uint8Array(length ?? size)
  const offset = result.length - size
  for (let i = 0; i < size; i++) result[offset + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return result
}

export function bitLength(value) {
  return value === 0n ? 0 : value.toString(2).length
}

// --- reading -------------------------------------------------------------------------------------

/**
 * The DER element at `offset`: `{ tag, value, raw, end }`, where `value` is
 * its contents, `raw` the whole element and `end` the offset after it.
 */
export function readElement(bytes, offset = 0) {
  if (offset + 2 > bytes.length) throw unsupportedKey()
  const tag = bytes[offset]
  if ((tag & 0x1f) === 0x1f) throw unsupportedKey()
  let length = bytes[offset + 1]
  let start = offset + 2
  if (length & 0x80) {
    const count = length & 0x7f
    if (count === 0 || count > 4 || start + count > bytes.length) throw unsupportedKey()
    length = 0
    for (let i = 0; i < count; i++) length = length * 256 + bytes[start + i]
    start += count
  }
  const end = start + length
  if (end > bytes.length) throw unsupportedKey()
  return { tag, value: bytes.subarray(start, end), raw: bytes.subarray(offset, end), end }
}

/** The elements inside a constructed element (or inside any bytes). */
export function readAll(bytes) {
  const elements = []
  for (let offset = 0; offset < bytes.length;) {
    const element = readElement(bytes, offset)
    elements.push(element)
    offset = element.end
  }
  return elements
}

/** The children of the SEQUENCE that `bytes` is (nothing may follow it). */
export function readSequence(bytes) {
  const element = readElement(bytes)
  if (element.tag !== TAG.SEQUENCE || element.end !== bytes.length) throw unsupportedKey()
  return readAll(element.value)
}

export function expectTag(element, tag) {
  if (!element || element.tag !== tag) throw unsupportedKey()
  return element
}

/** A non-negative INTEGER as a BigInt. */
export function readInteger(element) {
  expectTag(element, TAG.INTEGER)
  if (element.value.length === 0 || element.value[0] & 0x80) throw unsupportedKey()
  return bytesToBigInt(element.value)
}

/** An OBJECT IDENTIFIER as dotted decimals. */
export function readOid(element) {
  expectTag(element, TAG.OID)
  const { value } = element
  if (value.length === 0) throw unsupportedKey()
  const parts = []
  let current = 0n
  for (let i = 0; i < value.length; i++) {
    current = (current << 7n) | BigInt(value[i] & 0x7f)
    if (!(value[i] & 0x80)) {
      if (parts.length === 0) {
        const first = current < 80n ? current / 40n : 2n
        parts.push(first, current - first * 40n)
      } else {
        parts.push(current)
      }
      current = 0n
    }
  }
  return parts.join('.')
}

/** The bytes of a BIT STRING whose length is a whole number of bytes. */
export function readBitString(element) {
  expectTag(element, TAG.BIT_STRING)
  if (element.value.length === 0 || element.value[0] !== 0) throw unsupportedKey()
  return element.value.subarray(1)
}

export function readOctetString(element) {
  return expectTag(element, TAG.OCTET_STRING).value
}

// --- writing -------------------------------------------------------------------------------------

/** One DER element with the given tag and contents. */
export function der(tag, ...contents) {
  const value = contents.length === 1 ? contents[0] : concat(...contents)
  const { length } = value
  let header
  if (length < 0x80) {
    header = [tag, length]
  } else {
    const size = []
    for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) size.unshift(rest & 0xff)
    header = [tag, 0x80 | size.length, ...size]
  }
  const result = new Uint8Array(header.length + length)
  result.set(header)
  result.set(value, header.length)
  return result
}

export const sequence = (...items) => der(TAG.SEQUENCE, ...items)
export const octetString = (bytes) => der(TAG.OCTET_STRING, bytes)
export const bitString = (bytes) => der(TAG.BIT_STRING, new Uint8Array([0]), bytes)
export const nullValue = () => der(TAG.NULL, new Uint8Array(0))
/** `[n] EXPLICIT`. */
export const explicit = (number, ...items) => der(0xa0 | number, ...items)

/** A non-negative INTEGER. */
export function integer(value) {
  const bytes = bigIntToBytes(BigInt(value))
  return der(TAG.INTEGER, bytes.length === 0 ? new Uint8Array([0]) : bytes[0] & 0x80 ? concat(new Uint8Array([0]), bytes) : bytes)
}

export function oid(dotted) {
  const parts = dotted.split('.').map((part) => BigInt(part))
  const out = []
  const push = (number) => {
    const group = [Number(number & 0x7fn)]
    for (let rest = number >> 7n; rest > 0n; rest >>= 7n) group.unshift(Number(rest & 0x7fn) | 0x80)
    out.push(...group)
  }
  push(parts[0] * 40n + parts[1])
  for (const part of parts.slice(2)) push(part)
  return der(TAG.OID, new Uint8Array(out))
}

// --- PEM -----------------------------------------------------------------------------------------

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/

/**
 * The first PEM block of `text`: `{ label, headers, bytes }` (headers such as
 * `DEK-Info` of the legacy encrypted form), or undefined when there is none.
 */
export function pemDecode(text) {
  const match = PEM_BLOCK.exec(text)
  if (!match) return undefined
  const headers = {}
  let body = match[2]
  const lines = body.split(/\r?\n/)
  if (lines.some((line) => /^[A-Za-z-]+:\s/.test(line))) {
    const rest = []
    let last
    for (const line of lines) {
      const header = /^([A-Za-z-]+):\s*(.*)$/.exec(line)
      if (header) {
        last = header[1]
        headers[last] = header[2]
      } else if (last && /^\s+\S/.test(line) && rest.length === 0) {
        headers[last] += line.trim()
      } else {
        rest.push(line)
      }
    }
    body = rest.join('')
  }
  const base64 = body.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return undefined
  const decoded = Buffer.from(base64, 'base64')
  return { label: match[1], headers, bytes: new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength) }
}

/** PEM armor as OpenSSL writes it: 64 characters per line and a final newline. */
export function pemEncode(label, bytes, headers = '') {
  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  const lines = base64.match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${headers}${lines.join('\n')}\n-----END ${label}-----\n`
}
