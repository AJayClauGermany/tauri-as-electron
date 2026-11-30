/**
 * RSA in BigInt: the private and public operations (with CRT), the paddings
 * of PKCS#1 v2.2 (EMSA-PKCS1-v1_5, EMSA-PSS, RSAES-OAEP, RSAES-PKCS1-v1_5),
 * prime tests (Miller-Rabin) and key generation.
 *
 * A key is a plain object `{ n, e }` plus, for a private key,
 * `{ d, p, q, dp, dq, qi }`, all BigInt.
 */
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bigIntToBytes, bitLength, bytesToBigInt, nullValue, octetString, oid, sequence } from './crypto-asn1.js'
import { ALGORITHMS, concat, equalBytes, opensslError, randomBytes } from './crypto-util.js'

// --- arithmetic ----------------------------------------------------------------------------------

/** `base ** exponent % modulus`, with a 4-bit window. */
export function modPow(base, exponent, modulus) {
  if (modulus === 1n) return 0n
  base %= modulus
  if (base < 0n) base += modulus
  if (exponent === 0n) return 1n
  const table = [1n, base]
  for (let i = 2; i < 16; i++) table.push((table[i - 1] * base) % modulus)
  const digits = exponent.toString(16)
  let result = table[parseInt(digits[0], 16)]
  for (let i = 1; i < digits.length; i++) {
    result = (result * result) % modulus
    result = (result * result) % modulus
    result = (result * result) % modulus
    result = (result * result) % modulus
    const digit = parseInt(digits[i], 16)
    if (digit) result = (result * table[digit]) % modulus
  }
  return result
}

export function gcd(a, b) {
  while (b) [a, b] = [b, a % b]
  return a
}

/** The inverse of `a` modulo `m`, or undefined when they are not coprime. */
export function modInverse(a, m) {
  let [r0, r1] = [((a % m) + m) % m, m]
  let [s0, s1] = [1n, 0n]
  while (r1) {
    const quotient = r0 / r1
    ;[r0, r1] = [r1, r0 - quotient * r1]
    ;[s0, s1] = [s1, s0 - quotient * s1]
  }
  return r0 === 1n ? ((s0 % m) + m) % m : undefined
}

/** A uniformly random BigInt of exactly `bits` random bits (below `2 ** bits`). */
export function randomBits(bits) {
  const data = randomBytes(Math.ceil(bits / 8))
  const extra = data.length * 8 - bits
  if (extra) data[0] &= 0xff >> extra
  return bytesToBigInt(data)
}

/** A uniformly random BigInt in `[min, max)`. */
export function randomBetween(min, max) {
  const range = max - min
  const bits = bitLength(range)
  for (;;) {
    const value = randomBits(bits)
    if (value < range) return min + value
  }
}

// --- primes --------------------------------------------------------------------------------------

/** The odd primes below 2000, for trial division. */
const SMALL_PRIMES = (() => {
  const primes = []
  for (let n = 3; n < 2000; n += 2) if (primes.every((p) => n % p)) primes.push(n)
  return primes
})()

function millerRabin(n, rounds) {
  const n1 = n - 1n
  let s = 0
  let d = n1
  while (!(d & 1n)) {
    d >>= 1n
    s += 1
  }
  for (let round = 0; round < rounds; round++) {
    let x = modPow(randomBetween(2n, n1), d, n)
    if (x === 1n || x === n1) continue
    let composite = true
    for (let i = 1; i < s; i++) {
      x = (x * x) % n
      if (x === n1) {
        composite = false
        break
      }
      if (x === 1n) break
    }
    if (composite) return false
  }
  return true
}

/** The Miller-Rabin rounds OpenSSL uses for a number that may have been chosen by an adversary. */
const checksFor = (n) => (bitLength(n) > 2048 ? 128 : 64)

/** Whether `n` is prime, with an error probability of at most `4 ** -rounds`. */
export function isProbablePrime(n, rounds = 0) {
  if (n < 2n) return false
  if (n === 2n) return true
  if (!(n & 1n)) return false
  for (const prime of SMALL_PRIMES) {
    const p = BigInt(prime)
    if (n === p) return true
    if (n % p === 0n) return false
  }
  if (n < 4000000n) return true // below 2000²: no factor under 2000 means prime
  return millerRabin(n, rounds || checksFor(n))
}

