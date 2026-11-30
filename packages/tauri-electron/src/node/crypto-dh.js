/**
 * Node's key agreement: `createECDH` (P-256, P-384, P-521, secp256k1),
 * `diffieHellman({ privateKey, publicKey })` for EC, X25519 and X448 keys,
 * and the classic `createDiffieHellman` / `getDiffieHellman` in BigInt.
 */
import { x25519 } from '@noble/curves/ed25519.js'
import { x448 } from '@noble/curves/ed448.js'
import { bigIntToBytes, bitLength, bytesToBigInt } from './crypto-asn1.js'
import { KeyObject, formatPoint, keyMaterial, namedCurve, normalizePoint } from './crypto-keys.js'
import { isProbablePrime, modPow, randomBetween, randomPrime } from './crypto-rsa.js'
import {
  NotImplementedError, buffer, bytes, callbackify, checkCallback, codedError, hasOwn, invalidArgType, invalidArgValue, opensslError, output,
} from './crypto-util.js'

const BYTES = 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView'

function input(value, encoding, name) {
  if (typeof value !== 'string' && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) throw invalidArgType(name, BYTES, value)
  return Uint8Array.from(bytes(value, encoding))
}

// State lives behind symbols: like Node's, these objects have no own enumerable property but verifyError.
const kCurve = Symbol('kCurve')
const kPrivateKey = Symbol('kPrivateKey')
const kPublicKey = Symbol('kPublicKey')
const kPrime = Symbol('kPrime')
const kGenerator = Symbol('kGenerator')

// --- ECDH ----------------------------------------------------------------------------------------

const stripZeros = (data) => {
  let start = 0
  while (start < data.length - 1 && data[start] === 0) start += 1
  return data.subarray(start)
}

