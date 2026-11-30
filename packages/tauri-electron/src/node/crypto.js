/**
 * Node's `crypto`, in JavaScript and synchronous where Node is (Web Crypto is
 * async-only, so it backs nothing here but random values and the
 * asynchronous `generateKeyPair`):
 *
 * - hashes and HMAC (`createHash`, `createHmac`, `hash`), PBKDF2, HKDF and
 *   scrypt, from @noble/hashes;
 * - random values (`randomBytes`, `randomFill`, `randomInt`, `randomUUID`,
 *   `getRandomValues`) and `webcrypto` / `subtle` from the Web Crypto API;
 * - ciphers (`createCipheriv` / `createDecipheriv`: AES and ChaCha20), in
 *   crypto-cipher.js;
 * - keys (`KeyObject`, `createSecretKey` / `createPublicKey` /
 *   `createPrivateKey`: PEM, DER, JWK), in crypto-keys.js, and their
 *   generation, in crypto-keygen.js;
 * - signatures and RSA encryption (`createSign` / `createVerify`, `sign` /
 *   `verify`, `publicEncrypt` & co.), in crypto-sign.js;
 * - key agreement (`createECDH`, `diffieHellman`, `createDiffieHellman`), in
 *   crypto-dh.js;
 * - `timingSafeEqual`, `getHashes`, `getCiphers`, `getCurves`, `constants`.
 *
 * X.509 certificates (`X509Certificate`, `Certificate`), engines and FIPS mode
 * throw NotImplementedError (reason `unimplemented`).
 */
import { hmac } from '@noble/hashes/hmac.js'
import { pbkdf2 as noblePbkdf2, pbkdf2Async } from '@noble/hashes/pbkdf2.js'
import { hkdf as nobleHkdf } from '@noble/hashes/hkdf.js'
import { scrypt as nobleScrypt, scryptAsync } from '@noble/hashes/scrypt.js'
import { Buffer } from './buffer.js'
import { Transform } from './stream.js'
import { Cipheriv, Decipheriv, createCipheriv, createDecipheriv, getCipherInfo, getCiphers } from './crypto-cipher.js'
import {
  DiffieHellman, DiffieHellmanGroup, ECDH, createDiffieHellman, createDiffieHellmanGroup, createECDH, diffieHellman, getDiffieHellman,
} from './crypto-dh.js'
import {
  checkPrime, checkPrimeSync, generateKey, generateKeyPair, generateKeyPairSync, generateKeySync, generatePrime, generatePrimeSync,
} from './crypto-keygen.js'
import { KeyObject, createPrivateKey, createPublicKey, createSecretKey, getCurves, secretBytes } from './crypto-keys.js'
import {
  Sign, Verify, createSign, createVerify, privateDecrypt, privateEncrypt, publicDecrypt, publicEncrypt, sign, verify,
} from './crypto-sign.js'
import { NotImplementedError, algorithm, bytes, codedError, fillRandom, later, notYet, output } from './crypto-util.js'

const finalized = () => codedError(Error, 'ERR_CRYPTO_HASH_FINALIZED', 'Digest already called')

/** Node's Hash: `update()` / `digest()`, and a Transform stream (write data, read the digest). */
export class Hash extends Transform {
  constructor(name, options = {}) {
    super(options)
    const hash = algorithm(name)
    this._state = hash.create(options.outputLength ? { dkLen: options.outputLength } : undefined)
    this._done = false
  }

  update(data, inputEncoding) {
    if (this._done) throw finalized()
    this._state.update(bytes(data, inputEncoding))
    return this
  }

  digest(encoding) {
    if (this._done) throw finalized()
    this._done = true
    return output(this._state.digest(), encoding)
  }

  copy() {
    if (this._done) throw finalized()
    const copy = Object.create(Hash.prototype)
    Transform.call(copy)
    copy._state = this._state.clone()
    copy._done = false
    return copy
  }

  _transform(chunk, encoding, callback) {
    this._state.update(bytes(chunk, encoding))
    callback()
  }

  _flush(callback) {
    this.push(this.digest())
    callback()
  }
}

/** Node's Hmac. */
export class Hmac extends Transform {
  constructor(name, key, options = {}) {
    super(options)
    this._state = hmac.create(algorithm(name), secretBytes(key, options.encoding))
    this._done = false
  }

  update(data, inputEncoding) {
    if (this._done) throw finalized()
    this._state.update(bytes(data, inputEncoding))
    return this
  }

