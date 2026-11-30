/**
 * Node's key generation: `generateKeyPair(Sync)` (rsa, rsa-pss, ec, ed25519,
 * ed448, x25519, x448), `generateKey(Sync)` (hmac, aes), and the prime
 * functions `checkPrime(Sync)` / `generatePrime(Sync)`.
 *
 * Synchronous RSA generation runs in BigInt on the calling thread: tenths of
 * a second for 2048 bits and seconds for 4096 in V8, more in other engines.
 * The asynchronous `generateKeyPair` asks Web Crypto for the RSA key when it
 * can, which is native and off the thread.
 */
import { bigIntToBytes, bitLength, bytesToBigInt } from './crypto-asn1.js'
import {
  OKP, checkPrivateEncoding, checkPublicEncoding, decodePkcs8, ecMaterial, exportPrivateKey, exportPublicKey, keyObjectFor, namedCurve,
  okpMaterial, publicMaterial, rsaMaterial, secretMaterial,
} from './crypto-keys.js'
import { generateRsaKey, gcd, isProbablePrime, randomPrime } from './crypto-rsa.js'
import {
  ALGORITHMS, NotImplementedError, bytes, callbackify, checkCallback, codedError, hashName, invalidArgType, invalidArgValue, later, notOneOf,
  opensslError, randomBytes,
} from './crypto-util.js'

// --- key pairs -----------------------------------------------------------------------------------

function digestOption(options, name, legacy) {
  const value = options[name] ?? options[legacy]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidArgType(`options.${name}`, 'of type string', value)
  try {
    return hashName(value)
  } catch {
    throw codedError(TypeError, 'ERR_CRYPTO_INVALID_DIGEST', `Invalid digest: ${value}`)
  }
}

