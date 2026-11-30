/**
 * Node's `crypto.createCipheriv` / `createDecipheriv`, in JavaScript and
 * synchronous like Node's (Web Crypto's AES is async and one-shot):
 *
 * - AES-128/192/256 in CBC, ECB, CTR, CFB, CFB8, OFB and GCM, built on the
 *   AES block function of @noble/ciphers so that `update()` streams (it
 *   returns exactly the bytes Node returns at each call);
 * - ChaCha20-Poly1305 and plain ChaCha20, on @noble/ciphers' ChaCha20 and
 *   Poly1305.
 *
 * `Cipheriv` and `Decipheriv` are stream Transforms with `update()` /
 * `final()`, `setAutoPadding()`, `setAAD()`, `getAuthTag()` / `setAuthTag()`.
 */
import { unsafe } from '@noble/ciphers/aes.js'
import { chacha20 } from '@noble/ciphers/chacha.js'
import { ghash } from '@noble/ciphers/_polyval.js'
import { poly1305 } from '@noble/ciphers/_poly1305.js'
import { Transform } from './stream.js'
import { bytes, buffer, codedError, concat, encode, equalBytes, invalidArgType, opensslError } from './crypto-util.js'

const BLOCK = 16
const EMPTY = new Uint8Array(0)

// --- the cipher table ----------------------------------------------------------------------------

/** name → { name (as getCipherInfo reports it), mode, engine, nid, blockSize, ivLength, keyLength } */
const CIPHERS = new Map()
/** The names getCiphers() lists, in Node's spelling. */
const NAMES = []

function define(listed, info, aliases = []) {
  NAMES.push(listed, ...aliases)
  for (const name of [listed, info.name, ...aliases]) CIPHERS.set(name.toLowerCase(), info)
}

const AES_NIDS = {
  128: { ecb: 418, cbc: 419, ofb: 420, cfb: 421, cfb8: 653, ctr: 904, gcm: 895 },
  192: { ecb: 422, cbc: 423, ofb: 424, cfb: 425, cfb8: 654, ctr: 905, gcm: 898 },
  256: { ecb: 426, cbc: 427, ofb: 428, cfb: 429, cfb8: 655, ctr: 906, gcm: 901 },
}

for (const bits of [128, 192, 256]) {
  const keyLength = bits / 8
  for (const engine of ['cbc', 'cfb', 'cfb8', 'ctr', 'ecb', 'gcm', 'ofb']) {
    const nid = AES_NIDS[bits][engine]
    const listed = `aes-${bits}-${engine}`
    if (engine === 'cbc') define(listed, { name: listed, mode: 'cbc', engine, nid, blockSize: BLOCK, ivLength: BLOCK, keyLength }, [`aes${bits}`])
    else if (engine === 'ecb') define(listed, { name: listed, mode: 'ecb', engine, nid, blockSize: BLOCK, keyLength })
    else if (engine === 'gcm') define(listed, { name: `id-aes${bits}-gcm`, mode: 'gcm', engine, nid, blockSize: 1, ivLength: 12, keyLength }, [`id-aes${bits}-GCM`])
    else define(listed, { name: listed, mode: engine === 'cfb8' ? 'cfb' : engine, engine, nid, blockSize: 1, ivLength: BLOCK, keyLength })
  }
}
define('chacha20', { name: 'chacha20', mode: 'stream', engine: 'chacha20', nid: 1019, ivLength: 16, keyLength: 32 })
define('chacha20-poly1305', { name: 'chacha20-poly1305', mode: 'stream', engine: 'chacha20-poly1305', nid: 1018, ivLength: 12, keyLength: 32 })
NAMES.sort()

/** `crypto.getCiphers()`: the ciphers createCipheriv accepts here (Node lists many more). */
export const getCiphers = () => [...NAMES]

function publicInfo(info, ivLength) {
  const { name, mode, nid, blockSize, keyLength } = info
  const result = { mode, name, nid }
  if (blockSize !== undefined) result.blockSize = blockSize
  if (info.ivLength !== undefined) result.ivLength = ivLength ?? info.ivLength
  result.keyLength = keyLength
  return result
}

