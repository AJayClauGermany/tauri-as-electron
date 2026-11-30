/**
 * Node's `KeyObject` and `createSecretKey` / `createPublicKey` /
 * `createPrivateKey`: RSA, RSA-PSS, EC (P-256, P-384, P-521, secp256k1),
 * Ed25519, Ed448, X25519 and X448 keys, read from and written to PEM, DER
 * (PKCS#1, PKCS#8, SPKI, SEC1) and JWK.
 *
 * Inside the module a key is its "material", a plain object:
 * - secret: `{ type: 'secret', data }`
 * - RSA: `{ type: 'rsa' | 'rsa-pss', n, e, [d, p, q, dp, dq, qi], [pss, pssParams] }` (BigInt)
 * - EC: `{ type: 'ec', curve, publicKey, [privateKey] }` (an uncompressed point, a scalar)
 * - Ed25519 & co.: `{ type: 'ed25519' | …, publicKey, [privateKey] }`
 */
import { p256, p384, p521 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ed448, x448 } from '@noble/curves/ed448.js'
import { md5 } from '@noble/hashes/legacy.js'
import { pbkdf2 } from '@noble/hashes/pbkdf2.js'
import { Buffer } from './buffer.js'
import {
  TAG, bigIntToBytes, bitLength, bitString, bytesToBigInt, explicit, expectTag, integer, nullValue, octetString, oid, pemDecode, pemEncode,
  readAll, readBitString, readElement, readInteger, readOctetString, readOid, readSequence, sequence,
} from './crypto-asn1.js'
import { createCipheriv, createDecipheriv } from './crypto-cipher.js'
import { HASH_OIDS, crtParameters } from './crypto-rsa.js'
import {
  ALGORITHMS, NotImplementedError, buffer, bytes, codedError, concat, decode, encode, equalBytes, hasOwn, invalidArgType, invalidArgValue,
  notOneOf, opensslError, randomBytes, unsupportedKey,
} from './crypto-util.js'

// --- algorithms ----------------------------------------------------------------------------------

const OID = {
  rsa: '1.2.840.113549.1.1.1',
  'rsa-pss': '1.2.840.113549.1.1.10',
  mgf1: '1.2.840.113549.1.1.8',
  ec: '1.2.840.10045.2.1',
  dsa: '1.2.840.10040.4.1',
  dh: '1.2.840.113549.1.3.1',
  pbes2: '1.2.840.113549.1.5.13',
  pbkdf2: '1.2.840.113549.1.5.12',
}

/** The elliptic curves, by the name Node reports (`asymmetricKeyDetails.namedCurve`, `getCurves()`). */
export const CURVES = {
  prime256v1: { name: 'prime256v1', oid: '1.2.840.10045.3.1.7', jwk: 'P-256', curve: p256, size: 32 },
  secp256k1: { name: 'secp256k1', oid: '1.3.132.0.10', jwk: 'secp256k1', curve: secp256k1, size: 32 },
  secp384r1: { name: 'secp384r1', oid: '1.3.132.0.34', jwk: 'P-384', curve: p384, size: 48 },
  secp521r1: { name: 'secp521r1', oid: '1.3.132.0.35', jwk: 'P-521', curve: p521, size: 66 },
}
const NIST_NAMES = { 'P-256': 'prime256v1', 'P-384': 'secp384r1', 'P-521': 'secp521r1' }

/** `crypto.getCurves()`: the curves implemented here (Node lists about 80). */
export const getCurves = () => Object.keys(CURVES)

/** The curve for a name; `nist` also accepts `P-256`, `P-384` and `P-521`, as key generation does in Node. */
export function namedCurve(name, nist = true) {
  const curve = hasOwn(CURVES, name) ? CURVES[name] : nist && hasOwn(NIST_NAMES, name) ? CURVES[NIST_NAMES[name]] : undefined
  if (!curve) throw codedError(TypeError, 'ERR_CRYPTO_INVALID_CURVE', 'Invalid EC curve name')
  return curve
}

/** Ed25519, Ed448, X25519 and X448: raw keys of a fixed size. */
export const OKP = {
  ed25519: { oid: '1.3.101.112', jwk: 'Ed25519', size: 32, getPublicKey: (key) => ed25519.getPublicKey(key) },
  ed448: { oid: '1.3.101.113', jwk: 'Ed448', size: 57, getPublicKey: (key) => ed448.getPublicKey(key) },
  x25519: { oid: '1.3.101.110', jwk: 'X25519', size: 32, getPublicKey: (key) => x25519.getPublicKey(key) },
  x448: { oid: '1.3.101.111', jwk: 'X448', size: 56, getPublicKey: (key) => x448.getPublicKey(key) },
}

const HASH_BY_OID = Object.fromEntries(Object.entries(HASH_OIDS).map(([name, value]) => [value, name]))
const CURVE_BY_OID = Object.fromEntries(Object.values(CURVES).map((curve) => [curve.oid, curve]))
const OKP_BY_OID = Object.fromEntries(Object.entries(OKP).map(([type, info]) => [info.oid, type]))

const notSupported = (what, hint) => new NotImplementedError(`crypto: ${what}`, { reason: 'unimplemented', hint })

// --- material ------------------------------------------------------------------------------------