/** Validate the arguments of generateKeyPair: `{ type, encodings, … }` with what the generator needs. */
function prepare(type, options) {
  if (typeof type !== 'string') throw invalidArgType('type', 'of type string', type)
  if (options !== undefined && (options === null || typeof options !== 'object')) throw invalidArgType('options', 'of type object', options)
  const config = { type }
  if (type === 'rsa' || type === 'rsa-pss') {
    if (options === undefined) throw invalidArgType('options', 'of type object', options)
    const { modulusLength, publicExponent = 0x10001 } = options
    if (typeof modulusLength !== 'number') throw invalidArgType('options.modulusLength', 'of type number', modulusLength)
    if (typeof publicExponent !== 'number') throw invalidArgType('options.publicExponent', 'of type number', publicExponent)
    if (!Number.isInteger(modulusLength) || modulusLength < 0 || modulusLength > 2 ** 32 - 1) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "options.modulusLength" is out of range. It must be >= 0 && <= 4294967295. Received ${modulusLength}`)
    config.bits = modulusLength
    config.exponent = BigInt(publicExponent)
    if (type === 'rsa-pss') {
      const hashAlgorithm = digestOption(options, 'hashAlgorithm', 'hash')
      const mgf1HashAlgorithm = digestOption(options, 'mgf1HashAlgorithm', 'mgf1Hash')
      const { saltLength } = options
      if (saltLength !== undefined && (!Number.isInteger(saltLength) || saltLength < 0)) throw invalidArgValue('options.saltLength', saltLength)
      if (hashAlgorithm !== undefined || mgf1HashAlgorithm !== undefined || saltLength !== undefined) {
        const hash = hashAlgorithm ?? 'sha1'
        config.pss = { hashAlgorithm: hash, mgf1HashAlgorithm: mgf1HashAlgorithm ?? hash, saltLength: saltLength ?? ALGORITHMS[hash].outputLen }
      }
    }
  } else if (type === 'ec') {
    if (options === undefined) throw invalidArgType('options', 'of type object', options)
    if (typeof options.namedCurve !== 'string') throw invalidArgType('options.namedCurve', 'of type string', options.namedCurve)
    if (options.paramEncoding !== undefined && options.paramEncoding !== 'named') {
      if (options.paramEncoding !== 'explicit') throw invalidArgValue('options.paramEncoding', options.paramEncoding)
      throw new NotImplementedError('crypto.generateKeyPair: paramEncoding "explicit"', { reason: 'unimplemented', hint: 'Only named curves are supported.' })
    }
    config.curve = namedCurve(options.namedCurve)
  } else if (!OKP[type]) {
    if (type === 'dsa' || type === 'dh') {
      throw new NotImplementedError(`crypto.generateKeyPair('${type}')`, { reason: 'unimplemented', hint: 'Supported: rsa, rsa-pss, ec, ed25519, ed448, x25519, x448.' })
    }
    throw invalidArgValue('type', type, 'must be a supported key type')
  }
  if (options?.publicKeyEncoding !== undefined) checkPublicEncoding(type, options.publicKeyEncoding, 'options.publicKeyEncoding')
  if (options?.privateKeyEncoding !== undefined) checkPrivateEncoding(type, options.privateKeyEncoding, 'options.privateKeyEncoding')
  config.publicKeyEncoding = options?.publicKeyEncoding
  config.privateKeyEncoding = options?.privateKeyEncoding
  if (config.bits !== undefined) {
    if (config.exponent < 3n || !(config.exponent & 1n)) throw opensslError('020000B2', 'rsa routines', 'pub exponent out of range')
    if (config.bits < 512) throw opensslError('1C8000AB', 'Provider routines', 'key size too small')
  }
  return config
}

/** Private key material for a prepared configuration (the slow part for RSA). */
function generate(config) {
  if (config.bits !== undefined) return rsaMaterial(config.type, generateRsaKey(config.bits, config.exponent), config.pss)
  if (config.curve) return ecMaterial(config.curve, undefined, config.curve.curve.utils.randomSecretKey())
  return okpMaterial(config.type, undefined, randomBytes(OKP[config.type].size))
}

function pair(material, config) {
  const { publicKeyEncoding, privateKeyEncoding } = config
  const publicKey = publicMaterial(material)
  return {
    publicKey: publicKeyEncoding ? exportPublicKey(publicKey, publicKeyEncoding, 'options.publicKeyEncoding') : keyObjectFor(publicKey),
    privateKey: privateKeyEncoding ? exportPrivateKey(material, privateKeyEncoding, 'options.privateKeyEncoding') : keyObjectFor(material),
  }
}

/** `crypto.generateKeyPairSync(type, [options])` → `{ publicKey, privateKey }`. */
export function generateKeyPairSync(type, options) {
  const config = prepare(type, options)
  return pair(generate(config), config)
}

/** An RSA key from Web Crypto (native, so much faster than BigInt), as material. */
async function subtleRsa(config) {
  const { subtle } = globalThis.crypto
  const keys = await subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: config.bits, publicExponent: bigIntToBytes(config.exponent), hash: 'SHA-256' }, true, ['sign', 'verify'],
  )
  const { n, e, d, p, q, dp, dq, qi } = decodePkcs8(new Uint8Array(await subtle.exportKey('pkcs8', keys.privateKey)))
  if (bitLength(n) !== config.bits || e !== config.exponent) throw new Error('Unexpected key')
  return rsaMaterial(config.type, { n, e, d, p, q, dp, dq, qi }, config.pss)
}

function generateAsync(config) {
  if (config.bits !== undefined && typeof globalThis.crypto?.subtle?.generateKey === 'function') {
    // Web Crypto may refuse (an exponent or a size it does not support): fall back to BigInt.
    return subtleRsa(config).catch(() => generate(config))
  }
  return new Promise((resolve, reject) => {
    later(() => {
      try {
        resolve(generate(config))
      } catch (error) {
        reject(error)
      }
    })
  })
}

/** `crypto.generateKeyPair(type, [options], callback)`: `callback(error, publicKey, privateKey)`. */
export function generateKeyPair(type, options, callback) {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  checkCallback(callback)
  const config = prepare(type, options)
  generateAsync(config).then((material) => pair(material, config)).then(
    ({ publicKey, privateKey }) => later(() => callback(null, publicKey, privateKey)),
    (error) => later(() => callback(error)),
  )
}

/** `util.promisify(generateKeyPair)` resolves with `{ publicKey, privateKey }`, as in Node. */
Object.defineProperty(generateKeyPair, Symbol.for('nodejs.util.promisify.custom'), {
  value: (type, options) => new Promise((resolve, reject) => {
    generateKeyPair(type, options, (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey })))
  }),
})

// --- secret keys ---------------------------------------------------------------------------------

/** `crypto.generateKeySync(type, { length })`: an `'hmac'` or `'aes'` secret key of `length` bits. */
export function generateKeySync(type, options) {
  if (typeof type !== 'string') throw invalidArgType('type', 'of type string', type)
  if (options === null || typeof options !== 'object') throw invalidArgType('options', 'of type object', options)
  const { length } = options
  if (type !== 'hmac' && type !== 'aes') throw invalidArgValue('type', type, 'must be a supported key type')
  if (typeof length !== 'number') throw invalidArgType('options.length', 'of type number', length)
  if (type === 'hmac') {
    if (!Number.isInteger(length) || length < 8 || length > 2 ** 31 - 1) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "options.length" is out of range. It must be >= 8 && <= 2147483647. Received ${length}`)
  } else if (length !== 128 && length !== 192 && length !== 256) {
    throw notOneOf('options.length', length, [128, 192, 256])
  }
  return keyObjectFor(secretMaterial(randomBytes(Math.floor(length / 8))))
}