/** `crypto.getCipherInfo(nameOrNid, [{ keyLength, ivLength }])`. */
export function getCipherInfo(nameOrNid, options) {
  if (typeof nameOrNid !== 'string' && typeof nameOrNid !== 'number') throw invalidArgType('nameOrNid', 'one of type string or number', nameOrNid)
  if (options !== undefined && (options === null || typeof options !== 'object')) throw invalidArgType('options', 'of type object', options)
  const info = typeof nameOrNid === 'string' ? CIPHERS.get(nameOrNid.toLowerCase()) : [...CIPHERS.values()].find((entry) => entry.nid === nameOrNid)
  if (!info) return undefined
  const { keyLength, ivLength } = options ?? {}
  if (keyLength !== undefined && keyLength !== info.keyLength) return undefined
  if (ivLength !== undefined) {
    // Only the AEAD modes accept another IV length (GCM: any length from 1 byte).
    if (info.engine === 'gcm' ? !(Number.isInteger(ivLength) && ivLength >= 1) : ivLength !== info.ivLength) return undefined
  }
  return publicInfo(info, ivLength)
}

// --- AES engines ---------------------------------------------------------------------------------

/** CBC and ECB: whole blocks, PKCS#7 padding in final() unless setAutoPadding(false). */
class BlockEngine {
  constructor(info, key, iv, decrypt) {
    this.chained = info.engine === 'cbc'
    this.decrypt = decrypt
    this.xk = decrypt ? unsafe.expandKeyDecLE(key) : unsafe.expandKeyLE(key)
    this.previous = this.chained ? Uint8Array.from(iv) : null
    this.pending = EMPTY
    this.padding = true
    this.block = new Uint8Array(BLOCK)
  }

  /** Transform `count` whole blocks of `input`. */
  blocks(input, count) {
    const { block, xk, previous, chained } = this
    const out = new Uint8Array(count * BLOCK)
    for (let offset = 0; offset < out.length; offset += BLOCK) {
      if (this.decrypt) {
        for (let i = 0; i < BLOCK; i++) block[i] = input[offset + i]
        unsafe.decryptBlock(xk, block)
        if (chained) {
          for (let i = 0; i < BLOCK; i++) {
            out[offset + i] = block[i] ^ previous[i]
            previous[i] = input[offset + i]
          }
        } else {
          out.set(block, offset)
        }
      } else {
        if (chained) for (let i = 0; i < BLOCK; i++) block[i] = input[offset + i] ^ previous[i]
        else for (let i = 0; i < BLOCK; i++) block[i] = input[offset + i]
        unsafe.encryptBlock(xk, block)
        out.set(block, offset)
        if (chained) previous.set(block)
      }
    }
    return out
  }

  update(data) {
    const input = this.pending.length ? concat(this.pending, data) : data
    let count = Math.floor(input.length / BLOCK)
    // A padded decryption keeps the last whole block back: it may be the padding block.
    if (this.decrypt && this.padding && count > 0 && input.length % BLOCK === 0) count -= 1
    const out = count ? this.blocks(input, count) : EMPTY
    this.pending = input.slice(count * BLOCK)
    return out
  }

  final() {
    const { pending } = this
    if (!this.padding) {
      if (pending.length % BLOCK) throw opensslError('1C80006B', 'Provider routines', 'wrong final block length')
      return pending.length ? this.blocks(pending, 1) : EMPTY
    }
    if (!this.decrypt) {
      const padded = new Uint8Array(BLOCK).fill(BLOCK - pending.length)
      padded.set(pending)
      return this.blocks(padded, 1)
    }
    if (pending.length !== BLOCK) throw opensslError('1C80006B', 'Provider routines', 'wrong final block length')
    const last = this.blocks(pending, 1)
    const pad = last[BLOCK - 1]
    let bad = pad < 1 || pad > BLOCK ? 1 : 0
    for (let i = 1; i <= BLOCK; i++) if (i <= pad && last[BLOCK - i] !== pad) bad |= 1
    if (bad) throw opensslError('1C800064', 'Provider routines', 'bad decrypt')
    return last.slice(0, BLOCK - pad)
  }
}

/** Big-endian increment of the last `width` bytes of a counter block. */
function increment(counter, width) {
  for (let i = BLOCK - 1; i >= BLOCK - width; i--) {
    counter[i] = (counter[i] + 1) & 0xff
    if (counter[i] !== 0) break
  }
}