/** The materials made here: what `new KeyObject(type, handle)` accepts as a handle. */
const MATERIALS = new WeakSet()

function material(value) {
  MATERIALS.add(value)
  return value
}

export const isPrivateMaterial = (key) => (key.type === 'rsa' || key.type === 'rsa-pss' ? key.d !== undefined : key.privateKey !== undefined)

/** The public half of a key's material. */
export function publicMaterial(key) {
  if (!isPrivateMaterial(key)) return key
  if (key.type === 'rsa' || key.type === 'rsa-pss') return material({ type: key.type, n: key.n, e: key.e, pss: key.pss, pssParams: key.pssParams })
  if (key.type === 'ec') return material({ type: 'ec', curve: key.curve, publicKey: key.publicKey })
  return material({ type: key.type, publicKey: key.publicKey })
}

export function secretMaterial(data) {
  return material({ type: 'secret', data: Uint8Array.from(data) })
}

/** RSA material from its numbers; the CRT parameters are computed when missing. */
export function rsaMaterial(type, numbers, pss) {
  const key = { type, ...numbers, pss, pssParams: pss ? encodePssParameters(pss) : undefined }
  if (key.d !== undefined && key.p !== undefined && key.q !== undefined && (key.dp === undefined || key.dq === undefined || key.qi === undefined)) {
    Object.assign(key, crtParameters(key.d, key.p, key.q))
  }
  return material(key)
}

const invalidEcKey = () => opensslError('0800007B', 'elliptic curve routines', 'invalid private key')

/** EC material from a public point (any encoding) and/or a private scalar. */
export function ecMaterial(curve, publicKey, privateKey) {
  const key = { type: 'ec', curve }
  if (privateKey !== undefined) {
    if (privateKey.length > curve.size) {
      if (privateKey.subarray(0, privateKey.length - curve.size).some((byte) => byte !== 0)) throw invalidEcKey()
      privateKey = privateKey.subarray(privateKey.length - curve.size)
    }
    const scalar = new Uint8Array(curve.size)
    scalar.set(privateKey, curve.size - privateKey.length)
    if (!curve.curve.utils.isValidSecretKey(scalar)) throw invalidEcKey()
    key.privateKey = scalar
  }
  if (publicKey !== undefined) key.publicKey = normalizePoint(curve, publicKey)
  else key.publicKey = curve.curve.getPublicKey(key.privateKey, false)
  return material(key)
}

/** A point in any SEC1 encoding (compressed, uncompressed or hybrid) → uncompressed. Throws when it is not on the curve. */
export function normalizePoint(curve, point) {
  let encoded = point
  if (point.length === 1 + 2 * curve.size && (point[0] === 6 || point[0] === 7)) {
    // Hybrid: an uncompressed point whose first byte also tells the parity of y.
    if ((point[point.length - 1] & 1) !== (point[0] & 1)) throw new Error('Invalid hybrid point')
    encoded = Uint8Array.from(point)
    encoded[0] = 4
  }
  return curve.curve.Point.fromBytes(Uint8Array.from(encoded)).toBytes(false)
}

/** An uncompressed point in the format `ECDH.getPublicKey(encoding, format)` asks for. */
export function formatPoint(curve, point, format = 'uncompressed') {
  if (format === 'uncompressed') return Uint8Array.from(point)
  if (format === 'compressed') return curve.curve.Point.fromBytes(point).toBytes(true)
  if (format === 'hybrid') {
    const hybrid = Uint8Array.from(point)
    hybrid[0] = 6 | (point[point.length - 1] & 1)
    return hybrid
  }
  throw codedError(TypeError, 'ERR_CRYPTO_ECDH_INVALID_FORMAT', `Invalid ECDH format: ${format}`)
}

export function okpMaterial(type, publicKey, privateKey) {
  const info = OKP[type]
  if ((privateKey && privateKey.length !== info.size) || (publicKey && publicKey.length !== info.size)) throw unsupportedKey()
  const key = { type }
  if (privateKey) key.privateKey = Uint8Array.from(privateKey)
  key.publicKey = publicKey ? Uint8Array.from(publicKey) : info.getPublicKey(key.privateKey)
  return material(key)
}

// --- RSA-PSS parameters --------------------------------------------------------------------------

/** RSASSA-PSS-params as OpenSSL writes them: only what differs from the defaults (SHA-1, MGF1 with SHA-1, 20). */
function encodePssParameters({ hashAlgorithm, mgf1HashAlgorithm, saltLength }) {
  const items = []
  const hashId = (name) => sequence(oid(HASH_OIDS[name]), nullValue())
  if (hashAlgorithm !== 'sha1') items.push(explicit(0, hashId(hashAlgorithm)))
  if (mgf1HashAlgorithm !== 'sha1') items.push(explicit(1, sequence(oid(OID.mgf1), hashId(mgf1HashAlgorithm))))
  if (saltLength !== 20) items.push(explicit(2, integer(saltLength)))
  return sequence(...items)
}