  digest(encoding) {
    if (this._done) throw finalized()
    this._done = true
    return output(this._state.digest(), encoding)
  }

  _transform(chunk, encoding, callback) {
    this._state.update(bytes(chunk, encoding))
    callback()
  }

  _flush(callback) {
    this.push(this.digest())
    callback()
  }
}

export const createHash = (name, options) => new Hash(name, options)
export const createHmac = (name, key, options) => new Hmac(name, key, options)

/** Node's one-shot `crypto.hash(algorithm, data, outputEncoding = 'hex')`. */
export function hash(name, data, outputEncoding = 'hex') {
  return output(algorithm(name)(bytes(data)), outputEncoding)
}

export function getHashes() {
  return ['md5', 'ripemd160', 'rmd160', 'sha1', 'sha224', 'sha256', 'sha3-224', 'sha3-256', 'sha3-384', 'sha3-512', 'sha384', 'sha512', 'sha512-224', 'sha512-256', 'shake128', 'shake256']
}

// --- random values ---------------------------------------------------------------------------------

export const webcrypto = globalThis.crypto
export const subtle = globalThis.crypto?.subtle

export function getRandomValues(array) {
  return globalThis.crypto.getRandomValues(array)
}

function checkSize(size, name = 'size') {
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 0 || size > 2 ** 31 - 1) {
    throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "${name}" is out of range. It must be >= 0 && <= 2147483647. Received ${size}`)
  }
}

/** `crypto.randomBytes(size, [callback])`. */
export function randomBytes(size, callback) {
  checkSize(size)
  const buffer = Buffer.alloc(size)
  fillRandom(buffer)
  if (typeof callback === 'function') {
    later(() => callback(null, buffer))
    return undefined
  }
  return buffer
}
export const pseudoRandomBytes = randomBytes
export const prng = randomBytes
export const rng = randomBytes

/** `crypto.randomFillSync(buffer, [offset], [size])`. */
export function randomFillSync(buffer, offset = 0, size) {
  const view = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const length = size ?? view.length - offset
  checkSize(offset, 'offset')
  checkSize(length)
  fillRandom(view.subarray(offset, offset + length))
  return buffer
}

/** `crypto.randomFill(buffer, [offset], [size], callback)`. */
export function randomFill(buffer, ...rest) {
  const callback = rest.pop()
  if (typeof callback !== 'function') throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function')
  let result
  try {
    result = randomFillSync(buffer, ...rest)
  } catch (error) {
    later(() => callback(error))
    return
  }
  later(() => callback(null, result))
}

/** `crypto.randomInt([min,] max, [callback])`: uniform, without modulo bias. */
export function randomInt(min, max, callback) {
  if (max === undefined || typeof max === 'function') {
    callback = max
    max = min
    min = 0
  }
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max <= min || max - min > 2 ** 48) {
    throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "max" is out of range. It must be greater than the value of "min" (${min}) and the range must be at most 2**48. Received ${max}`)
  }
  const range = max - min
  const limit = 2 ** 48 - (2 ** 48 % range)
  let value
  do {
    const b = fillRandom(new Uint8Array(6))
    value = b.reduce((acc, byte) => acc * 256 + byte, 0)
  } while (value >= limit)
  const result = min + (value % range)
  if (typeof callback === 'function') {
    later(() => callback(null, result))
    return undefined
  }
  return result
}

/** `crypto.randomUUID()`: a version 4 UUID. */
export function randomUUID() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const b = fillRandom(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** `crypto.timingSafeEqual(a, b)`. */
export function timingSafeEqual(a, b) {
  const x = bytes(a, undefined, 'buf1')
  const y = bytes(b, undefined, 'buf2')
  if (x.byteLength !== y.byteLength) throw codedError(RangeError, 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH', 'Input buffers must have the same byte length')
  let difference = 0
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i]
  return difference === 0
}

// --- key derivation ------------------------------------------------------------------------------

/** `crypto.pbkdf2Sync(password, salt, iterations, keylen, digest)`. */
export function pbkdf2Sync(password, salt, iterations, keylen, digest) {
  return output(noblePbkdf2(algorithm(digest), bytes(password, undefined, 'password'), bytes(salt, undefined, 'salt'), { c: iterations, dkLen: keylen }))
}

/** `crypto.pbkdf2(password, salt, iterations, keylen, digest, callback)`. */
export function pbkdf2(password, salt, iterations, keylen, digest, callback) {
  if (typeof callback !== 'function') throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function')
  Promise.resolve()
    .then(() => pbkdf2Async(algorithm(digest), bytes(password, undefined, 'password'), bytes(salt, undefined, 'salt'), { c: iterations, dkLen: keylen }))
    .then((key) => later(() => callback(null, output(key))), (error) => later(() => callback(error)))
}

/** `crypto.hkdfSync(digest, ikm, salt, info, keylen)`: an ArrayBuffer, as in Node. */
export function hkdfSync(digest, ikm, salt, info, keylen) {
  const key = nobleHkdf(algorithm(digest), secretBytes(ikm, undefined, 'ikm'), bytes(salt, undefined, 'salt'), bytes(info, undefined, 'info'), keylen)
  return key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength)
}