/** CTR, OFB, CFB and CFB8: a keystream XORed onto the data, any length at each update(). */
class StreamEngine {
  constructor(info, key, iv, decrypt) {
    this.kind = info.engine
    this.decrypt = decrypt
    this.xk = unsafe.expandKeyLE(key)
    this.register = Uint8Array.from(iv)
    this.keystream = new Uint8Array(BLOCK)
    this.position = BLOCK
  }

  refill() {
    const { keystream, register, xk } = this
    keystream.set(register)
    unsafe.encryptBlock(xk, keystream)
    if (this.kind === 'ctr') increment(register, BLOCK)
    else if (this.kind === 'ofb') register.set(keystream)
    this.position = 0
  }

  update(data) {
    const out = new Uint8Array(data.length)
    const { keystream, register, kind, decrypt } = this
    if (kind === 'cfb8') {
      for (let i = 0; i < data.length; i++) {
        this.refill()
        out[i] = data[i] ^ keystream[0]
        register.copyWithin(0, 1)
        register[BLOCK - 1] = decrypt ? data[i] : out[i]
      }
      return out
    }
    const feedback = kind === 'cfb'
    for (let i = 0; i < data.length; i++) {
      if (this.position === BLOCK) this.refill()
      out[i] = data[i] ^ keystream[this.position]
      // CFB: the next keystream block is the encryption of this ciphertext block.
      if (feedback) register[this.position] = decrypt ? data[i] : out[i]
      this.position += 1
    }
    return out
  }

  final() {
    return EMPTY
  }
}

/** Feeds a MAC that wants whole blocks (GHASH pads every update() to 16 bytes). */
class BlockFeeder {
  constructor(mac) {
    this.mac = mac
    this.pending = EMPTY
    this.length = 0
  }

  update(data) {
    this.length += data.length
    const input = this.pending.length ? concat(this.pending, data) : data
    const whole = input.length - (input.length % BLOCK)
    if (whole) this.mac.update(input.subarray(0, whole))
    this.pending = input.slice(whole)
  }

  /** Zero-pad what is left to a whole block. */
  pad() {
    if (this.pending.length) {
      const block = new Uint8Array(BLOCK)
      block.set(this.pending)
      this.mac.update(block)
      this.pending = EMPTY
    }
  }
}

function lengthBlock(aadLength, dataLength, littleEndian) {
  const block = new Uint8Array(BLOCK)
  const view = new DataView(block.buffer)
  view.setBigUint64(0, BigInt(aadLength) * (littleEndian ? 1n : 8n), littleEndian)
  view.setBigUint64(8, BigInt(dataLength) * (littleEndian ? 1n : 8n), littleEndian)
  return block
}

/** AES-GCM (NIST SP 800-38D): CTR with a 32-bit counter, GHASH over the AAD and the ciphertext. */
class GcmEngine {
  constructor(info, key, iv, decrypt) {
    this.decrypt = decrypt
    this.xk = unsafe.expandKeyLE(key)
    const h = unsafe.encryptBlock(this.xk, new Uint8Array(BLOCK))
    const j0 = new Uint8Array(BLOCK)
    if (iv.length === 12) {
      j0.set(iv)
      j0[BLOCK - 1] = 1
    } else {
      const feeder = new BlockFeeder(ghash.create(h))
      feeder.update(iv)
      feeder.pad()
      feeder.mac.update(lengthBlock(0, iv.length, false))
      j0.set(feeder.mac.digest())
    }
    this.mask = unsafe.encryptBlock(this.xk, Uint8Array.from(j0))
    this.counter = j0
    this.keystream = new Uint8Array(BLOCK)
    this.position = BLOCK
    this.aad = new BlockFeeder(ghash.create(h))
    this.data = new BlockFeeder(this.aad.mac)
    this.started = false
  }

  setAAD(aad) {
    this.aad.update(aad)
  }

  update(data) {
    if (!this.started) {
      this.aad.pad()
      this.started = true
    }
    const out = new Uint8Array(data.length)
    const { keystream, counter, xk } = this
    for (let i = 0; i < data.length; i++) {
      if (this.position === BLOCK) {
        increment(counter, 4)
        keystream.set(counter)
        unsafe.encryptBlock(xk, keystream)
        this.position = 0
      }
      out[i] = data[i] ^ keystream[this.position++]
    }
    this.data.update(this.decrypt ? data : out)
    return out
  }