/** `crypto.generateKey(type, options, callback)`. */
export function generateKey(type, options, callback) {
  checkCallback(callback)
  const key = generateKeySync(type, options)
  later(() => callback(null, key))
}

// --- primes --------------------------------------------------------------------------------------

const BIGINT_OR_BYTES = 'of type bigint or an instance of ArrayBuffer, TypedArray, Buffer, or DataView'

function bigIntArgument(value, name) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "${name}" is out of range. It must be >= 0. Received ${value}n`)
    return value
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return bytesToBigInt(bytes(value))
  throw invalidArgType(name, BIGINT_OR_BYTES, value)
}

function checksOption(options) {
  if (options !== undefined && (options === null || typeof options !== 'object')) throw invalidArgType('options', 'of type object', options)
  const checks = options?.checks ?? 0
  if (typeof checks !== 'number') throw invalidArgType('options.checks', 'of type number', checks)
  if (!Number.isInteger(checks) || checks < 0) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "options.checks" is out of range. It must be >= 0. Received ${checks}`)
  return checks
}

/** `crypto.checkPrimeSync(candidate, [{ checks }])`: Miller-Rabin; `checks` 0 picks a count giving an error rate of at most 2^-64. */
export function checkPrimeSync(candidate, options) {
  return isProbablePrime(bigIntArgument(candidate, 'candidate'), checksOption(options))
}

/** `crypto.checkPrime(candidate, [options], callback)`. */
export function checkPrime(candidate, options, callback) {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  checkCallback(callback)
  const value = bigIntArgument(candidate, 'candidate')
  const checks = checksOption(options)
  callbackify(() => isProbablePrime(value, checks), callback)
}

function primeOptions(size, options) {
  if (typeof size !== 'number') throw invalidArgType('size', 'of type number', size)
  if (!Number.isInteger(size) || size < 1 || size > 2 ** 31 - 1) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "size" is out of range. It must be >= 1 && <= 2147483647. Received ${size}`)
  if (options !== undefined && (options === null || typeof options !== 'object')) throw invalidArgType('options', 'of type object', options)
  const { safe = false, bigint = false } = options ?? {}
  if (typeof safe !== 'boolean') throw invalidArgType('options.safe', 'of type boolean', safe)
  if (typeof bigint !== 'boolean') throw invalidArgType('options.bigint', 'of type boolean', bigint)
  const add = options?.add === undefined ? undefined : bigIntArgument(options.add, 'options.add')
  let rem = options?.rem === undefined || add === undefined ? undefined : bigIntArgument(options.rem, 'options.rem')
  if (add !== undefined) {
    if (add === 0n || bitLength(add) > size) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'invalid options.add')
    if (rem !== undefined && rem >= add) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'invalid options.rem')
    rem ??= safe ? 3n : 1n
    // No prime of this size is congruent to rem: OpenSSL would search forever.
    if (gcd(add, rem) !== 1n && bitLength(gcd(add, rem)) !== size) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'invalid options.rem')
  }
  if (size < 2 || (safe && size < 3)) throw opensslError('01800076', 'bignum routines', 'bits too small')
  return { size, safe, bigint, add, rem }
}

function primeResult(prime, { size, bigint }) {
  if (bigint) return prime
  const data = bigIntToBytes(prime, Math.ceil(size / 8))
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
}

/** `crypto.generatePrimeSync(size, [{ safe, bigint, add, rem }])`: an ArrayBuffer (big-endian) or a bigint. */
export function generatePrimeSync(size, options) {
  const config = primeOptions(size, options)
  return primeResult(randomPrime(config.size, config), config)
}

/** `crypto.generatePrime(size, [options], callback)`. */
export function generatePrime(size, options, callback) {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  checkCallback(callback)
  const config = primeOptions(size, options)
  callbackify(() => primeResult(randomPrime(config.size, config), config), callback)
}