export function hkdf(digest, ikm, salt, info, keylen, callback) {
  let result
  try {
    result = hkdfSync(digest, ikm, salt, info, keylen)
  } catch (error) {
    later(() => callback(error))
    return
  }
  later(() => callback(null, result))
}

function scryptOptions(keylen, options = {}) {
  return {
    N: options.N ?? options.cost ?? 16384,
    r: options.r ?? options.blockSize ?? 8,
    p: options.p ?? options.parallelization ?? 1,
    maxmem: options.maxmem ?? 32 * 1024 * 1024,
    dkLen: keylen,
  }
}

/** `crypto.scryptSync(password, salt, keylen, [options])`. */
export function scryptSync(password, salt, keylen, options) {
  return output(nobleScrypt(bytes(password, undefined, 'password'), bytes(salt, undefined, 'salt'), scryptOptions(keylen, options)))
}

/** `crypto.scrypt(password, salt, keylen, [options], callback)`. */
export function scrypt(password, salt, keylen, options, callback) {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  Promise.resolve()
    .then(() => scryptAsync(bytes(password, undefined, 'password'), bytes(salt, undefined, 'salt'), scryptOptions(keylen, options)))
    .then((key) => later(() => callback(null, output(key))), (error) => later(() => callback(error)))
}

// --- ciphers, keys, signatures, key agreement ------------------------------------------------------

export {
  Cipheriv, Decipheriv, createCipheriv, createDecipheriv, getCipherInfo, getCiphers,
  KeyObject, createSecretKey, createPublicKey, createPrivateKey, getCurves,
  generateKeyPair, generateKeyPairSync, generateKey, generateKeySync, checkPrime, checkPrimeSync, generatePrime, generatePrimeSync,
  Sign, Verify, createSign, createVerify, sign, verify, publicEncrypt, privateDecrypt, privateEncrypt, publicDecrypt,
  ECDH, DiffieHellman, DiffieHellmanGroup, createECDH, diffieHellman, createDiffieHellman, createDiffieHellmanGroup, getDiffieHellman,
}

// --- not implemented yet ---------------------------------------------------------------------------

const X509_HINT = 'X.509 certificates are not parsed yet; crypto.createPublicKey() does read the public key of a PEM certificate.'

/** Node's X509Certificate: not implemented, the constructor throws. */
export class X509Certificate {
  constructor() {
    notYet('X509Certificate', X509_HINT)()
  }
}

/** Node's Certificate (SPKAC, the `<keygen>` element's format): not implemented. */
export class Certificate {}
Certificate.exportChallenge = notYet('Certificate.exportChallenge', 'SPKAC is not implemented.')
Certificate.exportPublicKey = notYet('Certificate.exportPublicKey', 'SPKAC is not implemented.')
Certificate.verifySpkac = notYet('Certificate.verifySpkac', 'SPKAC is not implemented.')

export const setEngine = notYet('setEngine', 'There is no OpenSSL in a webview, so no engines.')

/** `crypto.getFips()`: 0, this is not a FIPS provider. */
export const getFips = () => 0

/** `crypto.setFips(bool)`: FIPS mode cannot be turned on. */
export function setFips(enabled) {
  if (enabled) throw new NotImplementedError('crypto.setFips', { reason: 'unimplemented', hint: 'There is no FIPS mode: the algorithms are JavaScript implementations.' })
}

/** `crypto.secureHeapUsed()`: there is no secure heap. */
export const secureHeapUsed = () => ({ total: 0, used: 0, utilization: 0, min: 0 })

const CIPHER_LIST = 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:'
  + 'ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:'
  + 'ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA'