  final() {
    if (!this.started) this.aad.pad()
    this.data.pad()
    const mac = this.aad.mac
    mac.update(lengthBlock(this.aad.length, this.data.length, false))
    const tag = mac.digest()
    for (let i = 0; i < BLOCK; i++) tag[i] ^= this.mask[i]
    this.tag = tag
    return EMPTY
  }
}

// --- ChaCha20 ------------------------------------------------------------------------------------

const CHACHA_BLOCK = 64

/** ChaCha20 as a stream: `counter` is the number of the next 64-byte keystream block. */
class ChaChaStream {
  constructor(key, nonce, counter) {
    this.key = Uint8Array.from(key)
    this.nonce = Uint8Array.from(nonce)
    this.counter = counter
    this.keystream = EMPTY
  }

  update(data) {
    const out = new Uint8Array(data.length)
    let offset = 0
    const take = Math.min(this.keystream.length, data.length)
    for (; offset < take; offset++) out[offset] = data[offset] ^ this.keystream[offset]
    this.keystream = this.keystream.subarray(take)
    const whole = data.length - offset - ((data.length - offset) % CHACHA_BLOCK)
    if (whole) {
      out.set(chacha20(this.key, this.nonce, data.slice(offset, offset + whole), undefined, this.counter), offset)
      this.counter += whole / CHACHA_BLOCK
      offset += whole
    }
    if (offset < data.length) {
      const block = chacha20(this.key, this.nonce, new Uint8Array(CHACHA_BLOCK), undefined, this.counter++)
      const rest = data.length - offset
      for (let i = 0; i < rest; i++) out[offset + i] = data[offset + i] ^ block[i]
      this.keystream = block.subarray(rest)
    }
    return out
  }
}

/** Node's `chacha20`: a 16-byte IV, the little-endian block counter then the 12-byte nonce. */
class ChaChaEngine {
  constructor(info, key, iv) {
    this.stream = new ChaChaStream(key, iv.subarray(4), new DataView(iv.buffer, iv.byteOffset, 4).getUint32(0, true))
  }

  update(data) {
    return this.stream.update(data)
  }

  final() {
    return EMPTY
  }
}

/** ChaCha20-Poly1305 (RFC 8439). */
class ChaChaPolyEngine {
  constructor(info, key, iv, decrypt) {
    this.decrypt = decrypt
    const polyKey = chacha20(Uint8Array.from(key), Uint8Array.from(iv), new Uint8Array(32), undefined, 0)
    this.mac = poly1305.create(polyKey)
    this.stream = new ChaChaStream(key, iv, 1)
    this.aadLength = 0
    this.dataLength = 0
    this.started = false
  }

  pad(length) {
    if (length % BLOCK) this.mac.update(new Uint8Array(BLOCK - (length % BLOCK)))
  }

  setAAD(aad) {
    this.aadLength += aad.length
    this.mac.update(aad)
  }

  start() {
    if (this.started) return
    this.started = true
    this.pad(this.aadLength)
  }

  update(data) {
    this.start()
    const out = this.stream.update(data)
    this.dataLength += data.length
    this.mac.update(this.decrypt ? data : out)
    return out
  }

  final() {
    this.start()
    this.pad(this.dataLength)
    this.mac.update(lengthBlock(this.aadLength, this.dataLength, true))
    this.tag = this.mac.digest()
    return EMPTY
  }
}

const ENGINES = {
  cbc: BlockEngine, ecb: BlockEngine, ctr: StreamEngine, ofb: StreamEngine, cfb: StreamEngine, cfb8: StreamEngine,
  gcm: GcmEngine, chacha20: ChaChaEngine, 'chacha20-poly1305': ChaChaPolyEngine,
}

// --- string output -------------------------------------------------------------------------------

const ENCODINGS = {
  utf8: 'utf8', 'utf-8': 'utf8', hex: 'hex', base64: 'base64', base64url: 'base64url', latin1: 'latin1', binary: 'latin1', ascii: 'ascii',
  ucs2: 'utf16le', 'ucs-2': 'utf16le', utf16le: 'utf16le', 'utf-16le': 'utf16le',
}

