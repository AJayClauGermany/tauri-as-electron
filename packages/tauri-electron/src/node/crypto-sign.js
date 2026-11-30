/**
 * Node's signatures and RSA encryption:
 *
 * - `createSign` / `createVerify` (Writable streams) and one-shot `sign` /
 *   `verify`: RSA PKCS#1 v1.5 and RSA-PSS, ECDSA (DER or IEEE P1363
 *   signatures) on P-256, P-384, P-521 and secp256k1, Ed25519 and Ed448;
 * - `publicEncrypt` / `privateDecrypt` (OAEP, PKCS#1 v1.5, no padding) and
 *   `privateEncrypt` / `publicDecrypt`.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { ed448 } from '@noble/curves/ed448.js'
import { Writable } from './stream.js'
import { bitLength } from './crypto-asn1.js'
import { KeyObject, keyMaterial } from './crypto-keys.js'
import {
  PSS_SALTLEN_DIGEST_MAX, PSS_SALTLEN_MAX, modulusBytes, oaepDecode, oaepEncode, pkcs1EncryptionBlock, pkcs1EncryptionUnpad, pkcs1SignatureBlock,
  privateOperation, pssEncode, pssVerify, publicOperation, type1Block, type1Unpad,
} from './crypto-rsa.js'
import {
  ALGORITHMS, buffer, bytes, callbackify, checkCallback, codedError, equalBytes, hashName, invalidArgType, invalidArgValue, opensslError, output,
} from './crypto-util.js'

export const RSA_PKCS1_PADDING = 1
export const RSA_NO_PADDING = 3
export const RSA_PKCS1_OAEP_PADDING = 4
export const RSA_PKCS1_PSS_PADDING = 6

const EDDSA = { ed25519, ed448 }

const illegalPadding = () => opensslError('1C8000A5', 'Provider routines', 'illegal or unsupported padding mode')
const notForThisKey = () => opensslError('03000096', 'digital envelope routines', 'operation not supported for this keytype')

/** The digest name of a sign / verify algorithm (`'RSA-SHA256'`, `'sha256'`), as Node validates it. */
function digestName(algorithm) {
  if (typeof algorithm !== 'string') throw invalidArgType('algorithm', 'of type string', algorithm)
  try {
    return hashName(algorithm)
  } catch {
    throw codedError(TypeError, 'ERR_CRYPTO_INVALID_DIGEST', 'Invalid digest')
  }
}

/** The options that travel with a key argument: `{ key, padding, saltLength, dsaEncoding }`. */
function signOptions(key) {
  const options = key !== null && typeof key === 'object' && !(key instanceof KeyObject) && !ArrayBuffer.isView(key) && !(key instanceof ArrayBuffer) ? key : {}
  const { padding, saltLength, dsaEncoding } = options
  if (padding !== undefined && !Number.isInteger(padding)) throw invalidArgValue('options.padding', padding)
  if (saltLength !== undefined && !Number.isInteger(saltLength)) throw invalidArgValue('options.saltLength', saltLength)
  if (dsaEncoding !== undefined && dsaEncoding !== 'der' && dsaEncoding !== 'ieee-p1363') throw invalidArgValue('options.dsaEncoding', dsaEncoding)
  return { padding, saltLength, dsaEncoding }
}

/**
 * The PSS parameters for an RSA key, with Node's (OpenSSL's) defaults for the salt length:
 * - signing: the largest salt when `padding` asks for PSS; for an RSA-PSS key
 *   the salt length of its parameters, or else the digest length;
 * - verifying: any salt length, except that an RSA-PSS key with parameters
 *   wants exactly its own.
 * An RSA-PSS key with parameters restricts the digest and the smallest salt.
 */
function pssParameters(key, digest, { padding, saltLength }, signing) {
  const restricted = key.type === 'rsa-pss' ? key.pss : undefined
  if (restricted) {
    if (restricted.hashAlgorithm !== digest) throw opensslError('1C8000AE', 'Provider routines', 'digest not allowed')
    if (saltLength !== undefined && saltLength >= 0 && saltLength < restricted.saltLength) throw opensslError('1C8000AC', 'Provider routines', 'pss saltlen too small')
  }
  if (saltLength === undefined) {
    if (padding !== undefined) saltLength = PSS_SALTLEN_MAX
    else if (restricted) saltLength = restricted.saltLength
    else saltLength = signing ? PSS_SALTLEN_DIGEST_MAX : PSS_SALTLEN_MAX
  }
  if (signing && restricted && saltLength === PSS_SALTLEN_MAX) throw opensslError('1C800070', 'Provider routines', 'invalid salt length')
  return { mgfHash: restricted ? restricted.mgf1HashAlgorithm : digest, saltLength, minimum: restricted ? restricted.saltLength : 0 }
}