function decodePssParameters(element) {
  const pss = { hashAlgorithm: 'sha1', mgf1HashAlgorithm: 'sha1', saltLength: 20 }
  const hashOf = (algorithmId) => {
    const name = HASH_BY_OID[readOid(readAll(expectTag(algorithmId, TAG.SEQUENCE).value)[0])]
    if (!name) throw unsupportedKey()
    return name
  }
  for (const item of readAll(expectTag(element, TAG.SEQUENCE).value)) {
    const [inner] = readAll(item.value)
    if (item.tag === 0xa0) pss.hashAlgorithm = hashOf(inner)
    else if (item.tag === 0xa1) {
      const [mgf, hash] = readAll(expectTag(inner, TAG.SEQUENCE).value)
      if (readOid(mgf) !== OID.mgf1) throw unsupportedKey()
      pss.mgf1HashAlgorithm = hashOf(hash)
    } else if (item.tag === 0xa2) pss.saltLength = Number(readInteger(inner))
    else if (item.tag === 0xa3) {
      if (readInteger(inner) !== 1n) throw unsupportedKey()
    } else throw unsupportedKey()
  }
  return pss
}

// --- DER: encoding -------------------------------------------------------------------------------

const encodeRsaPublic = (key) => sequence(integer(key.n), integer(key.e))

function encodeRsaPrivate(key) {
  if (key.p === undefined || key.q === undefined) throw notSupported('exporting an RSA private key without its primes')
  return sequence(integer(0), integer(key.n), integer(key.e), integer(key.d), integer(key.p), integer(key.q), integer(key.dp), integer(key.dq), integer(key.qi))
}

const encodeSec1 = (key, parameters) => sequence(
  integer(1), octetString(key.privateKey), ...(parameters ? [explicit(0, oid(key.curve.oid))] : []), explicit(1, bitString(key.publicKey)),
)

function algorithmIdentifier(key) {
  if (key.type === 'rsa') return sequence(oid(OID.rsa), nullValue())
  if (key.type === 'rsa-pss') return sequence(oid(OID['rsa-pss']), ...(key.pssParams ? [key.pssParams] : []))
  if (key.type === 'ec') return sequence(oid(OID.ec), oid(key.curve.oid))
  return sequence(oid(OKP[key.type].oid))
}

export function encodeSpki(key) {
  const publicKey = key.type === 'rsa' || key.type === 'rsa-pss' ? encodeRsaPublic(key) : key.publicKey
  return sequence(algorithmIdentifier(key), bitString(publicKey))
}

export function encodePkcs8(key) {
  const inner = key.type === 'rsa' || key.type === 'rsa-pss' ? encodeRsaPrivate(key) : key.type === 'ec' ? encodeSec1(key, false) : octetString(key.privateKey)
  return sequence(integer(0), algorithmIdentifier(key), octetString(inner))
}

// --- DER: decoding -------------------------------------------------------------------------------

function decodeRsaPublic(data, type = 'rsa', pss, pssParams) {
  const items = readSequence(data)
  if (items.length !== 2) throw unsupportedKey()
  return material({ type, n: readInteger(items[0]), e: readInteger(items[1]), pss, pssParams })
}

function decodeRsaPrivate(data, type = 'rsa', pss, pssParams) {
  const items = readSequence(data)
  if (items.length < 9) throw unsupportedKey()
  if (readInteger(items[0]) !== 0n) throw notSupported('multi-prime RSA keys')
  const [n, e, d, p, q, dp, dq, qi] = items.slice(1, 9).map(readInteger)
  return material({ type, n, e, d, p, q, dp, dq, qi, pss, pssParams })
}

function decodeSec1(data, curve) {
  const items = readSequence(data)
  if (items.length < 2 || readInteger(items[0]) !== 1n) throw unsupportedKey()
  const privateKey = readOctetString(items[1])
  let publicKey
  for (const item of items.slice(2)) {
    const [inner] = readAll(item.value)
    if (item.tag === 0xa0) {
      if (inner.tag !== TAG.OID) throw notSupported('EC keys with explicit curve parameters')
      const named = CURVE_BY_OID[readOid(inner)]
      if (!named) throw notSupported(`the elliptic curve ${readOid(inner)}`, `Supported: ${getCurves().join(', ')}.`)
      if (curve && curve !== named) throw unsupportedKey()
      curve = named
    } else if (item.tag === 0xa1) {
      publicKey = readBitString(inner)
    }
  }
  if (!curve) throw unsupportedKey()
  return ecMaterial(curve, publicKey, privateKey)
}

/** `{ type, pss, pssParams, curve }` for an AlgorithmIdentifier. */
function readAlgorithm(element) {
  const [algorithm, parameters] = readAll(expectTag(element, TAG.SEQUENCE).value)
  const id = readOid(algorithm)
  if (id === OID.rsa) return { type: 'rsa' }
  if (id === OID['rsa-pss']) {
    if (!parameters || parameters.tag === TAG.NULL) return { type: 'rsa-pss' }
    return { type: 'rsa-pss', pss: decodePssParameters(parameters), pssParams: Uint8Array.from(parameters.raw) }
  }
  if (id === OID.ec) {
    if (!parameters || parameters.tag !== TAG.OID) throw notSupported('EC keys with explicit curve parameters')
    const curve = CURVE_BY_OID[readOid(parameters)]
    if (!curve) throw notSupported(`the elliptic curve ${readOid(parameters)}`, `Supported: ${getCurves().join(', ')}.`)
    return { type: 'ec', curve }
  }
  if (OKP_BY_OID[id]) return { type: OKP_BY_OID[id] }
  if (id === OID.dsa) throw notSupported('DSA keys')
  if (id === OID.dh) throw notSupported('DH keys')
  throw unsupportedKey()
}

