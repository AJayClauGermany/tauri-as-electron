/**
 * Helpers shared by the files of Node's `crypto` (crypto.js, crypto-cipher.js,
 * crypto-keys.js, …): argument conversion, Node-style errors and the hash
 * table.
 */
import { md5, sha1, ripemd160 } from '@noble/hashes/legacy.js'
import { sha224, sha256, sha384, sha512, sha512_224, sha512_256 } from '@noble/hashes/sha2.js'
import { sha3_224, sha3_256, sha3_384, sha3_512, shake128, shake256 } from '@noble/hashes/sha3.js'
import { NotImplementedError } from '../internal/runtime.js'
import { Buffer } from './buffer.js'

export const ALGORITHMS = {
  md5, sha1, ripemd160, rmd160: ripemd160, sha224, sha256, sha384, sha512,
  'sha512-224': sha512_224, 'sha512-256': sha512_256,
  'sha3-224': sha3_224, 'sha3-256': sha3_256, 'sha3-384': sha3_384, 'sha3-512': sha3_512,
  shake128, shake256,
}

export const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

export function codedError(Ctor, code, message) {
  const error = new Ctor(message)
  error.code = code
  return error
}

const OPENSSL_PREFIXES = { 'rsa routines': 'RSA_', 'digital envelope routines': 'EVP_', 'asn1 encoding routines': 'ASN1_', 'elliptic curve routines': 'EC_', 'Diffie-Hellman routines': 'DH_' }

/** An error shaped like the ones OpenSSL raises through Node (`error:1C800064:Provider routines::bad decrypt`, code `ERR_OSSL_BAD_DECRYPT`). */
export function opensslError(number, library, reason) {
  const error = codedError(Error, `ERR_OSSL_${OPENSSL_PREFIXES[library] ?? ''}${reason.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`, `error:${number}:${library}::${reason}`)
  error.library = library
  error.reason = reason
  return error
}

/** What Node throws for a key or a structure OpenSSL cannot decode. */
export const unsupportedKey = () => opensslError('1E08010C', 'DECODER routines', 'unsupported')

/** How Node describes a received value in ERR_INVALID_ARG_TYPE messages. */
export function received(value) {
  if (value == null) return `Received ${value}`
  if (typeof value === 'function') return `Received function ${value.name}`
  if (typeof value === 'object') return value.constructor?.name ? `Received an instance of ${value.constructor.name}` : 'Received an object'
  const shown = typeof value === 'string' ? `'${value.length > 28 ? `${value.slice(0, 25)}...` : value}'` : String(value)
  return `Received type ${typeof value} (${shown})`
}

export const invalidArgType = (name, expected, value) => codedError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" ${name.includes('.') ? 'property' : 'argument'} must be ${expected}. ${received(value)}`)

/** A value the way Node shows it in ERR_INVALID_ARG_VALUE messages. */
function inspected(value) {
  if (typeof value === 'string') return `'${value}'`
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'object' && value !== null) return Array.isArray(value) ? '[Array]' : '[Object]'
  return String(value)
}

export const invalidArgValue = (name, value, why = 'is invalid') => codedError(TypeError, 'ERR_INVALID_ARG_VALUE', `The ${name.includes('.') ? 'property' : 'argument'} '${name}' ${why}. Received ${inspected(value)}`)

/** ERR_INVALID_ARG_VALUE for a value outside a list. */
export const notOneOf = (name, value, allowed) => invalidArgValue(name, value, `must be one of: ${allowed.map((item) => (typeof item === 'string' ? `'${item}'` : String(item))).join(', ')}`)

/** The key of ALGORITHMS for a Node digest name (`'SHA256'`, `'sha-256'`, `'RSA-SHA256'`, `'sha256WithRSAEncryption'`). */
export function hashName(name) {
  if (typeof name !== 'string') throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "algorithm" argument must be of type string. Received ${typeof name}`)
  const key = name.toLowerCase().replace(/^rsa-/, '').replace(/withrsaencryption$/, '').replace(/^sha-(\d)/, 'sha$1').replace(/^sha(\d+)\/(\d+)$/, 'sha$1-$2')
  if (!hasOwn(ALGORITHMS, key)) throw codedError(Error, 'ERR_OSSL_EVP_UNSUPPORTED', 'Digest method not supported')
  return key === 'rmd160' ? 'ripemd160' : key
}

/** The noble hash for a Node algorithm name. */
export function algorithm(name) {
  return ALGORITHMS[hashName(name)]
}

const BASE64URL = 'base64url'

/** `Buffer.from(string, encoding)`, plus `base64url` (which the `buffer` package lacks). */
export function decode(string, encoding) {
  const name = encoding && encoding !== 'buffer' ? String(encoding).toLowerCase() : 'utf8'
  return Buffer.from(string, name === BASE64URL ? 'base64' : name)
}

/** `buffer.toString(encoding)`, plus `base64url`. */
export function encode(buffer, encoding) {
  if (String(encoding).toLowerCase() === BASE64URL) return buffer.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
  return buffer.toString(encoding)
}

/** string / Buffer / TypedArray / DataView / ArrayBuffer → bytes. */
export function bytes(data, encoding, name = 'data') {
  if (typeof data === 'string') return decode(data, encoding)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (data instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)) return new Uint8Array(data)
  throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ${data === null ? 'null' : typeof data}`)
}

/** Bytes as a Buffer over the same memory. */
export function buffer(view) {
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength)
}

/** Bytes → a Buffer, or a string when an encoding other than `'buffer'` is given. */
export function output(digest, encoding) {
  const result = buffer(digest)
  return encoding && encoding !== 'buffer' ? encode(result, encoding) : result
}

export const later = (fn) => setTimeout(fn, 0)

/** Run `fn` now and deliver its result (or its exception) to a Node-style callback, asynchronously. */
export function callbackify(fn, callback) {
  let result
  try {
    result = fn()
  } catch (error) {
    later(() => callback(error))
    return
  }
  later(() => callback(null, result))
}

export function checkCallback(callback) {
  if (typeof callback !== 'function') throw invalidArgType('callback', 'of type function', callback)
}

/** Fill a view with random bytes in chunks: getRandomValues takes at most 65536 bytes at a time. */
export function fillRandom(view) {
  for (let offset = 0; offset < view.length; offset += 65536) {
    globalThis.crypto.getRandomValues(view.subarray(offset, Math.min(view.length, offset + 65536)))
  }
  return view
}

export const randomBytes = (size) => fillRandom(new Uint8Array(size))

export function concat(...arrays) {
  const result = new Uint8Array(arrays.reduce((total, array) => total + array.length, 0))
  let offset = 0
  for (const array of arrays) {
    result.set(array, offset)
    offset += array.length
  }
  return result
}

/** Compare two byte arrays without an early exit. */
export function equalBytes(a, b) {
  if (a.length !== b.length) return false
  let difference = 0
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i]
  return difference === 0
}

/** A function that throws NotImplementedError (reason `unimplemented`) for a part of `crypto` that is still missing. */
export function notYet(name, hint = 'Use crypto.subtle (Web Crypto) meanwhile.') {
  return () => {
    throw new NotImplementedError(`crypto.${name}`, { reason: 'unimplemented', hint })
  }
}

export { NotImplementedError }