function rsaPadding(key, padding) {
  if (key.type === 'rsa-pss') {
    if (padding !== undefined && padding !== RSA_PKCS1_PSS_PADDING) throw illegalPadding()
    return RSA_PKCS1_PSS_PADDING
  }
  if (padding === undefined) return RSA_PKCS1_PADDING
  if (padding !== RSA_PKCS1_PADDING && padding !== RSA_PKCS1_PSS_PADDING) throw illegalPadding()
  return padding
}

/** Sign a digest (RSA, ECDSA) with private key material. */
function signDigest(key, digest, hash, options) {
  if (key.type === 'rsa' || key.type === 'rsa-pss') {
    const length = modulusBytes(key)
    if (rsaPadding(key, options.padding) === RSA_PKCS1_PSS_PADDING) {
      const { mgfHash, saltLength } = pssParameters(key, digest, options, true)
      return privateOperation(key, pssEncode(hash, bitLength(key.n), digest, mgfHash, saltLength))
    }
    return privateOperation(key, pkcs1SignatureBlock(digest, hash, length))
  }
  if (key.type === 'ec') {
    return key.curve.curve.sign(hash, key.privateKey, { prehash: false, lowS: false, format: options.dsaEncoding === 'ieee-p1363' ? 'compact' : 'der' })
  }
  if (EDDSA[key.type]) throw codedError(Error, 'ERR_CRYPTO_UNSUPPORTED_OPERATION', 'Unsupported crypto operation')
  throw notForThisKey()
}

/** Verify a signature over a digest with public key material. */
function verifyDigest(key, digest, hash, signature, options) {
  if (key.type === 'rsa' || key.type === 'rsa-pss') {
    const padding = rsaPadding(key, options.padding)
    const parameters = padding === RSA_PKCS1_PSS_PADDING ? pssParameters(key, digest, options, false) : undefined
    if (signature.length !== modulusBytes(key)) return false
    let block
    try {
      block = publicOperation(key, signature)
    } catch {
      return false
    }
    if (parameters) return pssVerify(hash, block, bitLength(key.n), digest, parameters.mgfHash, parameters.saltLength, parameters.minimum)
    let expected
    try {
      expected = pkcs1SignatureBlock(digest, hash, block.length)
    } catch {
      return false
    }
    return equalBytes(block, expected)
  }
  if (key.type === 'ec') {
    try {
      return key.curve.curve.verify(signature, hash, key.publicKey, { prehash: false, lowS: false, format: options.dsaEncoding === 'ieee-p1363' ? 'compact' : 'der' })
    } catch {
      return false
    }
  }
  if (EDDSA[key.type]) throw codedError(Error, 'ERR_CRYPTO_UNSUPPORTED_OPERATION', 'Unsupported crypto operation')
  throw notForThisKey()
}

const notInitialised = () => codedError(Error, 'ERR_CRYPTO_INVALID_STATE', 'Not initialised')

class SignBase extends Writable {
  constructor(algorithm, options) {
    super(options)
    this._digest = digestName(algorithm)
    this._state = ALGORITHMS[this._digest].create()
  }

  update(data, inputEncoding) {
    if (!this._state) throw notInitialised()
    if (typeof data !== 'string' && !ArrayBuffer.isView(data)) throw invalidArgType('data', 'of type string or an instance of Buffer, TypedArray, or DataView', data)
    this._state.update(bytes(data, inputEncoding))
    return this
  }

  _write(chunk, encoding, callback) {
    this.update(chunk, encoding)
    callback()
  }

  _finish() {
    if (!this._state) throw notInitialised()
    const hash = this._state.digest()
    this._state = null
    return hash
  }
}

/** Node's Sign: `update()` (or written to as a stream), then `sign(privateKey, [outputEncoding])`. */
export class Sign extends SignBase {
  sign(privateKey, outputEncoding) {
    if (!privateKey) throw codedError(Error, 'ERR_CRYPTO_SIGN_KEY_REQUIRED', 'No key provided to sign')
    const options = signOptions(privateKey)
    const key = keyMaterial(privateKey, 'private')
    return output(signDigest(key, this._digest, this._finish(), options), outputEncoding)
  }
}