export function decodeSpki(data) {
  const items = readSequence(data)
  if (items.length !== 2) throw unsupportedKey()
  const algorithm = readAlgorithm(items[0])
  const publicKey = readBitString(items[1])
  if (algorithm.type === 'rsa' || algorithm.type === 'rsa-pss') return decodeRsaPublic(publicKey, algorithm.type, algorithm.pss, algorithm.pssParams)
  if (algorithm.type === 'ec') return ecMaterial(algorithm.curve, publicKey)
  return okpMaterial(algorithm.type, publicKey)
}

export function decodePkcs8(data) {
  const items = readSequence(data)
  if (items.length < 3 || items[0].tag !== TAG.INTEGER || items[1].tag !== TAG.SEQUENCE) throw unsupportedKey()
  const algorithm = readAlgorithm(items[1])
  const privateKey = readOctetString(items[2])
  if (algorithm.type === 'rsa' || algorithm.type === 'rsa-pss') return decodeRsaPrivate(privateKey, algorithm.type, algorithm.pss, algorithm.pssParams)
  if (algorithm.type === 'ec') return decodeSec1(privateKey, algorithm.curve)
  return okpMaterial(algorithm.type, undefined, readOctetString(readElement(privateKey)))
}

/** The SubjectPublicKeyInfo of an X.509 certificate. */
function decodeCertificate(data) {
  const [tbs] = readSequence(data)
  const fields = readAll(expectTag(tbs, TAG.SEQUENCE).value)
  // version [0] is optional; then serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
  const spki = fields[fields[0]?.tag === 0xa0 ? 6 : 5]
  if (!spki) throw unsupportedKey()
  return decodeSpki(spki.raw)
}

// --- encrypted private keys ----------------------------------------------------------------------

const AES_CBC_OIDS = { 'aes-128-cbc': '2.16.840.1.101.3.4.1.2', 'aes-192-cbc': '2.16.840.1.101.3.4.1.22', 'aes-256-cbc': '2.16.840.1.101.3.4.1.42' }
const AES_CBC_BY_OID = Object.fromEntries(Object.entries(AES_CBC_OIDS).map(([name, value]) => [value, name]))
const HMAC_OIDS = { sha1: '1.2.840.113549.2.7', sha224: '1.2.840.113549.2.8', sha256: '1.2.840.113549.2.9', sha384: '1.2.840.113549.2.10', sha512: '1.2.840.113549.2.11' }
const HMAC_BY_OID = Object.fromEntries(Object.entries(HMAC_OIDS).map(([name, value]) => [value, name]))
const ENCRYPTION_HINT = 'Supported: PKCS#8 with PBES2 (PBKDF2 and AES-CBC) and the legacy PEM encryption with AES-CBC.'

function cbc(name, key, iv, data, decrypt) {
  const cipher = decrypt ? createDecipheriv(name, key, iv) : createCipheriv(name, key, iv)
  return concat(cipher.update(data), cipher.final())
}

function aesCbcName(cipher) {
  const name = String(cipher).toLowerCase().replace(/^aes(\d+)$/, 'aes-$1-cbc')
  if (!AES_CBC_OIDS[name]) throw notSupported(`encrypting a private key with ${cipher}`, 'Supported: aes-128-cbc, aes-192-cbc, aes-256-cbc.')
  return name
}

const missingPassphrase = () => codedError(TypeError, 'ERR_MISSING_PASSPHRASE', 'Passphrase required for encrypted key')

function passphraseBytes(passphrase, encoding) {
  if (passphrase === undefined || passphrase === null) throw missingPassphrase()
  return bytes(passphrase, encoding, 'key.passphrase')
}

/** EncryptedPrivateKeyInfo (PKCS#8, PBES2) → PrivateKeyInfo. */
function decryptPkcs8(data, passphrase) {
  const [algorithm, encrypted] = readSequence(data)
  const [scheme, parameters] = readAll(expectTag(algorithm, TAG.SEQUENCE).value)
  if (readOid(scheme) !== OID.pbes2) throw notSupported(`private keys encrypted with the scheme ${readOid(scheme)}`, ENCRYPTION_HINT)
  const [kdf, encryption] = readAll(expectTag(parameters, TAG.SEQUENCE).value)
  const [kdfId, kdfParameters] = readAll(expectTag(kdf, TAG.SEQUENCE).value)
  if (readOid(kdfId) !== OID.pbkdf2) throw notSupported(`private keys encrypted with the key derivation ${readOid(kdfId)}`, ENCRYPTION_HINT)
  const [salt, iterations, ...rest] = readAll(expectTag(kdfParameters, TAG.SEQUENCE).value)
  const prf = rest.find((item) => item.tag === TAG.SEQUENCE)
  const hash = prf ? HMAC_BY_OID[readOid(readAll(prf.value)[0])] : 'sha1'
  const [cipherId, iv] = readAll(expectTag(encryption, TAG.SEQUENCE).value)
  const cipher = AES_CBC_BY_OID[readOid(cipherId)]
  if (!hash || !cipher) throw notSupported(`private keys encrypted with the cipher ${readOid(cipherId)}`, ENCRYPTION_HINT)
  const key = pbkdf2(ALGORITHMS[hash], passphrase, Uint8Array.from(readOctetString(salt)), { c: Number(readInteger(iterations)), dkLen: Number(cipher.slice(4, 7)) / 8 })
  return cbc(cipher, key, readOctetString(iv), readOctetString(encrypted), true)
}

