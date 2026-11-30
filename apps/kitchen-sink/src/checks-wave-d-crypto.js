// Checks for Node's `crypto` beyond hashes (wave D): createCipheriv /
// createDecipheriv, KeyObject and the key formats, sign / verify, RSA
// encryption, key generation and key agreement. Same shape as checks.js
// and, like it, runs unchanged on Electron and on Tauri: the constants
// below were produced by real Node, so both runtimes must agree with it.
import crypto from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const MESSAGE = 'tauri-electron wave D'
// Throwaway test keys: crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }) and ('ec', { namedCurve: 'P-256' }) in Node
const RSA_PRIVATE_PEM = `-----BEGIN PRIVATE KEY-----
MIICeAIBADANBgkqhkiG9w0BAQEFAASCAmIwggJeAgEAAoGBAOxKus1t+rOkkUjH
cMcxH7SwiIusrH7fMSq9qf6k7uGqU0+MjJnxFIsGsS2dnYRmpp+5wX5xotFQP2Ly
8JvTihEvb0YMSn8eTSBSm1VnqHDwdz2HUatiiENjU6CUHaymgZMbO0NxzZOd5Mm3
c4LrHFHHUdt2kBWPHmhkYpPYfqbpAgMBAAECgYAc/7LbQVMSNvEpmGhr2ciFWWD4
m1F0JJoZH7u8J6u1gDzHN32N6vtVcJXP/lb1h8+NLLPle7a6r3mIAD6tMRHxe5UR
VDfXvqUMIUuNI6rdjt2AuSfoFQ0zV/Q8r4h9tQpXepbkfRYaskfNEknnZnPY1pCP
OelTLD82xaEP8g2egQJBAP4pR8r7swRRgOCGmsjeT1RDIT2loOSE1+cSEzx4RUVl
j9lxd0je7MaLPIZuldDawV39K2gZBErlDX+M73deHpkCQQDuAFq1gn0WK4hTscp2
z/Lk1dCDlKOfXG7KaM8DQxOe2yD8xXdeSluV3KTGG0/TFCq0d1snXp7CeiBVazAa
zIzRAkEAqt/cCacRIx0ctVcp51Q3J2J+jbC2LAz4Dr1DO4tsnwx6GunDFbXyoEVq
KsNca+82w9b7AOCY1zWJzrBVKv6XOQJBAOsh6HwIleIQUhg1v0wQd+zCnMVSVTC9
FivcziBv5XN9FCMGR78dAUyWdyfNldh4xRQUEzdbEMgb9dPOGPFxAvECQQDt+q59
YuMYWjQ2X7fYpfeIMQvvl2GGbqUtyyT9wEi8W7OfLrW8WDe3NlM2GeQSoc+jSxpX
aqt+zTkSlgaKlHbw
-----END PRIVATE KEY-----
`
const RSA_PUBLIC_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDsSrrNbfqzpJFIx3DHMR+0sIiL
rKx+3zEqvan+pO7hqlNPjIyZ8RSLBrEtnZ2EZqafucF+caLRUD9i8vCb04oRL29G
DEp/Hk0gUptVZ6hw8Hc9h1GrYohDY1OglB2spoGTGztDcc2TneTJt3OC6xxRx1Hb
dpAVjx5oZGKT2H6m6QIDAQAB
-----END PUBLIC KEY-----
`
const RSA_ENCRYPTED_PEM = `-----BEGIN ENCRYPTED PRIVATE KEY-----
MIIC5TBfBgkqhkiG9w0BBQ0wUjAxBgkqhkiG9w0BBQwwJAQQvjCc5kVDbi/OJG6y
sWfaoAICCAAwDAYIKoZIhvcNAgkFADAdBglghkgBZQMEASoEEE65Xbj/cZ9r/eQA
2oj45k4EggKA7YlNvtWMJKAD4lY6cfkLgdmISKL4H/ExieYN3PHhwxcN/wUZFPv7
J5yevONXQOUWXE35bTp+QtTCBARP6afLbyynHkTsVfFZVKB0GlnEmQmt3wjuLNLg
wAvTTcRpxRWBMkginmjV8FH6lqgtvnKdRPUaP3VAOwcMiWNEu6RYRd53sRWFc1h8
VXcO0NS7ODZ4nu5kywlfK1U0k7D1heIzMM19XKBgOQNpXn7jJUSpD3hLFi/cHzg8
ijeFikUCG2ihCnQ+JcreeUOnDSvoZkYUZu7j2iUJTvOWxnxPW0v1q8g6DkQLH1iU
38/aIhhEDICHDvDGA2MvcrePZEfxlWYBiIIRHG6hlNJ1pMzlfvgJzZLsHUqEBGbm
50JNg2GbV9XmvdpkAHMGiSsm90cbpa2WE+4w4wSeTGijBvA+ARk0dhkBo8h1GaB/
m2jM+8hWguPY1OVk9wVi0uUf+xqccSzJXsYPeibErIKrpa86qLNycOtEXnNZgn0g
poH0+YjgNH4X3douIXtnYse32VLJBSS51z+j+8u2wa/M2ZvCvMCTNvBpr3XfH0D3
Skwb6ejQ5VdDvJB6RL9qmehjIFBEvIkeayxPNEh4K3o0vXTQvGxAoQaRUFkIXabt
hjz3R5V7izZqTC1kzA3nVtwRxSjZnOYekuDYAQIQZjBOCEV5MxCv2c7a0mBW8X1Z
vevKQ0hou2pShg0Ma1JN89JoJy2s0PUsapbCYXbi2C898T0NxOc5ACTEJRSyndmV
g7uEkEr6Uu05xVJhU0B0V4a2Lj+QAFGEvZaAqVuyWbgXhjpLoTpQEe3tkPNzwVT3
KqHwOHH64TBAnwcRNBvkBxQRFMU+FIOgjg==
-----END ENCRYPTED PRIVATE KEY-----
` // passphrase 'correct horse', aes-256-cbc
const EC_PRIVATE_PEM = `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIIdZdBJoyHglFpEQgy4ic9chOy8FJ0kPR+PgCa7N4KeRoAoGCCqGSM49
AwEHoUQDQgAEXzCd93oi4IwdtaUA6jVglW0GTOfHkoDkwKXwHYi5GCwT0S+MvV4W
kKLgM5bhKXSkmeoqxfkuez+6nIhr389xsQ==
-----END EC PRIVATE KEY-----
`
const EC_PUBLIC_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEXzCd93oi4IwdtaUA6jVglW0GTOfH
koDkwKXwHYi5GCwT0S+MvV4WkKLgM5bhKXSkmeoqxfkuez+6nIhr389xsQ==
-----END PUBLIC KEY-----
`
// crypto.sign('sha256', MESSAGE, key) and friends in Node (base64)
const NODE_RSA_SHA256 = 'gkRCrNnm91leWFp5PPgDeha6os+1WBDb774AzGPUw+vSXsGOqDCuevXqiElpR/pRp5+9tr04boma4Mq0XUvpsZV02yDROsDt+mk0nSVK+xMEKj2LElk+1JxXMKV6HGwze2mIrk3CMjizbcJD4loPUiZ92ZOoNQ/2lxpd8RirCX8='
const NODE_RSA_PSS_SHA256 = 'zVSbjTbFTplS4rJL+unQKCFsFt5jmeUi2mblUVO66rHqYzwPCvLdj2HjKFW+jT5vqSzeLNv47cVCx56ZDD9XB/nZ0NBi5jK/Jcdfj0yAQlDNF0PUVQodMPDlAYlx804L2fX7rr0nkQ234fEfvX2th1inQfrAAywrLvkg6xbcdiQ=' // saltLength 32
const NODE_ECDSA_DER = 'MEUCIG5aMnGA+uTY5TmelAr/ZiKALhNTlH85kW0vfMWvNFyQAiEA0SM0fa+gWZ5DbJBip9BdkEXu53cx1MeZdLmM7bwfiOs='
const NODE_ECDSA_P1363 = 'a8ppNXpB9TQbsIFLe445+4/120jnSk5TWmj3WQBScfc0W8TiIOcUBzbhDsrXRWzUteSp57AmzrRXqDqfqx3AMQ=='
// crypto.publicEncrypt({ key, oaepHash: 'sha256' }, MESSAGE) and with RSA_PKCS1_PADDING in Node (base64)
const NODE_RSA_OAEP_SHA256 = 'hbNGuw5VUE7ZSOhpkP7n4xO+ReeBhrTG65ztTRt4WE7uN/XZ3C5Mo952bzN9aYX0vBZGm4QpKA4WGjVwltx2tw6yT9Ne5l4iSIuIw3yr7eBDLp7SPlj4Ps52Wz2O5dm1YYl86LXazsccVeebcwC6gB30UlGnAwx2sbg4j4Qzz38='
const NODE_RSA_PKCS1 = 'krQ7SS1rI2ZxoNLfRX+7qtQP8Vajq3NkRwQsb2V/NkV81rYaH8OSQyNtgyhBByqfd1TYpRX4Zf6eZ+ScyQzxzJHzNvX6LHKrpPJYHlm8ucgChy3bLPUBk8J5oqOooP0FCuLGnlxjgJx1v3RlOeIl1dykmxw8jozUbiF5WmUusgk='
// createCipheriv(name, KEY.subarray(0, keyLength), IV).update(MESSAGE) + final() in Node (hex)
const KEY = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
const IV = Buffer.from('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff', 'hex')
const NODE_CIPHERTEXTS = {
  'aes-256-cbc': '728f7465c4905b406b6f9f7eb4d3df24dd0e5c5adff2f9caeb9f483e135c586a',
  'aes-128-ecb': 'ec9ba7c122cb9b4959bc08adcef383050d3461c7feb6ec28482ed95ae6f2bc85',
  'aes-192-ctr': '5fe33d203ddf0cfcd6ba42709f8b8884ba7e4ea38d',
  'aes-256-cfb': 'e661b8ff4abbe5a73f0a92262f5c43637349869643',
  'aes-128-cfb8': '12ae1fffb707e9cad67629a6f2143cac4c23264f24',
  'aes-256-ofb': 'e661b8ff4abbe5a73f0a92262f5c4363c952c9ffaf',
  'chacha20': '8f77fb80eac52239627b3f3e9736f43d31b66fc5d3',
}