/** Node's Verify: `update()`, then `verify(key, signature, [signatureEncoding])`. */
export class Verify extends SignBase {
  verify(object, signature, signatureEncoding) {
    const options = signOptions(object)
    const key = keyMaterial(object, 'public')
    if (typeof signature !== 'string' && !ArrayBuffer.isView(signature)) throw invalidArgType('signature', 'of type string or an instance of Buffer, TypedArray, or DataView', signature)
    return verifyDigest(key, this._digest, this._finish(), Uint8Array.from(bytes(signature, signatureEncoding)), options)
  }
}

/** `crypto.createSign(algorithm, [options])`. */
export const createSign = (algorithm, options) => new Sign(algorithm, options)
/** `crypto.createVerify(algorithm, [options])`. */
export const createVerify = (algorithm, options) => new Verify(algorithm, options)

/** The digest a one-shot sign / verify uses when `algorithm` is null: the key's own, or SHA-256. */
function oneShotDigest(algorithm, key) {
  if (algorithm !== null && algorithm !== undefined) return digestName(algorithm)
  return key.type === 'rsa-pss' && key.pss ? key.pss.hashAlgorithm : 'sha256'
}

const dataBytes = (data) => {
  if (typeof data !== 'string' && !ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer)) {
    throw invalidArgType('data', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', data)
  }
  return Uint8Array.from(bytes(data))
}

function signNow(algorithm, data, key) {
  if (!key) throw codedError(Error, 'ERR_CRYPTO_SIGN_KEY_REQUIRED', 'No key provided to sign')
  const options = signOptions(key)
  const message = dataBytes(data)
  const material = keyMaterial(key, 'private')
  const eddsa = EDDSA[material.type]
  if (eddsa) {
    if (algorithm !== null && algorithm !== undefined) throw opensslError('1C80007A', 'Provider routines', 'invalid digest')
    return buffer(eddsa.sign(message, material.privateKey))
  }
  if (material.type !== 'rsa' && material.type !== 'rsa-pss' && material.type !== 'ec') throw notForThisKey()
  const digest = oneShotDigest(algorithm, material)
  return buffer(signDigest(material, digest, ALGORITHMS[digest](message), options))
}

function verifyNow(algorithm, data, key, signature) {
  const options = signOptions(key)
  const message = dataBytes(data)
  const material = keyMaterial(key, 'public')
  if (!ArrayBuffer.isView(signature)) throw invalidArgType('signature', 'an instance of Buffer, TypedArray, or DataView', signature)
  const signatureBytes = Uint8Array.from(bytes(signature))
  const eddsa = EDDSA[material.type]
  if (eddsa) {
    if (algorithm !== null && algorithm !== undefined) throw opensslError('1C80007A', 'Provider routines', 'invalid digest')
    try {
      // zip215: false is RFC 8032 / FIPS 186-5 verification, as in OpenSSL.
      return eddsa.verify(signatureBytes, message, material.publicKey, { zip215: false })
    } catch {
      return false
    }
  }
  if (material.type !== 'rsa' && material.type !== 'rsa-pss' && material.type !== 'ec') throw notForThisKey()
  const digest = oneShotDigest(algorithm, material)
  return verifyDigest(material, digest, ALGORITHMS[digest](message), signatureBytes, options)
}

/** `crypto.sign(algorithm, data, key, [callback])`: `algorithm` is null for Ed25519 / Ed448. */
export function sign(algorithm, data, key, callback) {
  if (callback === undefined) return signNow(algorithm, data, key)
  checkCallback(callback)
  return callbackify(() => signNow(algorithm, data, key), callback)
}

/** `crypto.verify(algorithm, data, key, signature, [callback])`. */
export function verify(algorithm, data, key, signature, callback) {
  if (callback === undefined) return verifyNow(algorithm, data, key, signature)
  checkCallback(callback)
  return callbackify(() => verifyNow(algorithm, data, key, signature), callback)
}

// --- RSA encryption ------------------------------------------------------------------------------

function cipherOptions(key) {
  const options = key !== null && typeof key === 'object' && !(key instanceof KeyObject) && !ArrayBuffer.isView(key) && !(key instanceof ArrayBuffer) ? key : {}
  const { padding, oaepHash, oaepLabel, encoding } = options
  let hash = 'sha1'
  if (oaepHash !== undefined) {
    if (typeof oaepHash !== 'string') throw invalidArgType('key.oaepHash', 'of type string', oaepHash)
    try {
      hash = hashName(oaepHash)
    } catch {
      throw codedError(Error, 'ERR_OSSL_EVP_INVALID_DIGEST', 'Invalid digest used')
    }
  }
  const label = oaepLabel === undefined ? undefined : Uint8Array.from(bytes(oaepLabel, encoding, 'key.oaepLabel'))
  return { padding, hash, label, encoding }
}