/** Rounds for a random candidate (FIPS 186-5 table B.1, with a margin): errors there are far rarer than 4^-rounds. */
const roundsForRandom = (bits) => (bits >= 1024 ? 6 : bits >= 512 ? 10 : bits >= 256 ? 20 : 40)

/**
 * A random prime of exactly `bits` bits.
 * - `safe`: (p - 1) / 2 is prime too;
 * - `add`, `rem`: p % add === rem (rem defaults to 1, or 3 for a safe prime);
 * - `accept(p)`: an extra condition (RSA: p - 1 coprime with e);
 * - `topTwo`: set the two highest bits, so that a product of two such primes has all its bits.
 */
export function randomPrime(bits, { safe = false, add, rem, accept, topTwo = true } = {}) {
  if (bits < 2 || (safe && bits < 3)) throw new RangeError('Prime size too small')
  const rounds = roundsForRandom(bits)
  const top = 1n << BigInt(bits - 1)
  const limit = 1n << BigInt(bits)
  const isPrime = (p) => {
    if (!safe) return isProbablePrime(p, rounds)
    const q = (p - 1n) >> 1n
    // One cheap round on each first: most candidates fail here.
    return isProbablePrime(q, 1) && isProbablePrime(p, 1) && isProbablePrime(q, rounds) && isProbablePrime(p, rounds)
  }
  for (;;) {
    let candidate = randomBits(bits) | top | 1n
    if (topTwo && bits > 2) candidate |= top >> 1n
    if (add !== undefined) {
      const remainder = rem ?? (safe ? 3n : 1n)
      candidate = candidate - (candidate % add) + remainder
      if (candidate < top) candidate += add
      for (let tries = 0; tries < 4096 && candidate < limit; tries++, candidate += add) {
        if (isPrime(candidate) && (!accept || accept(candidate))) return candidate
      }
      continue
    }
    if (bits <= 16) {
      if (candidate < limit && isPrime(candidate) && (!accept || accept(candidate))) return candidate
      continue
    }
    if (safe) candidate |= 3n // p ≡ 3 (mod 4), so that (p - 1) / 2 is odd
    // Sieve an interval above the candidate with its remainders by the small primes.
    const step = safe ? 4 : 2
    const remainders = SMALL_PRIMES.map((prime) => Number(candidate % BigInt(prime)))
    for (let delta = 0; delta < 1 << 16; delta += step) {
      let divisible = false
      for (let i = 0; i < SMALL_PRIMES.length; i++) {
        const prime = SMALL_PRIMES[i]
        const r = (remainders[i] + delta) % prime
        // p ≡ 0, or for a safe prime (p - 1) / 2 ≡ 0, that is p ≡ 1
        if (r === 0 || (safe && r === 1)) {
          divisible = true
          break
        }
      }
      if (divisible) continue
      const p = candidate + BigInt(delta)
      if (p >= limit) break
      if (isPrime(p) && (!accept || accept(p))) return p
    }
  }
}

// --- keys ----------------------------------------------------------------------------------------

/** The CRT parameters of a private key from its primes. */
export function crtParameters(d, p, q) {
  return { dp: d % (p - 1n), dq: d % (q - 1n), qi: modInverse(q, p) }
}

/** A new RSA key of `bits` bits: `{ n, e, d, p, q, dp, dq, qi }`. */
export function generateRsaKey(bits, e = 65537n) {
  if (e < 3n || !(e & 1n)) throw opensslError('02000065', 'rsa routines', 'bad e value')
  const pBits = Math.ceil(bits / 2)
  const qBits = bits - pBits
  const accept = (prime) => gcd(prime - 1n, e) === 1n
  for (;;) {
    let p = randomPrime(pBits, { accept })
    let q = randomPrime(qBits, { accept })
    if (p === q) continue
    if (p < q) [p, q] = [q, p]
    const n = p * q
    if (bitLength(n) !== bits) continue
    // FIPS 186-5: the primes must not be close to each other.
    if (bits >= 512 && bitLength(p - q) <= pBits - 100) continue
    const lambda = ((p - 1n) * (q - 1n)) / gcd(p - 1n, q - 1n)
    const d = modInverse(e, lambda)
    if (d === undefined) continue
    return { n, e, d, p, q, ...crtParameters(d, p, q) }
  }
}

export const modulusBytes = (key) => Math.ceil(bitLength(key.n) / 8)