function normalizeEncoding(encoding) {
  const name = ENCODINGS[String(encoding).toLowerCase()]
  if (!name) throw codedError(TypeError, 'ERR_UNKNOWN_ENCODING', `Unknown encoding: ${encoding}`)
  return name
}

/**
 * Bytes → string over several update() calls, as Node's ciphers do with a
 * StringDecoder: a character (or a base64 group) cut by a call is completed
 * by the next one.
 */
class OutputDecoder {
  constructor(encoding) {
    this.encoding = encoding
    this.pending = EMPTY
    // ignoreBOM: a leading U+FEFF is data, as in Node
    if (encoding === 'utf8' || encoding === 'utf16le') this.text = new TextDecoder(encoding === 'utf8' ? 'utf-8' : 'utf-16le', { ignoreBOM: true })
  }

  write(data) {
    if (this.text) return this.text.decode(data, { stream: true })
    if (this.encoding === 'base64' || this.encoding === 'base64url') {
      const input = this.pending.length ? concat(this.pending, data) : data
      const whole = input.length - (input.length % 3)
      this.pending = input.slice(whole)
      return encode(buffer(input.subarray(0, whole)), this.encoding)
    }
    return buffer(data).toString(this.encoding)
  }

  end(data) {
    if (this.text) return this.text.decode(data)
    const input = this.pending.length ? concat(this.pending, data) : data
    this.pending = EMPTY
    return encode(buffer(input), this.encoding)
  }
}

// --- Cipheriv / Decipheriv -----------------------------------------------------------------------

const invalidState = (operation) => codedError(Error, 'ERR_CRYPTO_INVALID_STATE', operation ? `Invalid state for operation ${operation}` : 'Invalid state')
const invalidTagLength = (length) => codedError(TypeError, 'ERR_CRYPTO_INVALID_AUTH_TAG', `Invalid authentication tag length: ${length}`)

const isAead = (info) => info.engine === 'gcm' || info.engine === 'chacha20-poly1305'

function validTagLength(info, length) {
  if (!Number.isInteger(length)) return false
  if (info.engine === 'gcm') return length === 4 || length === 8 || (length >= 12 && length <= 16)
  return length >= 1 && length <= 16
}