function rsaKey(key, mode) {
  const material = keyMaterial(key, mode)
  if (material.type === 'rsa-pss') throw opensslError('1C8000B2', 'Provider routines', 'operation not supported for this keytype')
  if (material.type !== 'rsa') throw notForThisKey()
  return material
}

function cipherInput(data, encoding) {
  if (typeof data !== 'string' && !ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer)) {
    throw invalidArgType('buffer', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', data)
  }
  return Uint8Array.from(bytes(data, encoding))
}

/** A block for RSA_NO_PADDING: exactly as long as the modulus. */
function rawBlock(data, length) {
  if (data.length < length) throw opensslError('0200007A', 'rsa routines', 'data too small for key size')
  if (data.length > length) throw opensslError('0200006E', 'rsa routines', 'data too large for key size')
  return data
}

/** A ciphertext as a block of the modulus length. */
function cipherBlock(data, length) {
  if (data.length > length) throw opensslError('02000084', 'rsa routines', 'data too large for modulus')
  if (data.length === length) return data
  const block = new Uint8Array(length)
  block.set(data, length - data.length)
  return block
}

/** `crypto.publicEncrypt(key, buffer)`: OAEP by default (`padding`, `oaepHash`, `oaepLabel` in the key object). */
export function publicEncrypt(key, data) {
  const { padding = RSA_PKCS1_OAEP_PADDING, hash, label, encoding } = cipherOptions(key)
  const material = rsaKey(key, 'public')
  const message = cipherInput(data, encoding)
  const length = modulusBytes(material)
  let block
  if (padding === RSA_PKCS1_OAEP_PADDING) block = oaepEncode(message, length, hash, label)
  else if (padding === RSA_PKCS1_PADDING) block = pkcs1EncryptionBlock(message, length)
  else if (padding === RSA_NO_PADDING) block = rawBlock(message, length)
  else throw illegalPadding()
  return buffer(publicOperation(material, block))
}

/** `crypto.privateDecrypt(privateKey, buffer)`. */
export function privateDecrypt(key, data) {
  const { padding = RSA_PKCS1_OAEP_PADDING, hash, label, encoding } = cipherOptions(key)
  const material = rsaKey(key, 'private')
  const cipher = cipherInput(data, encoding)
  const length = modulusBytes(material)
  if (padding === RSA_NO_PADDING) return buffer(privateOperation(material, rawBlock(cipher, length)))
  if (padding !== RSA_PKCS1_OAEP_PADDING && padding !== RSA_PKCS1_PADDING) throw illegalPadding()
  if (padding === RSA_PKCS1_OAEP_PADDING && cipher.length !== length) throw opensslError('02000079', 'rsa routines', 'oaep decoding error')
  const padded = cipherBlock(cipher, length)
  const block = privateOperation(material, padded)
  return buffer(padding === RSA_PKCS1_OAEP_PADDING ? oaepDecode(block, hash, label) : pkcs1EncryptionUnpad(block, material, padded))
}

/** `crypto.privateEncrypt(privateKey, buffer)`: the raw PKCS#1 v1.5 signature operation. */
export function privateEncrypt(key, data) {
  const { padding = RSA_PKCS1_PADDING, encoding } = cipherOptions(key)
  const material = rsaKey(key, 'private')
  const message = cipherInput(data, encoding)
  const length = modulusBytes(material)
  let block
  if (padding === RSA_PKCS1_PADDING) {
    try {
      block = type1Block(message, length)
    } catch {
      throw opensslError('0200006E', 'rsa routines', 'data too large for key size')
    }
  } else if (padding === RSA_NO_PADDING) block = rawBlock(message, length)
  else throw illegalPadding()
  return buffer(privateOperation(material, block))
}

/** `crypto.publicDecrypt(key, buffer)`. */
export function publicDecrypt(key, data) {
  const { padding = RSA_PKCS1_PADDING, encoding } = cipherOptions(key)
  const material = rsaKey(key, 'public')
  const cipher = cipherInput(data, encoding)
  const length = modulusBytes(material)
  if (padding === RSA_NO_PADDING) return buffer(publicOperation(material, rawBlock(cipher, length)))
  if (padding !== RSA_PKCS1_PADDING) throw illegalPadding()
  const message = type1Unpad(publicOperation(material, cipherBlock(cipher, length)))
  if (!message) throw opensslError('0200008A', 'rsa routines', 'invalid padding')
  return buffer(message)
}