/** PrivateKeyInfo → EncryptedPrivateKeyInfo, with OpenSSL's defaults: PBKDF2-HMAC-SHA256, 2048 iterations. */
function encryptPkcs8(data, cipher, passphrase) {
  const name = aesCbcName(cipher)
  const salt = randomBytes(16)
  const iv = randomBytes(16)
  const key = pbkdf2(ALGORITHMS.sha256, passphrase, salt, { c: 2048, dkLen: Number(name.slice(4, 7)) / 8 })
  return sequence(
    sequence(oid(OID.pbes2), sequence(
      sequence(oid(OID.pbkdf2), sequence(octetString(salt), integer(2048), sequence(oid(HMAC_OIDS.sha256), nullValue()))),
      sequence(oid(AES_CBC_OIDS[name]), octetString(iv)),
    )),
    octetString(cbc(name, key, iv, data, false)),
  )
}

/** OpenSSL's EVP_BytesToKey with MD5 and one iteration: the key of the legacy PEM encryption. */
function legacyKey(passphrase, salt, length) {
  let key = new Uint8Array(0)
  let block = new Uint8Array(0)
  while (key.length < length) {
    block = md5(concat(block, passphrase, salt))
    key = concat(key, block)
  }
  return key.subarray(0, length)
}

/** The body of a PEM block with `Proc-Type: 4,ENCRYPTED` and `DEK-Info` headers → DER. */
function decryptLegacyPem(block, passphrase) {
  const [algorithm, ivHex] = String(block.headers['DEK-Info'] ?? '').split(',')
  const name = String(algorithm).toLowerCase()
  if (!AES_CBC_OIDS[name] || !ivHex) throw notSupported(`PEM keys encrypted with ${algorithm}`, ENCRYPTION_HINT)
  const iv = decode(ivHex.trim(), 'hex')
  return cbc(name, legacyKey(passphrase, iv.subarray(0, 8), Number(name.slice(4, 7)) / 8), iv, block.bytes, true)
}

function encryptLegacyPem(label, data, cipher, passphrase) {
  const name = aesCbcName(cipher)
  const iv = randomBytes(16)
  const encrypted = cbc(name, legacyKey(passphrase, iv.subarray(0, 8), Number(name.slice(4, 7)) / 8), iv, data, false)
  return pemEncode(label, encrypted, `Proc-Type: 4,ENCRYPTED\nDEK-Info: ${name.toUpperCase()},${buffer(iv).toString('hex').toUpperCase()}\n\n`)
}

// --- JWK -----------------------------------------------------------------------------------------

const toBase64Url = (data) => encode(buffer(data), 'base64url')

function jwkString(jwk, property) {
  if (typeof jwk[property] !== 'string') throw invalidArgType(`key.${property}`, 'of type string', jwk[property])
  return decode(jwk[property], 'base64url')
}

/** Material from a JSON Web Key (RFC 7517 / 7518 / 8037). */
function fromJwk(jwk, wantPrivate) {
  if (jwk === null || typeof jwk !== 'object') throw invalidArgType('key.key', 'of type object', jwk)
  if (jwk.kty === 'RSA') {
    const numbers = { n: bytesToBigInt(jwkString(jwk, 'n')), e: bytesToBigInt(jwkString(jwk, 'e')) }
    if (wantPrivate) {
      for (const property of ['d', 'p', 'q', 'dp', 'dq', 'qi']) numbers[property] = bytesToBigInt(jwkString(jwk, property))
    }
    return material({ type: 'rsa', ...numbers })
  }
  if (jwk.kty === 'EC') {
    const curve = Object.values(CURVES).find((entry) => entry.jwk === jwk.crv)
    if (!curve) throw notOneOf('key.crv', jwk.crv, ['P-256', 'secp256k1', 'P-384', 'P-521'])
    const x = jwkString(jwk, 'x')
    const y = jwkString(jwk, 'y')
    const d = wantPrivate ? jwkString(jwk, 'd') : undefined
    try {
      if (x.length > curve.size || y.length > curve.size) throw new Error('coordinate too long')
      const point = new Uint8Array(1 + 2 * curve.size)
      point[0] = 4
      point.set(x, 1 + curve.size - x.length)
      point.set(y, 1 + 2 * curve.size - y.length)
      return ecMaterial(curve, point, d)
    } catch {
      throw codedError(TypeError, 'ERR_CRYPTO_INVALID_JWK', 'Invalid JWK EC key')
    }
  }
  if (jwk.kty === 'OKP') {
    const type = Object.keys(OKP).find((name) => OKP[name].jwk === jwk.crv)
    if (!type) throw notOneOf('key.crv', jwk.crv, ['Ed25519', 'Ed448', 'X25519', 'X448'])
    const x = jwkString(jwk, 'x')
    const d = wantPrivate ? jwkString(jwk, 'd') : undefined
    try {
      return okpMaterial(type, x, d)
    } catch {
      throw codedError(TypeError, 'ERR_CRYPTO_INVALID_JWK', 'Invalid JWK data')
    }
  }
  throw notOneOf('key.kty', jwk.kty, ['RSA', 'EC', 'OKP'])
}