function check(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function codeOf(fn) {
  try {
    fn()
  } catch (error) {
    return error.code ?? error.message
  }
  return 'no error'
}

export const waveDCryptoChecks = [
  { id: 'crypto ciphers: AES (cbc, ecb, ctr, cfb, ofb) and ChaCha20, known answers', run: () => {
    for (const [name, expected] of Object.entries(NODE_CIPHERTEXTS)) {
      const info = crypto.getCipherInfo(name)
      check(info && info.keyLength > 0, `getCipherInfo(${name})`)
      const key = KEY.subarray(0, info.keyLength)
      const iv = info.ivLength ? IV : null
      const cipher = crypto.createCipheriv(name, key, iv)
      const encrypted = cipher.update(MESSAGE, 'utf8', 'hex') + cipher.final('hex')
      check(encrypted === expected, `${name}: ${encrypted}`)
      const decipher = crypto.createDecipheriv(name, key, iv)
      // one byte at a time: update() streams
      const parts = [...Buffer.from(expected, 'hex')].map((byte) => decipher.update(Buffer.from([byte])))
      check(Buffer.concat([...parts, decipher.final()]).toString() === MESSAGE, `${name}: decrypt`)
    }
    check(crypto.getCiphers().includes('aes-256-gcm') && crypto.getCipherInfo('aes-256-cbc').nid === 427, 'getCiphers / getCipherInfo')
    check(codeOf(() => crypto.createCipheriv('nope', KEY, IV)) === 'ERR_CRYPTO_UNKNOWN_CIPHER', 'unknown cipher')
    check(codeOf(() => crypto.createCipheriv('aes-256-cbc', KEY.subarray(1), IV)) === 'ERR_CRYPTO_INVALID_KEYLEN', 'key length')
    check(codeOf(() => crypto.createCipheriv('aes-256-cbc', KEY, IV.subarray(1))) === 'ERR_CRYPTO_INVALID_IV', 'iv length')
    check(codeOf(() => crypto.createDecipheriv('aes-256-cbc', KEY, IV).final()) === 'ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH', 'nothing to decrypt')
    return `${Object.keys(NODE_CIPHERTEXTS).length} ciphers match Node`
  } },
  { id: 'crypto ciphers: AES-GCM and ChaCha20-Poly1305 (AAD, auth tag, tampering)', run: () => {
    // NIST GCM test case 4
    const gcm = crypto.createCipheriv('aes-128-gcm', Buffer.from('feffe9928665731c6d6a8f9467308308', 'hex'), Buffer.from('cafebabefacedbaddecaf888', 'hex'))
    gcm.setAAD(Buffer.from('feedfacedeadbeeffeedfacedeadbeefabaddad2', 'hex'))
    const plain = 'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39'
    const encrypted = gcm.update(plain, 'hex', 'hex') + gcm.final('hex')
    check(encrypted === '42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091', `gcm: ${encrypted}`)
    check(gcm.getAuthTag().toString('hex') === '5bc94fbc3221a5db94fae95ae7121a47', `gcm tag: ${gcm.getAuthTag().toString('hex')}`)
    // RFC 8439, section 2.8.2
    const chacha = crypto.createCipheriv('chacha20-poly1305', Buffer.from('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f', 'hex'), Buffer.from('070000004041424344454647', 'hex'), { authTagLength: 16 })
    chacha.setAAD(Buffer.from('50515253c0c1c2c3c4c5c6c7', 'hex'))
    const sunscreen = chacha.update("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.", 'utf8', 'hex') + chacha.final('hex')
    check(sunscreen.startsWith('d31a8d34648e60db7b86afbc53ef7ec2') && chacha.getAuthTag().toString('hex') === '1ae10b594f09e26a7e902ecbd0600691', `chacha20-poly1305: ${chacha.getAuthTag().toString('hex')}`)

    for (const name of ['aes-256-gcm', 'chacha20-poly1305']) {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv(name, KEY, iv)
      cipher.setAAD(Buffer.from('header'))
      const sealed = Buffer.concat([cipher.update('kitchen '), cipher.update('sink'), cipher.final()])
      const tag = cipher.getAuthTag()
      const open = (data, authTag, aad) => {
        const decipher = crypto.createDecipheriv(name, KEY, iv)
        decipher.setAAD(Buffer.from(aad))
        decipher.setAuthTag(authTag)
        return Buffer.concat([decipher.update(data), decipher.final()]).toString()
      }
      check(tag.length === 16 && open(sealed, tag, 'header') === 'kitchen sink', `${name}: round trip`)
      const tampered = Buffer.from(sealed)
      tampered[0] ^= 1
      check(codeOf(() => open(tampered, tag, 'header')) === 'Unsupported state or unable to authenticate data', `${name}: tampered data`)
      check(codeOf(() => open(sealed, tag, 'other')) === 'Unsupported state or unable to authenticate data', `${name}: other AAD`)
    }
    return 'NIST and RFC 8439 vectors, tampering detected'
  } },
  { id: 'crypto ciphers as streams (electron-store style: pbkdf2 key, aes-256-cbc)', run: async () => {
    const salt = 'kitchen-sink-salt'
    const key = crypto.pbkdf2Sync('encryption key', salt, 10000, 32, 'sha512')
    const iv = crypto.randomBytes(16)
    const lines = Array.from({ length: 200 }, (_, index) => `{"line":${index},"unicorn":"🦄"}\n`)
    const encrypted = []
    await pipeline(Readable.from(lines), crypto.createCipheriv('aes-256-cbc', key, iv), new Writable({ write: (chunk, _encoding, callback) => callback(null, encrypted.push(chunk)) }))
    const total = Buffer.concat(encrypted)
    check(total.length % 16 === 0 && total.length > Buffer.byteLength(lines.join('')), `encrypted length ${total.length}`)
    const decrypted = []
    await pipeline(Readable.from([total.subarray(0, 100), total.subarray(100)]), crypto.createDecipheriv('aes-256-cbc', key, iv), new Writable({ write: (chunk, _encoding, callback) => callback(null, decrypted.push(chunk)) }))
    check(Buffer.concat(decrypted).toString() === lines.join(''), 'stream round trip')
    const wrong = crypto.createDecipheriv('aes-256-cbc', crypto.randomBytes(32), iv)
    const failure = await pipeline(Readable.from([total]), wrong, new Writable({ write: (chunk, _encoding, callback) => callback() })).then(() => 'no error', (error) => error.code)
    check(failure === 'ERR_OSSL_BAD_DECRYPT' || failure === 'no error', `wrong key: ${failure}`) // 1 key in 256 unpads by chance
    return `${total.length} bytes through cipher and decipher streams`
  } },
  { id: 'crypto keys: KeyObject, PEM / DER / JWK, encrypted PEM', run: () => {
    const privateKey = crypto.createPrivateKey(RSA_PRIVATE_PEM)
    const publicKey = crypto.createPublicKey(privateKey)
    check(privateKey instanceof crypto.KeyObject && privateKey.type === 'private' && publicKey.type === 'public', 'KeyObject types')
    check(privateKey.asymmetricKeyType === 'rsa' && privateKey.asymmetricKeyDetails.modulusLength === 1024 && privateKey.asymmetricKeyDetails.publicExponent === 65537n, 'asymmetricKeyDetails')
    check(publicKey.export({ type: 'spki', format: 'pem' }) === RSA_PUBLIC_PEM, 'public key derived from the private key')
    check(privateKey.export({ type: 'pkcs8', format: 'pem' }) === RSA_PRIVATE_PEM, 'PKCS#8 PEM round trip')
    const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'der' })
    check(crypto.createPrivateKey({ key: pkcs1, format: 'der', type: 'pkcs1' }).equals(privateKey), 'PKCS#1 DER round trip')
    const jwk = privateKey.export({ format: 'jwk' })
    check(jwk.kty === 'RSA' && jwk.e === 'AQAB' && crypto.createPrivateKey({ key: jwk, format: 'jwk' }).equals(privateKey), 'JWK round trip')
    check(crypto.createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' }).equals(publicKey), 'public JWK')
    check(crypto.createPrivateKey({ key: RSA_ENCRYPTED_PEM, passphrase: 'correct horse' }).equals(privateKey), 'encrypted PKCS#8')
    const reEncrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'another' })
    check(reEncrypted.startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----') && crypto.createPrivateKey({ key: reEncrypted, passphrase: 'another' }).equals(privateKey), 'encrypting a private key')

    const ec = crypto.createPrivateKey(EC_PRIVATE_PEM)
    check(ec.asymmetricKeyType === 'ec' && ec.asymmetricKeyDetails.namedCurve === 'prime256v1', 'EC details')
    check(crypto.createPublicKey(EC_PRIVATE_PEM).export({ type: 'spki', format: 'pem' }) === EC_PUBLIC_PEM, 'EC public key')
    check(ec.export({ type: 'sec1', format: 'pem' }) === EC_PRIVATE_PEM && ec.export({ format: 'jwk' }).crv === 'P-256', 'SEC1 / JWK')
    const secret = crypto.createSecretKey(Buffer.from('secret'))
    check(secret.type === 'secret' && secret.symmetricKeySize === 6 && secret.export({ format: 'jwk' }).k === 'c2VjcmV0', 'secret key')
    check(codeOf(() => crypto.createPublicKey('not a key')) === 'ERR_OSSL_UNSUPPORTED', 'not a key')
    check(codeOf(() => ec.export({ type: 'pkcs1', format: 'pem' })) === 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', 'pkcs1 for an EC key')
    return 'rsa and ec keys: pkcs1, pkcs8, sec1, spki, jwk'
  } },
  { id: 'crypto signatures: RSA (PKCS#1, PSS), ECDSA, Ed25519, as JWT libraries use them', run: () => {
    // PKCS#1 v1.5 is deterministic: the same bytes as Node's
    const rs256 = crypto.createSign('RSA-SHA256').update(MESSAGE).sign(RSA_PRIVATE_PEM, 'base64')
    check(rs256 === NODE_RSA_SHA256, `RS256: ${rs256}`)
    check(crypto.createVerify('RSA-SHA256').update(MESSAGE).verify(RSA_PUBLIC_PEM, NODE_RSA_SHA256, 'base64'), 'RS256 verify')
    check(crypto.sign('sha256', Buffer.from(MESSAGE), RSA_PRIVATE_PEM).toString('base64') === NODE_RSA_SHA256, 'one-shot sign')
    const pss = { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }
    check(crypto.verify('sha256', Buffer.from(MESSAGE), { key: RSA_PUBLIC_PEM, ...pss }, Buffer.from(NODE_RSA_PSS_SHA256, 'base64')), 'PS256 from Node')
    const ps256 = crypto.createSign('RSA-SHA256').update(MESSAGE).sign({ key: RSA_PRIVATE_PEM, ...pss })
    check(crypto.createVerify('RSA-SHA256').update(MESSAGE).verify({ key: RSA_PUBLIC_PEM, ...pss }, ps256), 'PS256 round trip')
    check(!crypto.verify('sha256', Buffer.from(`${MESSAGE}!`), RSA_PUBLIC_PEM, Buffer.from(NODE_RSA_SHA256, 'base64')), 'another message')

    check(crypto.verify('sha256', Buffer.from(MESSAGE), EC_PUBLIC_PEM, Buffer.from(NODE_ECDSA_DER, 'base64')), 'ECDSA DER from Node')
    check(crypto.verify('sha256', Buffer.from(MESSAGE), { key: EC_PUBLIC_PEM, dsaEncoding: 'ieee-p1363' }, Buffer.from(NODE_ECDSA_P1363, 'base64')), 'ES256 from Node')
    const es256 = crypto.createSign('RSA-SHA256').update(MESSAGE).sign({ key: EC_PRIVATE_PEM, dsaEncoding: 'ieee-p1363' })
    check(es256.length === 64 && crypto.createVerify('RSA-SHA256').update(MESSAGE).verify({ key: EC_PUBLIC_PEM, dsaEncoding: 'ieee-p1363' }, es256), 'ES256 round trip')

    // RFC 8032, test 2
    const ed = crypto.createPrivateKey({ key: Buffer.from('302e020100300506032b6570042204204ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb', 'hex'), format: 'der', type: 'pkcs8' })
    const signature = crypto.sign(null, Buffer.from('72', 'hex'), ed)
    check(signature.toString('hex') === '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00', 'Ed25519 RFC 8032')
    check(crypto.verify(null, Buffer.from('72', 'hex'), crypto.createPublicKey(ed), signature), 'Ed25519 verify')
    check(codeOf(() => crypto.createSign('sha256').sign(RSA_PUBLIC_PEM)) !== 'no error' && codeOf(() => crypto.createSign('nope')) === 'ERR_CRYPTO_INVALID_DIGEST', 'errors')
    return 'RS256, PS256, ES256, EdDSA'
  } },
  { id: 'crypto RSA encryption: OAEP, PKCS#1 v1.5, privateEncrypt', run: () => {
    const oaep = crypto.privateDecrypt({ key: RSA_PRIVATE_PEM, oaepHash: 'sha256' }, Buffer.from(NODE_RSA_OAEP_SHA256, 'base64'))
    check(oaep.toString() === MESSAGE, 'OAEP from Node')
    const pkcs1 = crypto.privateDecrypt({ key: RSA_PRIVATE_PEM, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(NODE_RSA_PKCS1, 'base64'))
    check(pkcs1.toString() === MESSAGE, 'PKCS#1 v1.5 from Node')
    for (const options of [{}, { oaepHash: 'sha256', oaepLabel: Buffer.from('label') }, { padding: crypto.constants.RSA_PKCS1_PADDING }]) {
      const encrypted = crypto.publicEncrypt({ key: RSA_PUBLIC_PEM, ...options }, Buffer.from(MESSAGE))
      check(encrypted.length === 128 && crypto.privateDecrypt({ key: RSA_PRIVATE_PEM, ...options }, encrypted).toString() === MESSAGE, `round trip ${JSON.stringify(Object.keys(options))}`)
    }
    const signed = crypto.privateEncrypt(RSA_PRIVATE_PEM, Buffer.from(MESSAGE))
    check(crypto.publicDecrypt(RSA_PUBLIC_PEM, signed).toString() === MESSAGE, 'privateEncrypt / publicDecrypt')
    check(codeOf(() => crypto.privateDecrypt(RSA_PRIVATE_PEM, Buffer.alloc(128, 1))) === 'ERR_OSSL_RSA_OAEP_DECODING_ERROR', 'OAEP garbage')
    check(codeOf(() => crypto.publicEncrypt(RSA_PUBLIC_PEM, Buffer.alloc(100))) === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE', 'too long')
    return 'OAEP (sha1, sha256 + label), PKCS#1 v1.5'
  } },
  { id: 'crypto key generation: rsa, rsa-pss, ec, ed25519, x25519, aes, primes', run: async () => {
    const started = Date.now()
    const data = Buffer.from(MESSAGE)
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
    check(crypto.verify('sha256', data, ec.publicKey, crypto.sign('sha256', data, ec.privateKey)), 'ec')
    const ed = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
    check(ed.publicKey.startsWith('-----BEGIN PUBLIC KEY-----') && crypto.verify(null, data, ed.publicKey, crypto.sign(null, data, ed.privateKey)), 'ed25519')
    const x = crypto.generateKeyPairSync('x25519')
    check(x.publicKey.asymmetricKeyType === 'x25519' && x.privateKey.export({ format: 'jwk' }).crv === 'X25519', 'x25519')
    // synchronous RSA: 1024 bits keeps this quick in every engine
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 })
    check(rsa.publicKey.asymmetricKeyDetails.modulusLength === 1024, 'rsa modulus')
    check(crypto.privateDecrypt(rsa.privateKey, crypto.publicEncrypt(rsa.publicKey, data)).equals(data), 'rsa encrypt')
    const pss = crypto.generateKeyPairSync('rsa-pss', { modulusLength: 1024, hashAlgorithm: 'sha256' })
    check(pss.publicKey.asymmetricKeyDetails.saltLength === 32 && crypto.verify('sha256', data, pss.publicKey, crypto.sign('sha256', data, pss.privateKey)), 'rsa-pss')
    const asyncRsa = await new Promise((resolve, reject) => {
      crypto.generateKeyPair('rsa', { modulusLength: 2048 }, (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey })))
    })
    check(asyncRsa.privateKey.asymmetricKeyDetails.modulusLength === 2048 && crypto.verify('sha256', data, asyncRsa.publicKey, crypto.sign('sha256', data, asyncRsa.privateKey)), 'generateKeyPair rsa 2048')
    const aes = crypto.generateKeySync('aes', { length: 256 })
    check(aes.type === 'secret' && aes.symmetricKeySize === 32 && crypto.generateKeySync('hmac', { length: 512 }).symmetricKeySize === 64, 'generateKeySync')
    const prime = crypto.generatePrimeSync(128, { bigint: true })
    check(crypto.checkPrimeSync(prime) && !crypto.checkPrimeSync(prime * 3n) && crypto.checkPrimeSync(2n ** 127n - 1n), 'primes')
    check(codeOf(() => crypto.generateKeyPairSync('ec', { namedCurve: 'nope' })) === 'ERR_CRYPTO_INVALID_CURVE', 'unknown curve')
    return `rsa 1024 + 2048, rsa-pss, P-256, ed25519, x25519, aes, a 128-bit prime in ${Date.now() - started} ms`
  } },
  { id: 'crypto key agreement: ECDH, X25519, Diffie-Hellman groups', run: () => {
    const alice = crypto.createECDH('prime256v1')
    const bob = crypto.createECDH('prime256v1')
    const alicePublic = alice.generateKeys()
    const bobPublic = bob.generateKeys('hex', 'compressed')
    check(alicePublic.length === 65 && bobPublic.length === 66, 'point formats')
    check(alice.computeSecret(bobPublic, 'hex', 'hex') === bob.computeSecret(alicePublic).toString('hex'), 'ECDH')
    check(crypto.ECDH.convertKey(bobPublic, 'prime256v1', 'hex', 'hex', 'uncompressed') === bob.getPublicKey('hex'), 'convertKey')

    // RFC 7748, section 6.1
    const base64url = (hex) => Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    const privateKey = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: base64url('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a'), x: base64url('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a') }, format: 'jwk' })
    const publicKey = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: base64url('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f') }, format: 'jwk' })
    const shared = crypto.diffieHellman({ privateKey, publicKey }).toString('hex')
    check(shared === '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742', `X25519: ${shared}`)
    const one = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
    const two = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
    check(crypto.diffieHellman({ privateKey: one.privateKey, publicKey: two.publicKey }).equals(crypto.diffieHellman({ privateKey: two.privateKey, publicKey: one.publicKey })), 'diffieHellman P-384')

    const group = crypto.getDiffieHellman('modp14')
    const peer = crypto.createDiffieHellman(group.getPrime(), group.getGenerator())
    check(group.getPrime().length === 256 && group.getGenerator('hex') === '02' && group.verifyError === 0, 'modp14')
    check(group.getPrime('hex').startsWith('ffffffffffffffffc90fdaa22168c234') && group.getPrime('hex').endsWith('15728e5a8aacaa68ffffffffffffffff'), 'modp14 prime')
    const groupPublic = group.generateKeys()
    const peerPublic = peer.generateKeys()
    check(group.computeSecret(peerPublic).equals(peer.computeSecret(groupPublic)), 'Diffie-Hellman')
    check(codeOf(() => crypto.createECDH('nope')) === 'ERR_CRYPTO_INVALID_CURVE' && codeOf(() => crypto.getDiffieHellman('nope')) === 'ERR_CRYPTO_UNKNOWN_DH_GROUP', 'errors')
    return 'ECDH P-256, X25519 (RFC 7748), P-384, modp14'
  } },
]