const tooLarge = () => opensslError('02000084', 'rsa routines', 'data too large for modulus')

/** `m ** e % n`. */
export function rsaPublic(key, message) {
  if (message >= key.n) throw tooLarge()
  return modPow(message, key.e, key.n)
}

/** `c ** d % n`, by the Chinese remainder theorem when the primes are known. */
export function rsaPrivate(key, cipher) {
  if (cipher >= key.n) throw tooLarge()
  const { n, e, d, p, q } = key
  if (p === undefined || q === undefined || p === 0n) return modPow(cipher, d, n)
  const dp = key.dp ?? d % (p - 1n)
  const dq = key.dq ?? d % (q - 1n)
  const qi = key.qi ?? modInverse(q, p)
  const m1 = modPow(cipher % p, dp, p)
  const m2 = modPow(cipher % q, dq, q)
  const h = (qi * (((m1 - m2) % p) + p)) % p
  const message = m2 + h * q
  // A faulty CRT computation would leak the key: check the result with the public exponent.
  if (e !== undefined && modPow(message, e, n) !== cipher) return modPow(cipher, d, n)
  return message
}

/** The public operation on bytes: a block as long as the modulus in, the same out. */
export function publicOperation(key, block) {
  return bigIntToBytes(rsaPublic(key, bytesToBigInt(block)), modulusBytes(key))
}

export function privateOperation(key, block) {
  return bigIntToBytes(rsaPrivate(key, bytesToBigInt(block)), modulusBytes(key))
}

// --- signature paddings --------------------------------------------------------------------------

export const HASH_OIDS = {
  md5: '1.2.840.113549.2.5',
  sha1: '1.3.14.3.2.26',
  ripemd160: '1.3.36.3.2.1',
  sha224: '2.16.840.1.101.3.4.2.4',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  'sha512-224': '2.16.840.1.101.3.4.2.5',
  'sha512-256': '2.16.840.1.101.3.4.2.6',
  'sha3-224': '2.16.840.1.101.3.4.2.7',
  'sha3-256': '2.16.840.1.101.3.4.2.8',
  'sha3-384': '2.16.840.1.101.3.4.2.9',
  'sha3-512': '2.16.840.1.101.3.4.2.10',
}

const tooSmall = () => opensslError('02000070', 'rsa routines', 'digest too big for rsa key')

/** EMSA-PKCS1-v1_5: `00 01 FF… 00 DigestInfo`. */
export function pkcs1SignatureBlock(hashName, digest, length) {
  const hashOid = HASH_OIDS[hashName]
  if (!hashOid) throw opensslError('0308010C', 'digital envelope routines', 'unsupported')
  const info = sequence(sequence(oid(hashOid), nullValue()), octetString(digest))
  return type1Block(info, length)
}

/** `00 01 FF… 00 data` (the padding of privateEncrypt and of PKCS#1 v1.5 signatures). */
export function type1Block(data, length) {
  if (data.length > length - 11) throw tooSmall()
  const block = new Uint8Array(length).fill(0xff)
  block[0] = 0
  block[1] = 1
  block[length - data.length - 1] = 0
  block.set(data, length - data.length)
  return block
}

/** The data of a `00 01 FF… 00 data` block, or undefined when it is not one. */
export function type1Unpad(block) {
  if (block.length < 11 || block[0] !== 0 || block[1] !== 1) return undefined
  let index = 2
  while (index < block.length && block[index] === 0xff) index += 1
  if (index < 10 || index >= block.length || block[index] !== 0) return undefined
  return block.slice(index + 1)
}

/** MGF1 (PKCS#1 B.2.1). */
export function mgf1(hash, seed, length) {
  const out = new Uint8Array(length)
  const counter = new Uint8Array(4)
  for (let offset = 0, i = 0; offset < length; i++) {
    new DataView(counter.buffer).setUint32(0, i)
    const block = hash(concat(seed, counter))
    out.set(block.subarray(0, Math.min(block.length, length - offset)), offset)
    offset += block.length
  }
  return out
}

export const PSS_SALTLEN_DIGEST = -1
export const PSS_SALTLEN_MAX = -2
/** OpenSSL's default for an RSA-PSS key without restrictions: the digest length, or less when the key is too small. */
export const PSS_SALTLEN_DIGEST_MAX = -4