function toJwk(key, includePrivate) {
  if (key.type === 'rsa') {
    const jwk = { kty: 'RSA', n: toBase64Url(bigIntToBytes(key.n)), e: toBase64Url(bigIntToBytes(key.e)) }
    if (includePrivate) {
      if (key.p === undefined) throw notSupported('exporting an RSA private key without its primes')
      for (const property of ['d', 'p', 'q', 'dp', 'dq', 'qi']) jwk[property] = toBase64Url(bigIntToBytes(key[property]))
    }
    return jwk
  }
  if (key.type === 'ec') {
    const { size } = key.curve
    const jwk = { kty: 'EC', x: toBase64Url(key.publicKey.subarray(1, 1 + size)), y: toBase64Url(key.publicKey.subarray(1 + size)), crv: key.curve.jwk }
    if (includePrivate) jwk.d = toBase64Url(key.privateKey)
    return jwk
  }
  if (OKP[key.type]) {
    const jwk = { crv: OKP[key.type].jwk }
    if (includePrivate) jwk.d = toBase64Url(key.privateKey)
    jwk.x = toBase64Url(key.publicKey)
    jwk.kty = 'OKP'
    return jwk
  }
  throw codedError(Error, 'ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE', 'Unsupported JWK Key Type.')
}

// --- reading a key argument ----------------------------------------------------------------------

const isBytes = (value) => ArrayBuffer.isView(value) || value instanceof ArrayBuffer
const KEY_TYPES = 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey'

const invalidProperty = (name, value) => invalidArgValue(name, value)

function parsePem(text, wantPrivate, passphrase) {
  const block = pemDecode(text)
  if (!block) throw unsupportedKey()
  const { label } = block
  let data = block.bytes
  if (block.headers['Proc-Type']?.includes('ENCRYPTED')) data = decryptLegacyPem(block, passphrase())
  if (label === 'PRIVATE KEY') return decodePkcs8(data)
  if (label === 'ENCRYPTED PRIVATE KEY') return decodePkcs8(decryptPkcs8(data, passphrase()))
  if (label === 'RSA PRIVATE KEY') return decodeRsaPrivate(data)
  if (label === 'EC PRIVATE KEY') return decodeSec1(data)
  if (wantPrivate) throw unsupportedKey()
  if (label === 'PUBLIC KEY') return decodeSpki(data)
  if (label === 'RSA PUBLIC KEY') return decodeRsaPublic(data)
  if (label === 'CERTIFICATE') return decodeCertificate(data)
  throw unsupportedKey()
}

function parseDer(data, type, wantPrivate, passphrase, hasPassphrase) {
  if (wantPrivate) {
    if (type === 'pkcs1') return readSequence(data).length >= 9 ? decodeRsaPrivate(data) : decodePkcs8(data)
    if (type === 'pkcs8') return decodePkcs8(hasPassphrase ? decryptPkcs8(data, passphrase()) : data)
    if (type === 'sec1') return decodeSec1(data)
    throw invalidProperty('options.type', type)
  }
  if (type === 'pkcs1') return readSequence(data).length >= 9 ? decodeRsaPrivate(data) : decodeRsaPublic(data)
  if (type === 'spki') return decodeSpki(data)
  if (type === 'pkcs8') return decodePkcs8(hasPassphrase ? decryptPkcs8(data, passphrase()) : data)
  if (type === 'sec1') return decodeSec1(data)
  throw invalidProperty('options.type', type)
}

/** Decode with any failure of the DER reader reported the way Node reports an undecodable key. */
function guarded(parse) {
  try {
    return parse()
  } catch (error) {
    if (error instanceof NotImplementedError || error?.code) throw error
    throw unsupportedKey()
  }
}

/**
 * The material of a key argument (what Node calls `prepareAsymmetricKey`).
 * - `'private'`: a private KeyObject, or an encoded private key;
 * - `'public'`: a public or private KeyObject, or any encoded key (verify, publicEncrypt);
 * - `'create-public'`: the same, but a KeyObject must be private (createPublicKey).
 * A private key given where a public one is wanted yields its public half.
 */