/** `crypto.constants`, with the values of Node 22 (OpenSSL 3). */
export const constants = Object.freeze({
  OPENSSL_VERSION_NUMBER: 0x30500090,
  SSL_OP_ALL: 2147485776,
  SSL_OP_ALLOW_NO_DHE_KEX: 1024,
  SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION: 262144,
  SSL_OP_CIPHER_SERVER_PREFERENCE: 4194304,
  SSL_OP_CISCO_ANYCONNECT: 32768,
  SSL_OP_COOKIE_EXCHANGE: 8192,
  SSL_OP_CRYPTOPRO_TLSEXT_BUG: 2147483648,
  SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS: 2048,
  SSL_OP_LEGACY_SERVER_CONNECT: 4,
  SSL_OP_NO_COMPRESSION: 131072,
  SSL_OP_NO_ENCRYPT_THEN_MAC: 524288,
  SSL_OP_NO_QUERY_MTU: 4096,
  SSL_OP_NO_RENEGOTIATION: 1073741824,
  SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 65536,
  SSL_OP_NO_SSLv2: 0,
  SSL_OP_NO_SSLv3: 33554432,
  SSL_OP_NO_TICKET: 16384,
  SSL_OP_NO_TLSv1: 67108864,
  SSL_OP_NO_TLSv1_1: 268435456,
  SSL_OP_NO_TLSv1_2: 134217728,
  SSL_OP_NO_TLSv1_3: 536870912,
  SSL_OP_PRIORITIZE_CHACHA: 2097152,
  SSL_OP_TLS_ROLLBACK_BUG: 8388608,
  ENGINE_METHOD_RSA: 1,
  ENGINE_METHOD_DSA: 2,
  ENGINE_METHOD_DH: 4,
  ENGINE_METHOD_RAND: 8,
  ENGINE_METHOD_EC: 2048,
  ENGINE_METHOD_CIPHERS: 64,
  ENGINE_METHOD_DIGESTS: 128,
  ENGINE_METHOD_PKEY_METHS: 512,
  ENGINE_METHOD_PKEY_ASN1_METHS: 1024,
  ENGINE_METHOD_ALL: 65535,
  ENGINE_METHOD_NONE: 0,
  DH_CHECK_P_NOT_SAFE_PRIME: 2,
  DH_CHECK_P_NOT_PRIME: 1,
  DH_UNABLE_TO_CHECK_GENERATOR: 4,
  DH_NOT_SUITABLE_GENERATOR: 8,
  RSA_PKCS1_PADDING: 1,
  RSA_NO_PADDING: 3,
  RSA_PKCS1_OAEP_PADDING: 4,
  RSA_X931_PADDING: 5,
  RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1,
  RSA_PSS_SALTLEN_MAX_SIGN: -2,
  RSA_PSS_SALTLEN_AUTO: -2,
  defaultCoreCipherList: CIPHER_LIST,
  TLS1_VERSION: 769,
  TLS1_1_VERSION: 770,
  TLS1_2_VERSION: 771,
  TLS1_3_VERSION: 772,
  POINT_CONVERSION_COMPRESSED: 2,
  POINT_CONVERSION_UNCOMPRESSED: 4,
  POINT_CONVERSION_HYBRID: 6,
  defaultCipherList: CIPHER_LIST,
})

const crypto = {
  Hash, Hmac, createHash, createHmac, hash, getHashes, getCiphers, getCipherInfo, getCurves, webcrypto, subtle, getRandomValues,
  randomBytes, pseudoRandomBytes, prng, rng, randomFillSync, randomFill, randomInt, randomUUID, timingSafeEqual,
  pbkdf2Sync, pbkdf2, hkdfSync, hkdf, scryptSync, scrypt,
  Cipheriv, Decipheriv, createCipheriv, createDecipheriv,
  KeyObject, createSecretKey, createPublicKey, createPrivateKey,
  generateKeyPair, generateKeyPairSync, generateKey, generateKeySync, checkPrime, checkPrimeSync, generatePrime, generatePrimeSync,
  Sign, Verify, createSign, createVerify, sign, verify, publicEncrypt, privateDecrypt, privateEncrypt, publicDecrypt,
  ECDH, DiffieHellman, DiffieHellmanGroup, createECDH, diffieHellman, createDiffieHellman, createDiffieHellmanGroup, getDiffieHellman,
  X509Certificate, Certificate, setEngine, getFips, setFips, secureHeapUsed, constants,
}

export default crypto