const invalidPublicKey = () => codedError(Error, 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY', 'Public key is not valid for specified curve')

/** The x coordinate of `privateKey × publicKey`. */
function ecdhSecret(curve, privateKey, publicKey) {
  return curve.curve.getSharedSecret(privateKey, publicKey, true).subarray(1)
}

/** Node's ECDH: `generateKeys()`, `computeSecret()`, and the key getters and setters. */
export class ECDH {
  constructor(curveName) {
    if (typeof curveName !== 'string') throw invalidArgType('curve', 'of type string', curveName)
    this[kCurve] = namedCurve(curveName, false)
    this[kPrivateKey] = undefined
    this[kPublicKey] = undefined
  }

  generateKeys(encoding, format) {
    this[kPrivateKey] = this[kCurve].curve.utils.randomSecretKey()
    this[kPublicKey] = this[kCurve].curve.getPublicKey(this[kPrivateKey], false)
    return this.getPublicKey(encoding, format)
  }

  computeSecret(otherPublicKey, inputEncoding, outputEncoding) {
    const other = input(otherPublicKey, inputEncoding, 'otherPublicKey')
    let point
    try {
      point = normalizePoint(this[kCurve], other)
    } catch {
      throw invalidPublicKey()
    }
    if (!this[kPrivateKey]) throw codedError(RangeError, 'ERR_CRYPTO_INVALID_KEYPAIR', 'Invalid key pair')
    return output(ecdhSecret(this[kCurve], this[kPrivateKey], point), outputEncoding)
  }

  getPublicKey(encoding, format) {
    if (!this[kPublicKey]) throw codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', 'Failed to get ECDH public key')
    return output(formatPoint(this[kCurve], this[kPublicKey], format ?? 'uncompressed'), encoding)
  }

  getPrivateKey(encoding) {
    if (!this[kPrivateKey]) throw codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', 'Failed to get ECDH private key')
    return output(Uint8Array.from(stripZeros(this[kPrivateKey])), encoding)
  }

  setPrivateKey(privateKey, encoding) {
    const significant = stripZeros(input(privateKey, encoding, 'privateKey'))
    const scalar = new Uint8Array(this[kCurve].size)
    if (significant.length <= scalar.length) scalar.set(significant, scalar.length - significant.length)
    if (significant.length > scalar.length || !this[kCurve].curve.utils.isValidSecretKey(scalar)) {
      throw codedError(RangeError, 'ERR_CRYPTO_INVALID_KEYTYPE', 'Private key is not valid for specified curve.')
    }
    this[kPrivateKey] = scalar
    this[kPublicKey] = this[kCurve].curve.getPublicKey(scalar, false)
    return this
  }

  /** Deprecated in Node, kept: sets the public key without a private one. */
  setPublicKey(publicKey, encoding) {
    const key = input(publicKey, encoding, 'publicKey')
    try {
      this[kPublicKey] = normalizePoint(this[kCurve], key)
    } catch {
      throw codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', 'Failed to convert Buffer to EC_POINT')
    }
    return this
  }

  /** `ECDH.convertKey(key, curve, [inputEncoding], [outputEncoding], [format])`: between compressed, uncompressed and hybrid points. */
  static convertKey(key, curveName, inputEncoding, outputEncoding, format) {
    const data = input(key, inputEncoding, 'key')
    if (typeof curveName !== 'string') throw invalidArgType('curve', 'of type string', curveName)
    const curve = namedCurve(curveName, false)
    let point
    try {
      point = normalizePoint(curve, data)
    } catch {
      throw codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', 'Failed to convert Buffer to EC_POINT')
    }
    return output(formatPoint(curve, point, format ?? 'uncompressed'), outputEncoding)
  }
}

/** `crypto.createECDH(curveName)`. */
export const createECDH = (curveName) => new ECDH(curveName)

const MONTGOMERY = { x25519, x448 }

function dhKey(options, name, mode) {
  const key = options[name]
  if (!(key instanceof KeyObject)) throw invalidArgValue(`options.${name}`, key)
  return keyMaterial(key, mode)
}

function deriveSecret(options) {
  if (options === null || typeof options !== 'object') throw invalidArgType('options', 'of type object', options)
  const privateKey = dhKey(options, 'privateKey', 'private')
  const publicKey = dhKey(options, 'publicKey', 'public')
  const usable = (type) => type === 'ec' || Boolean(MONTGOMERY[type])
  if (privateKey.type !== publicKey.type || !usable(privateKey.type)) {
    if (privateKey.type === publicKey.type && privateKey.type === 'dh') {
      throw new NotImplementedError('crypto.diffieHellman with DH keys', { reason: 'unimplemented', hint: 'Supported: ec, x25519 and x448 keys.' })
    }
    throw codedError(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY', `Incompatible key types for Diffie-Hellman: ${privateKey.type} and ${publicKey.type}`)
  }
  if (privateKey.type === 'ec') {
    if (privateKey.curve !== publicKey.curve) throw opensslError('1C8000CB', 'Provider routines', 'mismatching domain parameters')
    return buffer(ecdhSecret(privateKey.curve, privateKey.privateKey, publicKey.publicKey))
  }
  try {
    return buffer(MONTGOMERY[privateKey.type].getSharedSecret(privateKey.privateKey, publicKey.publicKey))
  } catch {
    throw codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', 'diffieHellman failed')
  }
}

/** `crypto.diffieHellman({ privateKey, publicKey }, [callback])`: the shared secret of two EC, X25519 or X448 KeyObjects. */
export function diffieHellman(options, callback) {
  if (callback === undefined) return deriveSecret(options)
  checkCallback(callback)
  return callbackify(() => deriveSecret(options), callback)
}

// --- classic Diffie-Hellman ----------------------------------------------------------------------

/**
 * floor(2^8062 π) in hexadecimal. The MODP primes of RFC 2409 and RFC 3526 are
 * 2^n - 2^(n-64) - 1 + 2^64 × (floor(2^(n-130) π) + c): one constant gives all of them.
 */
const PI = BigInt(`0x${[
  'c90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c2',
  '45e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55',
  'd39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c18',
  '0e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aaac42dad33170d04507a33a85521ab',
  'df1cba64ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6bf12ffa06d98a0864d87602',
  '733ec86a64521f2b18177b200cbbe117577a615d6c770988c0bad946e208e24fa074e5ab3143db5bfce0fd108e4b82d120a92108011a723c12a787e6d78871',
  '9a10bdba5b2699c327186af4e23c1a946834b6150bda2583e9ca2ad44ce8dbbbc2db04de8ef92e8efc141fbecaa6287c59474e6bc05d99b2964fa090c3a223',
  '3ba186515be7ed1f612970cee2d7afb81bdd762170481cd0069127d5b05aa993b4ea988d8fddc186ffb7dc90a6c08f4df435c93402849236c3fab4d27c7026',
  'c1d4dcb2602646dec9751e763dba37bdf8ff9406ad9e530ee5db382f413001aeb06a53ed9027d831179727b0865a8918da3edbebcf9b14ed44ce6cbaced4bb',
  '1bdb7f1447e6cc254b332051512bd7af426fb8f401378cd2bf5983ca01c64b92ecf032ea15d1721d03f482d7ce6e74fef6d55e702f46980c82b5a84031900b',
  '1c9e59e7c97fbec7e8f323a97a7e36cc88be0f1d45b7ff585ac54bd407b22b4154aacc8f6d7ebf48e1d814cc5ed20f8037e0a79715eef29be32806a1d58bb7',
  'c5da76f550aa3d8a1fbff0eb19ccb1a313d55cda56c9ec2ef29632387fe8d76e3c0468043e8f663f4860ee12bf2d5b0b7474d6e694f91e6dbe115974a3926f',
  '12fee5e438777cb6a932df8cd8bec4d073b931ba3bc832b68d9dd300741fa7bf8afc47ed2576f6936ba424663aab639c5ae4f5683423b4742bf1c978238f16',
  'cbe39d652de3fdb8befc848ad922222e04a4037c0713eb57a81a23f0c73473fc646cea306b4bcbc8862f8385ddfa9d4b7fa2c087e879683303ed5bdd3a062b',
  '3cf5b3a278a66d2a13f83f44f82ddf310ee074ab6a364597e899a0255dc164f31cc50846851df9ab48195ded7ea1b1d510bd7ee74d73faf36bc31ecfa26835',
  '9046f4eb879f924009438b481c6cd7889a002ed5ee382bc9190da6fc026e479558e4475677e9aa9e3050e2765694dfc81f56e880b96e7160c980dd98a573ea',
].join('')}`)
const PI_BITS = 8192n

/** Group name → [bits, c]. */
const MODP = {
  modp1: [768, 149686n], modp2: [1024, 129093n], modp5: [1536, 741804n], modp14: [2048, 124476n], modp15: [3072, 1690314n],
  modp16: [4096, 240904n], modp17: [6144, 929484n], modp18: [8192, 4743158n],
}
const primes = new Map()

function modpPrime(name) {
  if (!primes.has(name)) {
    const [bits, c] = MODP[name]
    const n = BigInt(bits)
    primes.set(name, (1n << n) - (1n << (n - 64n)) - 1n + (((PI >> (PI_BITS - n)) + c) << 64n))
  }
  return primes.get(name)
}

const isModpPrime = (prime) => Object.keys(MODP).some((name) => MODP[name][0] === bitLength(prime) && modpPrime(name) === prime)

/** The private exponent sizes OpenSSL uses with a safe prime of a known strength. */
const EXPONENT_BITS = { 1536: 200, 2048: 225, 3072: 275, 4096: 325, 6144: 375, 8192: 400 }

const DH_CHECK_P_NOT_PRIME = 1
const DH_CHECK_P_NOT_SAFE_PRIME = 2
const DH_NOT_SUITABLE_GENERATOR = 8
const MINIMUM_BITS = 512

const natural = (value, encoding) => output(bigIntToBytes(value), encoding)

class DiffieHellmanBase {
  /** `known`: the parameters are a standard group, so there is nothing to verify. */
  _init(prime, generator, known) {
    this[kPrime] = prime
    this[kGenerator] = generator
    this[kPrivateKey] = undefined
    this[kPublicKey] = undefined
    let verifyError = known ? 0 : undefined
    // Checking a prime takes a while in BigInt: only when verifyError is read.
    Object.defineProperty(this, 'verifyError', {
      enumerable: true,
      configurable: true,
      get: () => {
        if (verifyError === undefined) {
          verifyError = 0
          if (generator <= 1n || generator >= prime - 1n) verifyError |= DH_NOT_SUITABLE_GENERATOR
          if (!isProbablePrime(prime, 20)) verifyError |= DH_CHECK_P_NOT_PRIME
          else if (!isProbablePrime((prime - 1n) >> 1n, 20)) verifyError |= DH_CHECK_P_NOT_SAFE_PRIME
        }
        return verifyError
      },
    })
  }

  generateKeys(encoding) {
    const prime = this[kPrime]
    const bits = bitLength(prime)
    if (bits < MINIMUM_BITS) throw codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', 'Key generation failed')
    if (this[kPrivateKey] === undefined) {
      const exponentBits = isModpPrime(prime) ? EXPONENT_BITS[bits] : undefined
      this[kPrivateKey] = exponentBits ? randomBetween(2n, 1n << BigInt(exponentBits)) : randomBetween(2n, prime - 1n)
    }
    this[kPublicKey] = modPow(this[kGenerator], this[kPrivateKey], prime)
    return this.getPublicKey(encoding)
  }

  computeSecret(otherPublicKey, inputEncoding, outputEncoding) {
    const other = bytesToBigInt(input(otherPublicKey, inputEncoding, 'key'))
    if (this[kPrivateKey] === undefined) throw codedError(Error, 'ERR_CRYPTO_INVALID_STATE', 'No private key - did you forget to generate one?')
    if (other <= 1n) throw codedError(RangeError, 'ERR_CRYPTO_INVALID_KEYLEN', 'Supplied key is too small')
    if (other >= this[kPrime] - 1n) throw codedError(RangeError, 'ERR_CRYPTO_INVALID_KEYLEN', 'Supplied key is too large')
    // As in Node, the secret is left-padded with zeros to the length of the prime.
    return output(bigIntToBytes(modPow(other, this[kPrivateKey], this[kPrime]), Math.ceil(bitLength(this[kPrime]) / 8)), outputEncoding)
  }

  getPrime(encoding) {
    return natural(this[kPrime], encoding)
  }

  getGenerator(encoding) {
    return natural(this[kGenerator], encoding)
  }

  getPublicKey(encoding) {
    if (this[kPublicKey] === undefined) throw codedError(Error, 'ERR_CRYPTO_INVALID_STATE', 'No public key - did you forget to generate one?')
    return natural(this[kPublicKey], encoding)
  }

  getPrivateKey(encoding) {
    if (this[kPrivateKey] === undefined) throw codedError(Error, 'ERR_CRYPTO_INVALID_STATE', 'No private key - did you forget to generate one?')
    return natural(this[kPrivateKey], encoding)
  }
}

/** Node's DiffieHellman: from a prime (bytes or an encoded string) or a prime length, and a generator (2 by default). */
export class DiffieHellman extends DiffieHellmanBase {
  constructor(sizeOrKey, keyEncoding, generator, genEncoding) {
    super()
    if (typeof sizeOrKey !== 'number' && typeof sizeOrKey !== 'string' && !ArrayBuffer.isView(sizeOrKey) && !(sizeOrKey instanceof ArrayBuffer)) {
      throw invalidArgType('sizeOrKey', 'one of type number or string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', sizeOrKey)
    }
    // (prime, generator) and (primeLength, generator): the encoding may be left out.
    if (keyEncoding !== undefined && keyEncoding !== null && typeof keyEncoding !== 'string') {
      genEncoding = generator
      generator = keyEncoding
      keyEncoding = undefined
    }
    let g
    if (!generator) g = 2n
    else if (typeof generator === 'number') g = BigInt(Math.trunc(generator))
    else g = bytesToBigInt(input(generator, genEncoding, 'generator'))
    if (g < 2n) throw opensslError('02800065', 'Diffie-Hellman routines', 'bad generator')
    if (typeof sizeOrKey === 'number') {
      if (!Number.isInteger(sizeOrKey) || sizeOrKey < MINIMUM_BITS) throw codedError(TypeError, 'ERR_INVALID_ARG_VALUE', 'Invalid DH parameters')
      // A safe prime of that size, searched in BigInt on this thread: under a second at 512 bits, seconds
      // at 1024, minutes from 2048 (OpenSSL is not quick at it either: prefer getDiffieHellman('modp14')).
      this._init(randomPrime(sizeOrKey, { safe: true }), g, false)
    } else {
      const prime = bytesToBigInt(input(sizeOrKey, keyEncoding, 'sizeOrKey'))
      this._init(prime, g, g === 2n && isModpPrime(prime))
    }
  }

  setPublicKey(publicKey, encoding) {
    this[kPublicKey] = bytesToBigInt(input(publicKey, encoding, 'key'))
    return this
  }

  setPrivateKey(privateKey, encoding) {
    this[kPrivateKey] = bytesToBigInt(input(privateKey, encoding, 'key'))
    return this
  }
}

/** Node's DiffieHellmanGroup: a standard MODP group (RFC 2409, RFC 3526), generator 2. */
export class DiffieHellmanGroup extends DiffieHellmanBase {
  constructor(name) {
    super()
    if (typeof name !== 'string') throw invalidArgType('name', 'of type string', name)
    if (!hasOwn(MODP, name)) throw codedError(Error, 'ERR_CRYPTO_UNKNOWN_DH_GROUP', 'Unknown DH group')
    this._init(modpPrime(name), 2n, true)
  }
}

/** `crypto.createDiffieHellman(prime, [primeEncoding], [generator], [generatorEncoding])` or `(primeLength, [generator])`. */
export const createDiffieHellman = (sizeOrKey, keyEncoding, generator, genEncoding) => new DiffieHellman(sizeOrKey, keyEncoding, generator, genEncoding)
/** `crypto.getDiffieHellman(groupName)`: modp1, modp2, modp5, modp14, modp15, modp16, modp17 or modp18. */
export const getDiffieHellman = (name) => new DiffieHellmanGroup(name)
export const createDiffieHellmanGroup = getDiffieHellman