/** A key argument: string, bytes, or a secret KeyObject. */
function keyBytes(key) {
  if (key && typeof key === 'object' && key.type === 'secret' && typeof key.export === 'function') return bytes(key.export())
  if (typeof key === 'string' || ArrayBuffer.isView(key) || key instanceof ArrayBuffer) return bytes(key)
  if (key && typeof key === 'object' && typeof key.type === 'string' && typeof key.export === 'function') {
    throw codedError(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', `Invalid key object type ${key.type}, expected secret.`)
  }
  throw invalidArgType('key', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey', key)
}

class CipherBase extends Transform {
  constructor(cipher, key, iv, options, decrypt) {
    super(options)
    if (typeof cipher !== 'string') throw invalidArgType('cipher', 'of type string', cipher)
    const keyData = keyBytes(key)
    if (iv !== null && typeof iv !== 'string' && !ArrayBuffer.isView(iv) && !(iv instanceof ArrayBuffer)) {
      throw invalidArgType('iv', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', iv)
    }
    const ivData = iv === null ? EMPTY : bytes(iv)
    const info = CIPHERS.get(cipher.toLowerCase())
    if (!info) throw codedError(Error, 'ERR_CRYPTO_UNKNOWN_CIPHER', 'Unknown cipher')
    const authTagLength = options?.authTagLength
    if (isAead(info) && authTagLength !== undefined && !validTagLength(info, authTagLength)) throw invalidTagLength(authTagLength)
    if (keyData.length !== info.keyLength) throw codedError(RangeError, 'ERR_CRYPTO_INVALID_KEYLEN', 'Invalid key length')
    const ivValid = info.engine === 'gcm' ? ivData.length >= 1 : ivData.length === (info.ivLength ?? 0)
    if (!ivValid) throw codedError(TypeError, 'ERR_CRYPTO_INVALID_IV', 'Invalid initialization vector')

    this._info = info
    this._decrypt = decrypt
    this._engine = new ENGINES[info.engine](info, Uint8Array.from(keyData), ivData, decrypt)
    this._options = options
    this._decoder = null
    this._finalized = false
    this._updated = false
    this._authTagLength = isAead(info) ? authTagLength : undefined
    this._authTag = null
  }

  /** Bytes, or a string through one decoder so that the pieces of every update() join up. */
  _output(result, outputEncoding, last) {
    if (!outputEncoding || outputEncoding === 'buffer') return last && this._decoder ? this._decoder.end(result) : buffer(result)
    const encoding = normalizeEncoding(outputEncoding)
    if (!this._decoder) this._decoder = new OutputDecoder(encoding)
    else if (this._decoder.encoding !== encoding) throw new Error('Cannot change encoding')
    return last ? this._decoder.end(result) : this._decoder.write(result)
  }

  update(data, inputEncoding, outputEncoding) {
    if (typeof data !== 'string' && !ArrayBuffer.isView(data)) {
      throw invalidArgType('data', 'of type string or an instance of Buffer, TypedArray, or DataView', data)
    }
    if (this._finalized) throw invalidState('update')
    this._updated = true
    return this._output(this._engine.update(bytes(data, inputEncoding)), outputEncoding, false)
  }

  final(outputEncoding) {
    if (this._finalized) throw invalidState()
    this._finalized = true
    const engine = this._engine
    if (isAead(this._info) && this._decrypt && !this._authTag) throw new Error('Unsupported state or unable to authenticate data')
    const result = engine.final()
    if (isAead(this._info)) {
      if (this._decrypt) {
        if (!equalBytes(engine.tag.subarray(0, this._authTag.length), this._authTag)) throw new Error('Unsupported state or unable to authenticate data')
      } else {
        this._authTag = engine.tag.slice(0, this._authTagLength ?? BLOCK)
      }
    }
    return this._output(result, outputEncoding, true)
  }

  setAutoPadding(autoPadding = true) {
    if (this._finalized) throw invalidState('setAutoPadding')
    if (this._engine instanceof BlockEngine) this._engine.padding = Boolean(autoPadding)
    return this
  }

  setAAD(aad, options) {
    if (typeof aad === 'string') aad = bytes(aad, options?.encoding)
    else if (!ArrayBuffer.isView(aad)) throw invalidArgType('buffer', 'an instance of Buffer, TypedArray, or DataView', aad)
    if (!isAead(this._info) || this._finalized || this._updated) throw invalidState('setAAD')
    this._engine.setAAD(bytes(aad))
    return this
  }

  _transform(chunk, encoding, callback) {
    let result
    try {
      result = this.update(chunk, encoding)
    } catch (error) {
      callback(error)
      return
    }
    this.push(result)
    callback()
  }

  _flush(callback) {
    let result
    try {
      result = this.final()
    } catch (error) {
      callback(error)
      return
    }
    this.push(result)
    callback()
  }
}

/** Node's Cipheriv: `update()` / `final()`, or written to and read from as a stream. */
export class Cipheriv extends CipherBase {
  constructor(cipher, key, iv, options) {
    super(cipher, key, iv, options, false)
  }

  getAuthTag() {
    if (!isAead(this._info) || !this._finalized || !this._authTag) throw invalidState('getAuthTag')
    return buffer(Uint8Array.from(this._authTag))
  }
}

/** Node's Decipheriv. */
export class Decipheriv extends CipherBase {
  constructor(cipher, key, iv, options) {
    super(cipher, key, iv, options, true)
  }

  setAuthTag(tag, encoding) {
    if (typeof tag === 'string') tag = bytes(tag, encoding)
    else if (!ArrayBuffer.isView(tag)) throw invalidArgType('buffer', 'of type string or an instance of Buffer, TypedArray, or DataView', tag)
    if (!isAead(this._info) || this._finalized || this._authTag) throw invalidState('setAuthTag')
    const data = Uint8Array.from(bytes(tag))
    if (!validTagLength(this._info, data.length) || (this._authTagLength !== undefined && this._authTagLength !== data.length)) throw invalidTagLength(data.length)
    this._authTag = data
    return this
  }
}

/** `crypto.createCipheriv(algorithm, key, iv, [options])`. */
export const createCipheriv = (cipher, key, iv, options) => new Cipheriv(cipher, key, iv, options)
/** `crypto.createDecipheriv(algorithm, key, iv, [options])`. */
export const createDecipheriv = (cipher, key, iv, options) => new Decipheriv(cipher, key, iv, options)