/** EMSA-PSS-ENCODE for a modulus of `modulusBits` bits; the result is as long as the modulus. */
export function pssEncode(digest, modulusBits, hashName, mgfHashName, saltLength) {
  const hash = ALGORITHMS[hashName]
  const emBits = modulusBits - 1
  const emLength = Math.ceil(emBits / 8)
  const hLength = hash.outputLen
  if (digest.length !== hLength) throw opensslError('0200008F', 'rsa routines', 'invalid digest length')
  if (saltLength === PSS_SALTLEN_DIGEST) saltLength = hLength
  else if (saltLength === PSS_SALTLEN_MAX || saltLength === undefined) saltLength = emLength - hLength - 2
  else if (saltLength === PSS_SALTLEN_DIGEST_MAX) saltLength = Math.min(hLength, emLength - hLength - 2)
  if (saltLength < 0 || emLength < hLength + saltLength + 2) throw opensslError('0200006E', 'rsa routines', 'data too large for key size')
  const salt = randomBytes(saltLength)
  const h = hash(concat(new Uint8Array(8), digest, salt))
  const db = new Uint8Array(emLength - hLength - 1)
  db[db.length - saltLength - 1] = 1
  db.set(salt, db.length - saltLength)
  const mask = mgf1(ALGORITHMS[mgfHashName], h, db.length)
  for (let i = 0; i < db.length; i++) db[i] ^= mask[i]
  db[0] &= 0xff >> (8 * emLength - emBits)
  const em = concat(db, h, new Uint8Array([0xbc]))
  // emLength is one byte less than the modulus when its bit length is 1 modulo 8.
  return em.length < Math.ceil(modulusBits / 8) ? concat(new Uint8Array(1), em) : em
}

/** EMSA-PSS-VERIFY. `saltLength` -2 accepts any salt length; `minimumSaltLength` is the restriction of an RSA-PSS key. */
export function pssVerify(digest, block, modulusBits, hashName, mgfHashName, saltLength, minimumSaltLength = 0) {
  const hash = ALGORITHMS[hashName]
  const emBits = modulusBits - 1
  const emLength = Math.ceil(emBits / 8)
  const hLength = hash.outputLen
  if (digest.length !== hLength) return false
  let em = block
  if (em.length > emLength) {
    if (em[0] !== 0) return false
    em = em.subarray(em.length - emLength)
  }
  if (saltLength === PSS_SALTLEN_DIGEST) saltLength = hLength
  if (emLength < hLength + 2 || em[em.length - 1] !== 0xbc) return false
  const db = em.slice(0, emLength - hLength - 1)
  const h = em.subarray(emLength - hLength - 1, emLength - 1)
  const unused = 8 * emLength - emBits
  if (db[0] & ~(0xff >> unused) & 0xff) return false
  const mask = mgf1(ALGORITHMS[mgfHashName], h, db.length)
  for (let i = 0; i < db.length; i++) db[i] ^= mask[i]
  db[0] &= 0xff >> unused
  let index = 0
  while (index < db.length && db[index] === 0) index += 1
  if (index === db.length || db[index] !== 1) return false
  const salt = db.subarray(index + 1)
  if (saltLength !== undefined && saltLength >= 0 && salt.length !== saltLength) return false
  if (salt.length < minimumSaltLength) return false
  return equalBytes(hash(concat(new Uint8Array(8), digest, salt)), h)
}

// --- encryption paddings -------------------------------------------------------------------------

const tooLargeForKey = () => opensslError('0200006E', 'rsa routines', 'data too large for key size')

/** EME-OAEP encoding (PKCS#1 7.1.1). */
export function oaepEncode(message, length, hashName, label = new Uint8Array(0), mgfHashName = hashName) {
  const hash = ALGORITHMS[hashName]
  const hLength = hash.outputLen
  if (message.length > length - 2 * hLength - 2) throw tooLargeForKey()
  const db = new Uint8Array(length - hLength - 1)
  db.set(hash(label))
  db[db.length - message.length - 1] = 1
  db.set(message, db.length - message.length)
  const seed = randomBytes(hLength)
  const dbMask = mgf1(ALGORITHMS[mgfHashName], seed, db.length)
  for (let i = 0; i < db.length; i++) db[i] ^= dbMask[i]
  const seedMask = mgf1(ALGORITHMS[mgfHashName], db, hLength)
  for (let i = 0; i < hLength; i++) seed[i] ^= seedMask[i]
  return concat(new Uint8Array(1), seed, db)
}