export function keyMaterial(input, mode, name = 'key') {
  const wantPrivate = mode === 'private'
  const finish = (key) => (wantPrivate ? key : publicMaterial(key))
  const fromKeyObject = (key) => {
    if (key.type === 'secret' || (wantPrivate && key.type !== 'private') || (mode === 'create-public' && key.type !== 'private')) {
      throw codedError(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', `Invalid key object type ${key.type}, expected ${wantPrivate || mode === 'create-public' ? 'private' : 'one of public, private'}.`)
    }
    return finish(key[kHandle])
  }
  if (input instanceof KeyObject) return fromKeyObject(input)
  if (typeof input === 'string' || isBytes(input)) {
    return finish(guarded(() => parsePem(typeof input === 'string' ? input : buffer(bytes(input)).toString('latin1'), wantPrivate, () => passphraseBytes(undefined))))
  }
  if (input === null || typeof input !== 'object') throw invalidArgType(name, KEY_TYPES, input)
  if (isCryptoKey(input)) throw notSupported('CryptoKey arguments', 'Export the key with crypto.subtle.exportKey() and pass the result (format "der" or "jwk").')

  const { key: data, encoding, format = 'pem', type, passphrase } = input
  if (data instanceof KeyObject) return fromKeyObject(data)
  if (format === 'jwk') return finish(fromJwk(data, wantPrivate))
  if (typeof data !== 'string' && !isBytes(data)) throw invalidArgType(`${name}.key`, KEY_TYPES, data)
  if (format !== 'pem' && format !== 'der') throw invalidProperty('options.format', format)
  const getPassphrase = () => passphraseBytes(passphrase, encoding)
  if (format === 'pem') {
    const text = typeof data === 'string' && (!encoding || encoding === 'utf8' || encoding === 'utf-8') ? data : buffer(bytes(data, encoding)).toString('latin1')
    return finish(guarded(() => parsePem(text, wantPrivate, getPassphrase)))
  }
  if (type === undefined) throw invalidProperty('options.type', type)
  const der = Uint8Array.from(bytes(data, encoding))
  return finish(guarded(() => parseDer(der, type, wantPrivate, getPassphrase, passphrase !== undefined && passphrase !== null)))
}

const isCryptoKey = (value) => typeof globalThis.CryptoKey === 'function' && value instanceof globalThis.CryptoKey

// --- writing a key -------------------------------------------------------------------------------

function checkEncoding(options, name = 'options') {
  if (options === null || typeof options !== 'object') throw invalidArgType(name, 'of type object', options)
}

const onlyFor = (type, family) => codedError(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', `The selected key encoding ${type} can only be used for ${family} keys.`)

/** Validate a public key encoding (`{ type, format }`) for a key type, as Node does before generating or exporting. */
export function checkPublicEncoding(keyType, options, name = 'options') {
  checkEncoding(options, name)
  const { format, type } = options
  if (format === 'jwk') return
  if (format !== 'pem' && format !== 'der') throw invalidProperty(`${name}.format`, format)
  if (type !== 'pkcs1' && type !== 'spki') throw invalidProperty(`${name}.type`, type)
  if (type === 'pkcs1' && keyType !== 'rsa') throw onlyFor('pkcs1', 'RSA')
}

/** Validate a private key encoding (`{ type, format, cipher, passphrase }`) for a key type. */
export function checkPrivateEncoding(keyType, options, name = 'options') {
  checkEncoding(options, name)
  const { format, type, cipher, passphrase } = options
  if (format === 'jwk') {
    if (passphrase !== undefined) throw codedError(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', 'The selected key encoding jwk does not support encryption.')
    return
  }
  if (format !== 'pem' && format !== 'der') throw invalidProperty(`${name}.format`, format)
  if (type !== 'pkcs1' && type !== 'pkcs8' && type !== 'sec1') throw invalidProperty(`${name}.type`, type)
  if (type === 'pkcs1' && keyType !== 'rsa') throw onlyFor('pkcs1', 'RSA')
  if (type === 'sec1' && keyType !== 'ec') throw onlyFor('sec1', 'EC')
  if (cipher !== undefined && cipher !== null) {
    if (typeof cipher !== 'string') throw invalidArgType(`${name}.cipher`, 'of type string', cipher)
    if (format === 'der' && type !== 'pkcs8') throw codedError(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', `The selected key encoding ${type} does not support encryption.`)
    if (typeof passphrase !== 'string' && !isBytes(passphrase)) throw invalidProperty(`${name}.passphrase`, passphrase)
  }
}

/** `publicKey.export(options)` and `publicKeyEncoding` of generateKeyPair. */
export function exportPublicKey(key, options, name = 'options') {
  checkPublicEncoding(key.type, options, name)
  const { format, type } = options
  if (format === 'jwk') return toJwk(key, false)
  const der = type === 'pkcs1' ? encodeRsaPublic(key) : encodeSpki(key)
  return format === 'der' ? buffer(der) : pemEncode(type === 'pkcs1' ? 'RSA PUBLIC KEY' : 'PUBLIC KEY', der)
}

/** `privateKey.export(options)` and `privateKeyEncoding` of generateKeyPair. */
export function exportPrivateKey(key, options, name = 'options') {
  checkPrivateEncoding(key.type, options, name)
  const { format, type, cipher, passphrase } = options
  if (format === 'jwk') return toJwk(key, true)
  const encrypted = cipher !== undefined && cipher !== null
  const secret = encrypted ? bytes(passphrase, options.encoding) : undefined
  if (type === 'pkcs8') {
    const der = encrypted ? encryptPkcs8(encodePkcs8(key), cipher, secret) : encodePkcs8(key)
    return format === 'der' ? buffer(der) : pemEncode(encrypted ? 'ENCRYPTED PRIVATE KEY' : 'PRIVATE KEY', der)
  }
  const der = type === 'pkcs1' ? encodeRsaPrivate(key) : encodeSec1(key, true)
  const label = type === 'pkcs1' ? 'RSA PRIVATE KEY' : 'EC PRIVATE KEY'
  if (format === 'der') return buffer(der)
  return encrypted ? encryptLegacyPem(label, der, cipher, secret) : pemEncode(label, der)
}

// --- KeyObject -----------------------------------------------------------------------------------

const kHandle = Symbol('kHandle')
const kType = Symbol('kKeyType')

/** The material of a KeyObject (for the other files of `crypto`). */
export const materialOf = (keyObject) => keyObject[kHandle]

export const isKeyObject = (value) => value instanceof KeyObject

/** Node's KeyObject: a secret, public or private key. */
export class KeyObject {
  constructor(type, handle) {
    if (type !== 'secret' && type !== 'public' && type !== 'private') throw invalidArgValue('type', type)
    if (handle === null || typeof handle !== 'object' || !MATERIALS.has(handle)) throw invalidArgType('handle', 'of type object', handle)
    Object.defineProperty(this, kType, { value: type })
    Object.defineProperty(this, kHandle, { value: handle })
  }

  get type() {
    return this[kType]
  }

  /** Node converts a CryptoKey synchronously; Web Crypto in a webview only exports keys asynchronously. */
  static from(key) {
    if (!isCryptoKey(key)) throw invalidArgType('key', 'an instance of CryptoKey', key)
    throw notSupported('KeyObject.from(cryptoKey)', 'Web Crypto exports keys asynchronously: use crypto.subtle.exportKey("jwk" | "spki" | "pkcs8", key) and createSecretKey / createPublicKey / createPrivateKey.')
  }

  equals(otherKeyObject) {
    if (!(otherKeyObject instanceof KeyObject)) throw invalidArgType('otherKeyObject', 'an instance of KeyObject', otherKeyObject)
    if (otherKeyObject.type !== this.type) return false
    const mine = this[kHandle]
    const theirs = otherKeyObject[kHandle]
    if (mine.type !== theirs.type) return false
    if (mine.type === 'secret') return equalBytes(mine.data, theirs.data)
    return equalBytes(encodeSpki(mine), encodeSpki(theirs))
  }
}
Object.defineProperty(KeyObject.prototype, Symbol.toStringTag, { value: 'KeyObject', configurable: true })

const toCryptoKey = () => {
  throw notSupported('KeyObject.prototype.toCryptoKey', 'Web Crypto imports keys asynchronously: use crypto.subtle.importKey() with key.export().')
}

class SecretKeyObject extends KeyObject {
  constructor(handle) {
    super('secret', handle)
  }

  get symmetricKeySize() {
    return this[kHandle].data.length
  }

  export(options) {
    if (options !== undefined) {
      checkEncoding(options)
      if (options.format === 'jwk') return { kty: 'oct', k: toBase64Url(this[kHandle].data) }
      if (options.format !== undefined && options.format !== 'buffer') throw notOneOf('options.format', options.format, [undefined, 'buffer', 'jwk'])
    }
    return Buffer.from(this[kHandle].data)
  }

  toCryptoKey() {
    return toCryptoKey()
  }
}

class AsymmetricKeyObject extends KeyObject {
  get asymmetricKeyType() {
    return this[kHandle].type
  }

  get asymmetricKeyDetails() {
    const key = this[kHandle]
    if (key.type === 'rsa' || key.type === 'rsa-pss') {
      const details = { modulusLength: bitLength(key.n), publicExponent: key.e }
      if (key.pss) Object.assign(details, key.pss)
      return details
    }
    if (key.type === 'ec') return { namedCurve: key.curve.name }
    return {}
  }

  toCryptoKey() {
    return toCryptoKey()
  }
}

class PublicKeyObject extends AsymmetricKeyObject {
  constructor(handle) {
    super('public', handle)
  }

  export(options) {
    return exportPublicKey(this[kHandle], options)
  }
}

class PrivateKeyObject extends AsymmetricKeyObject {
  constructor(handle) {
    super('private', handle)
  }

  export(options) {
    return exportPrivateKey(this[kHandle], options)
  }
}

/** A KeyObject around material. */
export function keyObjectFor(key) {
  if (key.type === 'secret') return new SecretKeyObject(key)
  return isPrivateMaterial(key) ? new PrivateKeyObject(key) : new PublicKeyObject(key)
}

/** `crypto.createSecretKey(key, [encoding])`. */
export function createSecretKey(key, encoding) {
  if (typeof key !== 'string' && !isBytes(key)) throw invalidArgType('key', 'an instance of ArrayBuffer, Buffer, TypedArray, or DataView', key)
  return new SecretKeyObject(secretMaterial(bytes(key, encoding)))
}

/** `crypto.createPublicKey(key)`: from PEM, DER, JWK, a certificate (PEM), or a private key. */
export function createPublicKey(key) {
  return new PublicKeyObject(keyMaterial(key, 'create-public'))
}

/** `crypto.createPrivateKey(key)`: from PEM, DER or JWK. */
export function createPrivateKey(key) {
  if (key instanceof KeyObject) throw invalidArgType('key', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', key)
  return new PrivateKeyObject(keyMaterial(key, 'private'))
}

/** The bytes of a secret key argument: bytes, a string, or a secret KeyObject. */
export function secretBytes(key, encoding, name = 'key') {
  if (key instanceof KeyObject) {
    if (key.type !== 'secret') throw codedError(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', `Invalid key object type ${key.type}, expected secret.`)
    return key[kHandle].data
  }
  return bytes(key, encoding, name)
}