const oaepError = () => opensslError('02000079', 'rsa routines', 'oaep decoding error')

/** EME-OAEP decoding: one error for every way it can fail. */
export function oaepDecode(block, hashName, label = new Uint8Array(0), mgfHashName = hashName) {
  const hash = ALGORITHMS[hashName]
  const hLength = hash.outputLen
  if (block.length < 2 * hLength + 2) throw oaepError()
  const seed = block.slice(1, 1 + hLength)
  const db = block.slice(1 + hLength)
  const seedMask = mgf1(ALGORITHMS[mgfHashName], db, hLength)
  for (let i = 0; i < hLength; i++) seed[i] ^= seedMask[i]
  const dbMask = mgf1(ALGORITHMS[mgfHashName], seed, db.length)
  for (let i = 0; i < db.length; i++) db[i] ^= dbMask[i]
  let bad = block[0]
  const labelHash = hash(label)
  for (let i = 0; i < hLength; i++) bad |= db[i] ^ labelHash[i]
  // Find the 01 separator without stopping at the first difference.
  let index = 0
  let found = 0
  for (let i = hLength; i < db.length; i++) {
    const isOne = db[i] === 1 ? 1 : 0
    const isZero = db[i] === 0 ? 1 : 0
    if (!found && isOne) index = i
    if (!found && !isOne && !isZero) bad |= 1
    found |= isOne
  }
  if (bad || !found) throw oaepError()
  return db.slice(index + 1)
}

/** EME-PKCS1-v1_5 encoding: `00 02 random-nonzero 00 message`. */
export function pkcs1EncryptionBlock(message, length) {
  if (message.length > length - 11) throw tooLargeForKey()
  const block = new Uint8Array(length)
  block[1] = 2
  const padding = length - message.length - 3
  const random = randomBytes(padding)
  for (let i = 0; i < padding; i++) {
    while (random[i] === 0) random[i] = randomBytes(1)[0]
    block[2 + i] = random[i]
  }
  block.set(message, length - message.length)
  return block
}

/** The PRF of the implicit rejection: HMAC-SHA256(kdk, counter || label || bits) blocks. */
function rejectionPrf(kdk, label, length) {
  const out = new Uint8Array(length)
  const bits = length * 8
  for (let offset = 0, counter = 0; offset < length; offset += 32, counter++) {
    const block = hmac(sha256, kdk, concat(new Uint8Array([counter >> 8, counter & 0xff]), label, new Uint8Array([(bits >> 8) & 0xff, bits & 0xff])))
    out.set(block.subarray(0, Math.min(32, length - offset)), offset)
  }
  return out
}

const LABEL_MESSAGE = new Uint8Array([109, 101, 115, 115, 97, 103, 101]) // "message"
const LABEL_LENGTH = new Uint8Array([108, 101, 110, 103, 116, 104]) // "length"

/**
 * The message of a `00 02 padding 00 message` block, with the "implicit
 * rejection" of OpenSSL 3.2+ (and so of Node): a block that is not correctly
 * padded yields a pseudo-random message derived from the key and the
 * ciphertext instead of an error, which denies an attacker the padding
 * oracle of Bleichenbacher's attack.
 */
export function pkcs1EncryptionUnpad(block, key, cipher) {
  const length = block.length
  // The key derivation key: HMAC-SHA256(SHA-256(d), ciphertext), both as long as the modulus.
  const kdk = hmac(sha256, sha256(bigIntToBytes(key.d, length)), cipher)
  const synthetic = rejectionPrf(kdk, LABEL_MESSAGE, length)
  const candidates = rejectionPrf(kdk, LABEL_LENGTH, 256)
  const maximum = length - 10
  let mask = maximum
  for (const shift of [1, 2, 4, 8]) mask |= mask >> shift
  let syntheticLength = 0
  for (let i = 0; i < candidates.length; i += 2) {
    const candidate = ((candidates[i] << 8) | candidates[i + 1]) & mask
    if (candidate < maximum) syntheticLength = candidate
  }
  let good = block[0] === 0 && block[1] === 2
  let zero = 0
  for (let i = 2; i < length; i++) if (!zero && block[i] === 0) zero = i
  if (zero < 10) good = false
  return good ? block.slice(zero + 1) : synthetic.slice(length - syntheticLength)
}
