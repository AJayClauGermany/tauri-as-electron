// Node's `crypto`, wave D: ciphers, keys, signatures, RSA encryption, key
// generation and key agreement. Everything is checked against real Node
// (`node:crypto`) in both directions, plus known answers (RFC vectors and
// values produced by Node, in FIXTURES).
import { describe, expect, it, vi } from 'vitest'
import nodeCrypto from 'node:crypto'
import crypto, * as named from '../src/node/crypto.js'
import { Buffer } from '../src/node/buffer.js'
import { Readable, Writable } from '../src/node/stream.js'
import streamPromises from '../src/node/stream-promises.js'

// RSA and Diffie-Hellman run on BigInt here, and key and prime generation is
// a random search: a test that takes 2 s on a developer machine took 6 s on a
// CI runner. Vitest's 5 s default is too tight for this file.
vi.setConfig({ testTimeout: 60_000 })

const NodeBuffer = globalThis.Buffer
const hex = (bytes) => NodeBuffer.from(bytes).toString('hex')
const fromHex = (string) => NodeBuffer.from(string, 'hex')
const code = (value) => expect.objectContaining({ code: value })
const json = (value) => JSON.stringify(value, (key, item) => (typeof item === 'bigint' ? `${item}n` : item))

/** What `fn` throws, reduced to what must match Node: the class, the code and the message. */
function thrown(fn) {
  try {
    fn()
  } catch (error) {
    return { name: error.constructor.name, code: error.code, message: error.message }
  }
  return undefined
}

/** Expect the shim to fail exactly like Node. */
function expectSameError(fn, label) {
  const expected = thrown(() => fn(nodeCrypto, NodeBuffer))
  expect(expected, `${label}: Node does not throw`).toBeDefined()
  expect(thrown(() => fn(crypto, Buffer)), label).toEqual(expected)
}

// Produced by Node 22 (see the test names for what each one is). The keys are throwaway test keys, made for this file.
const FIXTURES = {
  message: 'tauri-electron wave D',
  rsaPrivatePem: `-----BEGIN PRIVATE KEY-----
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
`,
  rsaPublicPem: `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDsSrrNbfqzpJFIx3DHMR+0sIiL
rKx+3zEqvan+pO7hqlNPjIyZ8RSLBrEtnZ2EZqafucF+caLRUD9i8vCb04oRL29G
DEp/Hk0gUptVZ6hw8Hc9h1GrYohDY1OglB2spoGTGztDcc2TneTJt3OC6xxRx1Hb
dpAVjx5oZGKT2H6m6QIDAQAB
-----END PUBLIC KEY-----
`,
  rsaPkcs1Sha256: 'gkRCrNnm91leWFp5PPgDeha6os+1WBDb774AzGPUw+vSXsGOqDCuevXqiElpR/pRp5+9tr04boma4Mq0XUvpsZV02yDROsDt+mk0nSVK+xMEKj2LElk+1JxXMKV6HGwze2mIrk3CMjizbcJD4loPUiZ92ZOoNQ/2lxpd8RirCX8=',
  rsaPssSha256: 'zVSbjTbFTplS4rJL+unQKCFsFt5jmeUi2mblUVO66rHqYzwPCvLdj2HjKFW+jT5vqSzeLNv47cVCx56ZDD9XB/nZ0NBi5jK/Jcdfj0yAQlDNF0PUVQodMPDlAYlx804L2fX7rr0nkQ234fEfvX2th1inQfrAAywrLvkg6xbcdiQ=',
  rsaOaepSha256: 'hbNGuw5VUE7ZSOhpkP7n4xO+ReeBhrTG65ztTRt4WE7uN/XZ3C5Mo952bzN9aYX0vBZGm4QpKA4WGjVwltx2tw6yT9Ne5l4iSIuIw3yr7eBDLp7SPlj4Ps52Wz2O5dm1YYl86LXazsccVeebcwC6gB30UlGnAwx2sbg4j4Qzz38=',
  rsaPkcs1Encrypted: 'krQ7SS1rI2ZxoNLfRX+7qtQP8Vajq3NkRwQsb2V/NkV81rYaH8OSQyNtgyhBByqfd1TYpRX4Zf6eZ+ScyQzxzJHzNvX6LHKrpPJYHlm8ucgChy3bLPUBk8J5oqOooP0FCuLGnlxjgJx1v3RlOeIl1dykmxw8jozUbiF5WmUusgk=',
  rsaEncryptedPkcs8Pem: `-----BEGIN ENCRYPTED PRIVATE KEY-----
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
`,
  rsaEncryptedPkcs1Pem: `-----BEGIN RSA PRIVATE KEY-----
Proc-Type: 4,ENCRYPTED
DEK-Info: AES-128-CBC,F3FC5D5AFDD891A649D1DA1A6218D1FF

P0iu8St5Eh3uCYaHsLw6qPlUXSLxFl92tjIEDjQvsKml/Kxk6RbHPeovOpbLRe1L
NDF9f+s2FRtYrrBw+rn4qY6d8Y+JGetcXe/4DgeXF/TjaHxgwMsomaMkr4C5W7jh
n3mL11/EdX0oWFkrY6KOTEUtGKG37UbP9ZZrXHcm9K1oLDwoHvObGBEkNngAjf8R
PX6lzhOpDSDuwtx952o/WIbF7js6esKO9J6ojzbYumUzPa9P6cMWG3QbtiCoSEAg
riQeRRv8gwpSMnDLXkWWN95mzE8LZgmO4u8qkCdKuRKRScXQqbwJMyt+O9erykIb
WHt0xSIbX7QXrLXTtyQda9X2KNg5SA5yu3pyRHI0cTtkd6HjMbhj4VSLRzZhIzwK
9+bgUwa0/m/fYUMD6iQQMd3kITBtnhTy3Ane+nxu0c8l4Nuf1sM2hHvudqV9WI0S
G2L5nTiny+KxXn6fyOWNEjpsxu7v/+JCmUAS9FmVs36BA+RfvUHguiAZ9BAXc+Qr
1pCAOUvaUJaYpWuVUgXsG7ySaI0MXrUtryi/udcWclYD/o/H2xnRv4h1NxoPkbSY
RRqVI6UP61GBunSPluCEdYXNZgTcApr45y26RMgORDa0ACFkD0Uv4PF6//aFMbZK
0wef5uTsRvCIfPKGPHtzP/5Liz9s754ApiU3wT4jkvdc8iuvZymbbKI5o2vs0Mdo
VaZIoaBtp+hLAf7Js2SPhvUal0Fo8TTPZ5EQg+vHhKnq6XT4yBZFYZMM0S21FQ7D
XwejHr+jY+bIX3n8q/9u5SwCIj2DT/2c16I9yQx+GH9z4BCKayrhteoVgJ95x9zj
-----END RSA PRIVATE KEY-----
`,
  ecPrivatePem: `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIIdZdBJoyHglFpEQgy4ic9chOy8FJ0kPR+PgCa7N4KeRoAoGCCqGSM49
AwEHoUQDQgAEXzCd93oi4IwdtaUA6jVglW0GTOfHkoDkwKXwHYi5GCwT0S+MvV4W
kKLgM5bhKXSkmeoqxfkuez+6nIhr389xsQ==
-----END EC PRIVATE KEY-----
`,
  ecPublicPem: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEXzCd93oi4IwdtaUA6jVglW0GTOfH
koDkwKXwHYi5GCwT0S+MvV4WkKLgM5bhKXSkmeoqxfkuez+6nIhr389xsQ==
-----END PUBLIC KEY-----
`,
  ecdsaDer: 'MEUCIG5aMnGA+uTY5TmelAr/ZiKALhNTlH85kW0vfMWvNFyQAiEA0SM0fa+gWZ5DbJBip9BdkEXu53cx1MeZdLmM7bwfiOs=',
  ecdsaP1363: 'a8ppNXpB9TQbsIFLe445+4/120jnSk5TWmj3WQBScfc0W8TiIOcUBzbhDsrXRWzUteSp57AmzrRXqDqfqx3AMQ==',
  aes: {
    'aes-256-cbc': '728f7465c4905b406b6f9f7eb4d3df24dd0e5c5adff2f9caeb9f483e135c586a',
    'aes-128-ecb': 'ec9ba7c122cb9b4959bc08adcef383050d3461c7feb6ec28482ed95ae6f2bc85',
    'aes-192-ctr': '5fe33d203ddf0cfcd6ba42709f8b8884ba7e4ea38d',
    'aes-256-cfb': 'e661b8ff4abbe5a73f0a92262f5c43637349869643',
    'aes-128-cfb8': '12ae1fffb707e9cad67629a6f2143cac4c23264f24',
    'aes-256-ofb': 'e661b8ff4abbe5a73f0a92262f5c4363c952c9ffaf',
    chacha20: '8f77fb80eac52239627b3f3e9736f43d31b66fc5d3',
  },
}

const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBkzCCATmgAwIBAgIUVwO4ABG5qf9ISoyIFY7MKwbaZDswCgYIKoZIzj0EAwIw
HjEcMBoGA1UEAwwTdGF1cmktZWxlY3Ryb24gdGVzdDAgFw0yNjExMzAxOTEzMTVa
GA8yMTI2MTEwNjE5MTMxNVowHjEcMBoGA1UEAwwTdGF1cmktZWxlY3Ryb24gdGVz
dDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABIpI4/rYGTYY65+spT1JtZ/w9CrS
seKKr/PvTeWSu86HAqZtt4n80NZrQ/DgEctHmnKoLOT/Yq4khEYPx8STLDSjUzBR
MB0GA1UdDgQWBBQgyFsnFjTe906TCwEJoDnUM1T0ujAfBgNVHSMEGDAWgBQgyFsn
FjTe906TCwEJoDnUM1T0ujAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gA
MEUCIQDfJ8xU8kzKWUtK8GrRlpQZurISAX/IbCYpOSpwVJ8rIwIgO4m87SgekpAH
B5nw6XEYU+UHKN/KYqI0QKcyS2hNq7Y=
-----END CERTIFICATE-----
`

const message = NodeBuffer.from(FIXTURES.message)

// Node key pairs, generated once: importing them is what the shim is tested on.
const NODE_KEYS = {
  rsa: nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 1024 }),
  'rsa-2048': nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
  'rsa-1025': nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 1025 }),
  'rsa-pss': nodeCrypto.generateKeyPairSync('rsa-pss', { modulusLength: 1024, hashAlgorithm: 'sha256', mgf1HashAlgorithm: 'sha384', saltLength: 31 }),
  'rsa-pss-plain': nodeCrypto.generateKeyPairSync('rsa-pss', { modulusLength: 1024 }),
  'P-256': nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }),
  'P-384': nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }),
  'P-521': nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-521' }),
  secp256k1: nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' }),
  ed25519: nodeCrypto.generateKeyPairSync('ed25519'),
  ed448: nodeCrypto.generateKeyPairSync('ed448'),
  x25519: nodeCrypto.generateKeyPairSync('x25519'),
  x448: nodeCrypto.generateKeyPairSync('x448'),
}
const spki = (key) => key.export({ type: 'spki', format: 'pem' })
const pkcs8 = (key) => key.export({ type: 'pkcs8', format: 'pem' })
/** The shim's KeyObjects for a Node key pair. */
const imported = (name) => ({ publicKey: crypto.createPublicKey(spki(NODE_KEYS[name].publicKey)), privateKey: crypto.createPrivateKey(pkcs8(NODE_KEYS[name].privateKey)) })
/** Node's KeyObjects for a pair of the shim's. */
const toNode = ({ publicKey, privateKey }) => ({ publicKey: nodeCrypto.createPublicKey(spki(publicKey)), privateKey: nodeCrypto.createPrivateKey(pkcs8(privateKey)) })

describe('crypto: the module', () => {
  it('exports the same names by name and on the default export, and nothing is a stub any more', () => {
    for (const name of Object.keys(crypto)) expect(named[name], name).toBe(crypto[name])
    for (const name of ['createCipheriv', 'createDecipheriv', 'createSign', 'createVerify', 'sign', 'verify', 'generateKeyPair', 'generateKeyPairSync',
      'generateKey', 'generateKeySync', 'createSecretKey', 'createPublicKey', 'createPrivateKey', 'publicEncrypt', 'privateDecrypt', 'privateEncrypt',
      'publicDecrypt', 'createECDH', 'createDiffieHellman', 'getDiffieHellman', 'diffieHellman', 'getCipherInfo', 'checkPrime', 'checkPrimeSync',
      'generatePrime', 'generatePrimeSync', 'KeyObject', 'Cipheriv', 'Decipheriv', 'Sign', 'Verify', 'ECDH', 'DiffieHellman', 'DiffieHellmanGroup']) {
      expect(typeof crypto[name], name).toBe('function')
      expect(typeof nodeCrypto[name], `${name} in Node`).toBe('function')
    }
    // Everything Node exports exists here (Cipher / Decipher are the classes of the removed createCipher).
    const missing = Object.keys(nodeCrypto).filter((name) => !(name in crypto))
    expect(missing.sort()).toEqual(['Cipher', 'Decipher'])
  })

  it('has Node\'s constants', () => {
    // OpenSSL's version is that of the Node running the tests: the same release (3.5), any patch.
    const { OPENSSL_VERSION_NUMBER: ours, ...constants } = crypto.constants
    const { OPENSSL_VERSION_NUMBER: nodes, ...nodeConstants } = nodeCrypto.constants
    expect(constants).toEqual(nodeConstants)
    expect(ours >>> 28).toBe(nodes >>> 28)
    expect(crypto.constants.RSA_PKCS1_PSS_PADDING).toBe(6)
    expect(crypto.constants.POINT_CONVERSION_COMPRESSED).toBe(2)
  })

  it('says what is still missing with a NotImplementedError', () => {
    const unimplemented = expect.objectContaining({ name: 'NotImplementedError', reason: 'unimplemented' })
    expect(() => new crypto.X509Certificate(CERTIFICATE)).toThrow(unimplemented)
    expect(() => crypto.Certificate.exportChallenge(Buffer.alloc(1))).toThrow(unimplemented)
    expect(() => crypto.setEngine('x')).toThrow(unimplemented)
    expect(() => crypto.setFips(true)).toThrow(unimplemented)
    expect(crypto.getFips()).toBe(0)
    expect(crypto.secureHeapUsed()).toEqual(nodeCrypto.secureHeapUsed())
    expect(() => crypto.generateKeyPairSync('dsa', { modulusLength: 1024 })).toThrow(unimplemented)
    expect(() => crypto.KeyObject.from(globalThis.crypto.subtle)).toThrow(code('ERR_INVALID_ARG_TYPE'))
  })
})

describe('crypto: createCipheriv / createDecipheriv', () => {
  const AEAD = (name) => name.toLowerCase().includes('gcm') || name === 'chacha20-poly1305'

  it('lists its ciphers with Node\'s names and getCipherInfo()', () => {
    const ciphers = crypto.getCiphers()
    expect(ciphers).toEqual([...ciphers].sort())
    const nodeCiphers = nodeCrypto.getCiphers()
    for (const name of ciphers) {
      expect(nodeCiphers, name).toContain(name)
      expect(crypto.getCipherInfo(name), name).toEqual(nodeCrypto.getCipherInfo(name))
      expect(crypto.getCipherInfo(name.toUpperCase()), name).toEqual(nodeCrypto.getCipherInfo(name.toUpperCase()))
      expect(crypto.getCipherInfo(nodeCrypto.getCipherInfo(name).nid)).toEqual(nodeCrypto.getCipherInfo(name))
    }
    for (const mode of ['cbc', 'ecb', 'ctr', 'cfb', 'cfb8', 'ofb', 'gcm']) for (const bits of [128, 192, 256]) expect(ciphers).toContain(`aes-${bits}-${mode}`)
    expect(ciphers).toEqual(expect.arrayContaining(['chacha20-poly1305', 'chacha20', 'aes128', 'aes256', 'id-aes256-GCM']))
    for (const [name, options] of [['nope'], ['aes-256-cbc', { keyLength: 16 }], ['aes-256-cbc', { keyLength: 32, ivLength: 16 }], ['aes-256-cbc', { ivLength: 12 }],
      ['aes-256-gcm', { ivLength: 16 }], ['aes-128-gcm', { ivLength: 1 }], ['aes-256-ecb', { ivLength: 16 }], ['chacha20-poly1305', { ivLength: 8 }]]) {
      expect(crypto.getCipherInfo(name, options), `${name} ${json(options)}`).toEqual(nodeCrypto.getCipherInfo(name, options))
    }
    expectSameError((c) => c.getCipherInfo({}), 'getCipherInfo({})')
  })

  it('encrypts for Node and decrypts from Node, chunk by chunk, with every cipher', () => {
    for (const name of crypto.getCiphers()) {
      const info = crypto.getCipherInfo(name)
      for (const size of [0, 1, 15, 16, 17, 31, 32, 33, 64, 65, 100, 1000]) {
        const key = nodeCrypto.randomBytes(info.keyLength)
        const iv = info.ivLength ? nodeCrypto.randomBytes(info.ivLength) : null
        const data = nodeCrypto.randomBytes(size)
        const aad = NodeBuffer.from('additional data')
        for (const [encrypt, decrypt] of [[crypto, nodeCrypto], [nodeCrypto, crypto]]) {
          const cipher = encrypt.createCipheriv(name, key, iv)
          const reference = nodeCrypto.createCipheriv(name, key, iv)
          if (AEAD(name)) for (const each of [cipher, reference]) each.setAAD(aad)
          const parts = []
          const sizes = []
          const referenceSizes = []
          for (let offset = 0; offset < size;) {
            const step = 1 + Math.floor(Math.random() * 40)
            parts.push(cipher.update(data.subarray(offset, offset + step)))
            sizes.push(parts.at(-1).length)
            referenceSizes.push(reference.update(data.subarray(offset, offset + step)).length)
            offset += step
          }
          parts.push(cipher.final())
          // update() returns exactly as many bytes as Node's at each call
          expect([...sizes, parts.at(-1).length], `${name} sizes`).toEqual([...referenceSizes, reference.final().length])
          const encrypted = NodeBuffer.concat(parts)
          if (!AEAD(name)) {
            const oneShot = nodeCrypto.createCipheriv(name, key, iv)
            expect(hex(encrypted), `${name} ${size}`).toBe(hex(NodeBuffer.concat([oneShot.update(data), oneShot.final()])))
          }
          const decipher = decrypt.createDecipheriv(name, key, iv)
          if (AEAD(name)) {
            expect(hex(cipher.getAuthTag()), `${name} tag`).toBe(hex(reference.getAuthTag()))
            decipher.setAAD(aad)
            decipher.setAuthTag(cipher.getAuthTag())
          }
          const half = Math.floor(encrypted.length / 2)
          const decrypted = NodeBuffer.concat([decipher.update(encrypted.subarray(0, half)), decipher.update(encrypted.subarray(half)), decipher.final()])
          expect(hex(decrypted), `${name} ${size} ${encrypt === crypto ? 'shim → Node' : 'Node → shim'}`).toBe(hex(data))
        }
      }
    }
  })

  it('returns the bytes Node returns at each update() of a decryption', () => {
    for (const name of ['aes-256-cbc', 'aes-128-ecb', 'aes-128-ctr', 'aes-256-gcm', 'chacha20-poly1305']) {
      const info = crypto.getCipherInfo(name)
      const key = NodeBuffer.alloc(info.keyLength, 7)
      const iv = info.ivLength ? NodeBuffer.alloc(info.ivLength, 9) : null
      const cipher = nodeCrypto.createCipheriv(name, key, iv)
      const encrypted = NodeBuffer.concat([cipher.update(NodeBuffer.alloc(100, 1)), cipher.final()])
      for (const step of [1, 7, 16, 17, 32, 48]) {
        const mine = crypto.createDecipheriv(name, key, iv)
        const theirs = nodeCrypto.createDecipheriv(name, key, iv)
        if (AEAD(name)) for (const each of [mine, theirs]) each.setAuthTag(cipher.getAuthTag())
        for (let offset = 0; offset < encrypted.length; offset += step) {
          expect(hex(mine.update(encrypted.subarray(offset, offset + step))), `${name} step ${step} at ${offset}`).toBe(hex(theirs.update(encrypted.subarray(offset, offset + step))))
        }
        expect(hex(mine.final())).toBe(hex(theirs.final()))
      }
    }
  })

  it('matches known answers: NIST GCM test case 4, RFC 8439, and Node for the other modes', () => {
    const gcm = crypto.createCipheriv('aes-128-gcm', fromHex('feffe9928665731c6d6a8f9467308308'), fromHex('cafebabefacedbaddecaf888'))
    gcm.setAAD(fromHex('feedfacedeadbeeffeedfacedeadbeefabaddad2'))
    const plain = 'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39'
    expect(gcm.update(plain, 'hex', 'hex') + gcm.final('hex')).toBe('42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091')
    expect(gcm.getAuthTag().toString('hex')).toBe('5bc94fbc3221a5db94fae95ae7121a47')

    const chacha = crypto.createCipheriv('chacha20-poly1305', fromHex('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f'), fromHex('070000004041424344454647'))
    chacha.setAAD(fromHex('50515253c0c1c2c3c4c5c6c7'))
    const sunscreen = "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it."
    const encrypted = chacha.update(sunscreen, 'utf8', 'hex') + chacha.final('hex')
    expect(encrypted.slice(0, 32)).toBe('d31a8d34648e60db7b86afbc53ef7ec2')
    expect(encrypted.slice(-32)).toBe('def08e4b7a9de576d26586cec64b6116')
    expect(chacha.getAuthTag().toString('hex')).toBe('1ae10b594f09e26a7e902ecbd0600691')

    const key = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
    const iv = fromHex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff')
    for (const [name, expected] of Object.entries(FIXTURES.aes)) {
      const info = crypto.getCipherInfo(name)
      const cipher = crypto.createCipheriv(name, key.subarray(0, info.keyLength), info.ivLength ? iv : null)
      expect(cipher.update(message, undefined, 'hex') + cipher.final('hex'), name).toBe(expected)
      const decipher = crypto.createDecipheriv(name, key.subarray(0, info.keyLength), info.ivLength ? iv : null)
      expect(decipher.update(expected, 'hex', 'utf8') + decipher.final('utf8'), name).toBe(FIXTURES.message)
    }
  })

  it('takes strings, encodings, TypedArrays and secret KeyObjects like Node', () => {
    const make = (c) => c.createCipheriv('aes-128-cbc', '0123456789abcdef', 'fedcba9876543210')
    for (const encoding of ['hex', 'base64', 'base64url', 'latin1', 'binary', 'HEX', 'utf16le', 'ucs2']) {
      const mine = make(crypto)
      const theirs = make(nodeCrypto)
      const pieces = ['héllo ', 'wörld, ', 'this is more than one block of text']
      expect(pieces.map((piece) => mine.update(piece, 'utf8', encoding)).concat(mine.final(encoding)), encoding)
        .toEqual(pieces.map((piece) => theirs.update(piece, 'utf8', encoding)).concat(theirs.final(encoding)))
    }
    // utf8 output of a decryption, with a multi-byte character cut by the chunks
    const cipher = nodeCrypto.createCipheriv('aes-128-ctr', '0123456789abcdef', 'fedcba9876543210')
    const encrypted = NodeBuffer.concat([cipher.update('€uro ünïcode ✓'), cipher.final()])
    const decipher = crypto.createDecipheriv('aes-128-ctr', Uint8Array.from(NodeBuffer.from('0123456789abcdef')), new DataView(Uint8Array.from(NodeBuffer.from('fedcba9876543210')).buffer))
    let text = ''
    for (const byte of encrypted) text += decipher.update(new Uint8Array([byte]), undefined, 'utf8')
    expect(text + decipher.final('utf8')).toBe('€uro ünïcode ✓')
    expect(() => {
      const mixed = make(crypto)
      mixed.update('a', 'utf8', 'hex')
      mixed.update('a', 'utf8', 'base64')
    }).toThrow('Cannot change encoding')
    expect(() => make(crypto).update('a', 'utf8', 'nope')).toThrow(code('ERR_UNKNOWN_ENCODING'))
    expect(Buffer.isBuffer(make(crypto).update('x'))).toBe(true)
    expect(Buffer.isBuffer(make(crypto).final())).toBe(true)

    const secret = crypto.createSecretKey(Buffer.alloc(32, 1))
    const viaKeyObject = crypto.createCipheriv('aes-256-ecb', secret, null)
    const viaBuffer = nodeCrypto.createCipheriv('aes-256-ecb', NodeBuffer.alloc(32, 1), '')
    expect(hex(Buffer.concat([viaKeyObject.update('data'), viaKeyObject.final()]))).toBe(hex(NodeBuffer.concat([viaBuffer.update('data'), viaBuffer.final()])))
    expect(() => crypto.createCipheriv('aes-256-ecb', imported('rsa').publicKey, null)).toThrow(code('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE'))
  })

  it('pads, or not: setAutoPadding()', () => {
    const key = NodeBuffer.alloc(16, 3)
    const iv = NodeBuffer.alloc(16, 4)
    for (const name of ['aes-128-cbc', 'aes-128-ecb']) {
      const vector = name.endsWith('ecb') ? null : iv
      const mine = crypto.createCipheriv(name, key, vector)
      const theirs = nodeCrypto.createCipheriv(name, key, vector)
      expect(mine.setAutoPadding(false)).toBe(mine)
      theirs.setAutoPadding(false)
      const block = NodeBuffer.alloc(32, 5)
      expect(hex(Buffer.concat([mine.update(block), mine.final()]))).toBe(hex(NodeBuffer.concat([theirs.update(block), theirs.final()])))
      const raw = crypto.createDecipheriv(name, key, vector).setAutoPadding(false)
      const padded = nodeCrypto.createCipheriv(name, key, vector)
      const encrypted = NodeBuffer.concat([padded.update('abc'), padded.final()])
      expect(hex(Buffer.concat([raw.update(encrypted), raw.final()]))).toBe(hex(NodeBuffer.concat([NodeBuffer.from('abc'), NodeBuffer.alloc(13, 13)])))
    }
    const unpadded = (c) => {
      const cipher = c.createCipheriv('aes-128-cbc', key, iv)
      cipher.setAutoPadding(false)
      cipher.update('abc')
      cipher.final()
    }
    expectSameError(unpadded, 'data that is not whole blocks')
    expect(thrown(() => unpadded(crypto))).toMatchObject({ code: 'ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH', message: 'error:1C80006B:Provider routines::wrong final block length' })
  })

  it('authenticates: AAD, tag lengths, any GCM IV length, tampering', () => {
    const key = nodeCrypto.randomBytes(32)
    for (const name of ['aes-256-gcm', 'chacha20-poly1305']) {
      for (const authTagLength of name === 'aes-256-gcm' ? [undefined, 4, 8, 12, 13, 16] : [undefined, 8, 16]) {
        for (const ivLength of name === 'aes-256-gcm' ? [12, 1, 8, 16, 60] : [12]) {
          const iv = nodeCrypto.randomBytes(ivLength)
          const options = authTagLength ? { authTagLength } : undefined
          const seal = (c) => {
            const cipher = c.createCipheriv(name, key, iv, options)
            cipher.setAAD(NodeBuffer.from('header'), { plaintextLength: 7 })
            return { encrypted: NodeBuffer.concat([cipher.update('pay'), cipher.update('load'), cipher.final()]), tag: cipher.getAuthTag() }
          }
          const open = (c, { encrypted, tag }, aad = 'header') => {
            const decipher = c.createDecipheriv(name, key, iv, options)
            decipher.setAAD(NodeBuffer.from(aad))
            decipher.setAuthTag(tag)
            return NodeBuffer.concat([decipher.update(encrypted), decipher.final()]).toString()
          }
          const mine = seal(crypto)
          const theirs = seal(nodeCrypto)
          const label = `${name} tag ${authTagLength} iv ${ivLength}`
          expect(hex(mine.encrypted), label).toBe(hex(theirs.encrypted))
          expect(hex(mine.tag), label).toBe(hex(theirs.tag))
          expect(mine.tag).toHaveLength(authTagLength ?? 16)
          expect(open(nodeCrypto, mine), label).toBe('payload')
          expect(open(crypto, theirs), label).toBe('payload')
          expect(() => open(crypto, theirs, 'other header'), label).toThrow('Unsupported state or unable to authenticate data')
          const tampered = { encrypted: NodeBuffer.from(theirs.encrypted), tag: theirs.tag }
          tampered.encrypted[0] ^= 1
          expect(() => open(crypto, tampered), label).toThrow('Unsupported state or unable to authenticate data')
          const wrongTag = { encrypted: theirs.encrypted, tag: NodeBuffer.from(theirs.tag) }
          wrongTag.tag[0] ^= 1
          expect(() => open(crypto, wrongTag), label).toThrow('Unsupported state or unable to authenticate data')
        }
      }
    }
    // the tag as a string, and no tag at all
    const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, NodeBuffer.alloc(12))
    const encrypted = cipher.update('x')
    cipher.final()
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, NodeBuffer.alloc(12))
    expect(decipher.setAuthTag(cipher.getAuthTag().toString('base64'), 'base64')).toBe(decipher)
    expect(decipher.update(encrypted, undefined, 'utf8') + decipher.final('utf8')).toBe('x')
    for (const name of ['aes-256-gcm', 'chacha20-poly1305']) {
      expectSameError((c) => c.createDecipheriv(name, key, NodeBuffer.alloc(12)).final(), `${name} without a tag`)
    }
  })

  it('is a stream: pipe data through a cipher and back', async () => {
    const key = crypto.scryptSync('password', 'salt', 32)
    const iv = Buffer.alloc(16, 1)
    const chunks = Array.from({ length: 50 }, (_, index) => `line ${index} of the document\n`)
    const collected = []
    await streamPromises.pipeline(
      Readable.from(chunks),
      crypto.createCipheriv('aes-256-cbc', key, iv),
      crypto.createDecipheriv('aes-256-cbc', key, iv),
      new Writable({ write: (chunk, _encoding, callback) => callback(null, collected.push(chunk)) }),
    )
    expect(Buffer.concat(collected).toString()).toBe(chunks.join(''))

    // the shim's stream output is what Node's cipher produces, and Node's stream output decrypts here
    const encrypted = await new Promise((resolve, reject) => {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv.subarray(0, 12))
      const parts = []
      cipher.on('data', (part) => parts.push(part)).on('error', reject).on('end', () => resolve({ data: Buffer.concat(parts), tag: cipher.getAuthTag() }))
      Readable.from(chunks).pipe(cipher)
    })
    const reference = nodeCrypto.createCipheriv('aes-256-gcm', key, iv.subarray(0, 12))
    expect(hex(encrypted.data)).toBe(hex(NodeBuffer.concat([reference.update(chunks.join('')), reference.final()])))
    expect(hex(encrypted.tag)).toBe(hex(reference.getAuthTag()))

    // a decryption that fails emits 'error' on the stream
    const failing = crypto.createDecipheriv('aes-256-cbc', key, iv)
    const failure = new Promise((resolve) => failing.on('error', resolve))
    failing.resume()
    failing.end(Buffer.alloc(16, 9))
    expect(await failure).toMatchObject({ code: 'ERR_OSSL_BAD_DECRYPT' })
  })

  it('round-trips an electron-store style file (aes-256-cbc, pbkdf2 key)', () => {
    // conf / electron-store: iv + ':' + aes-256-cbc(pbkdf2Sync(encryptionKey, iv.toString(), 10000, 32, 'sha512'), data).
    // The IV is ASCII here: conf uses its UTF-8 decoding as the salt, and how invalid UTF-8 decodes is Buffer's business, not crypto's.
    const data = JSON.stringify({ unicorn: '🦄', nested: { value: 42 } })
    const write = (c, B) => {
      const iv = B.from(c.randomBytes(16).map((byte) => byte & 0x7f))
      const password = c.pbkdf2Sync('encryption key', iv.toString(), 10000, 32, 'sha512')
      const cipher = c.createCipheriv('aes-256-cbc', password, iv)
      return B.concat([iv, B.from(':'), B.from(cipher.update(B.from(data))), B.from(cipher.final())])
    }
    const read = (c, B, file) => {
      const iv = file.subarray(0, 16)
      const password = c.pbkdf2Sync('encryption key', iv.toString(), 10000, 32, 'sha512')
      const decipher = c.createDecipheriv('aes-256-cbc', password, iv)
      return B.concat([B.from(decipher.update(file.subarray(17))), B.from(decipher.final())]).toString('utf8')
    }
    expect(read(nodeCrypto, NodeBuffer, NodeBuffer.from(write(crypto, Buffer)))).toBe(data)
    expect(read(crypto, Buffer, Buffer.from(write(nodeCrypto, NodeBuffer)))).toBe(data)
    expect(read(crypto, Buffer, write(crypto, Buffer))).toBe(data)
  })

  it('fails like Node: unknown cipher, key and IV lengths, states', () => {
    const key = NodeBuffer.alloc(32)
    const iv = NodeBuffer.alloc(16)
    const cases = {
      'unknown cipher': (c) => c.createCipheriv('nope', key, iv),
      'unknown decipher': (c) => c.createDecipheriv('aes-256-xyz', key, iv),
      'cipher not a string': (c) => c.createCipheriv(5, key, iv),
      'key length': (c) => c.createCipheriv('aes-256-cbc', key.subarray(1), iv),
      'key length (decipher)': (c) => c.createDecipheriv('aes-128-gcm', key, iv.subarray(0, 12)),
      'iv length': (c) => c.createCipheriv('aes-256-cbc', key, iv.subarray(1)),
      'iv null': (c) => c.createCipheriv('aes-256-ctr', key, null),
      'iv for ecb': (c) => c.createCipheriv('aes-256-ecb', key, iv),
      'empty gcm iv': (c) => c.createCipheriv('aes-256-gcm', key, NodeBuffer.alloc(0)),
      'chacha20-poly1305 iv': (c) => c.createCipheriv('chacha20-poly1305', key, iv),
      'no key': (c) => c.createCipheriv('aes-256-cbc'),
      'no iv': (c) => c.createCipheriv('aes-256-cbc', key),
      'auth tag length': (c) => c.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 5 }),
      'update(number)': (c) => c.createCipheriv('aes-256-cbc', key, iv).update(5),
      'getAuthTag() before final()': (c) => c.createCipheriv('aes-256-gcm', key, iv).getAuthTag(),
      'getAuthTag() without AEAD': (c) => {
        const cipher = c.createCipheriv('aes-256-cbc', key, iv)
        cipher.final()
        cipher.getAuthTag()
      },
      'setAAD() without AEAD': (c) => c.createCipheriv('aes-256-cbc', key, iv).setAAD(NodeBuffer.alloc(1)),
      'setAuthTag() without AEAD': (c) => c.createDecipheriv('aes-256-cbc', key, iv).setAuthTag(NodeBuffer.alloc(16)),
      'setAuthTag() twice': (c) => c.createDecipheriv('aes-256-gcm', key, iv).setAuthTag(NodeBuffer.alloc(16)).setAuthTag(NodeBuffer.alloc(16)),
      'setAuthTag() length': (c) => c.createDecipheriv('aes-256-gcm', key, iv).setAuthTag(NodeBuffer.alloc(5)),
      'setAuthTag() other than authTagLength': (c) => c.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }).setAuthTag(NodeBuffer.alloc(12)),
      'final() twice': (c) => {
        const cipher = c.createCipheriv('aes-256-cbc', key, iv)
        cipher.final()
        cipher.final()
      },
      'setAutoPadding() after final()': (c) => {
        const cipher = c.createCipheriv('aes-256-cbc', key, iv)
        cipher.final()
        cipher.setAutoPadding(false)
      },
      'bad decrypt': (c) => {
        const decipher = c.createDecipheriv('aes-256-cbc', key, iv)
        decipher.update(NodeBuffer.alloc(16))
        decipher.final()
      },
      'wrong final block length': (c) => {
        const decipher = c.createDecipheriv('aes-256-cbc', key, iv)
        decipher.update(NodeBuffer.alloc(15))
        decipher.final()
      },
      'nothing to decrypt': (c) => c.createDecipheriv('aes-256-cbc', key, iv).final(),
      'wrong GCM tag': (c) => {
        const decipher = c.createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAuthTag(NodeBuffer.alloc(16))
        decipher.update(NodeBuffer.alloc(15))
        decipher.final()
      },
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
    expect(thrown(() => cases['unknown cipher'](crypto))).toEqual({ name: 'Error', code: 'ERR_CRYPTO_UNKNOWN_CIPHER', message: 'Unknown cipher' })
    expect(thrown(() => cases['key length'](crypto))).toEqual({ name: 'RangeError', code: 'ERR_CRYPTO_INVALID_KEYLEN', message: 'Invalid key length' })
    expect(thrown(() => cases['iv length'](crypto))).toEqual({ name: 'TypeError', code: 'ERR_CRYPTO_INVALID_IV', message: 'Invalid initialization vector' })
    expect(() => {
      const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
      cipher.final()
      cipher.update('x')
    }).toThrow()
  })
})

describe('crypto: KeyObject, createSecretKey / createPublicKey / createPrivateKey', () => {
  it('reads Node\'s keys in every encoding and writes them back byte for byte (PEM, DER, JWK)', () => {
    for (const [name, { publicKey, privateKey }] of Object.entries(NODE_KEYS)) {
      const type = publicKey.asymmetricKeyType
      const publicTypes = type === 'rsa' ? ['spki', 'pkcs1'] : ['spki']
      const privateTypes = type === 'rsa' ? ['pkcs8', 'pkcs1'] : type === 'ec' ? ['pkcs8', 'sec1'] : ['pkcs8']
      const hasJwk = type !== 'rsa-pss'
      for (const format of ['pem', 'der']) {
        for (const from of publicTypes) {
          const encoded = publicKey.export({ type: from, format })
          const key = crypto.createPublicKey(format === 'pem' ? encoded : { key: encoded, format, type: from })
          expect(key).toBeInstanceOf(crypto.KeyObject)
          expect([key.type, key.asymmetricKeyType, json(key.asymmetricKeyDetails)], name).toEqual(['public', type, json(publicKey.asymmetricKeyDetails)])
          for (const to of publicTypes) {
            expect(key.export({ type: to, format: 'pem' }), `${name} public ${from}/${format} → ${to}/pem`).toBe(publicKey.export({ type: to, format: 'pem' }))
            expect(hex(key.export({ type: to, format: 'der' })), `${name} public ${from}/${format} → ${to}/der`).toBe(hex(publicKey.export({ type: to, format: 'der' })))
          }
          if (hasJwk) expect(json(key.export({ format: 'jwk' })), `${name} public jwk`).toBe(json(publicKey.export({ format: 'jwk' })))
        }
        for (const from of privateTypes) {
          const encoded = privateKey.export({ type: from, format })
          const key = crypto.createPrivateKey(format === 'pem' ? encoded : { key: encoded, format, type: from })
          expect([key.type, key.asymmetricKeyType, json(key.asymmetricKeyDetails)], name).toEqual(['private', type, json(privateKey.asymmetricKeyDetails)])
          for (const to of privateTypes) {
            expect(key.export({ type: to, format: 'pem' }), `${name} private ${from}/${format} → ${to}/pem`).toBe(privateKey.export({ type: to, format: 'pem' }))
            expect(hex(key.export({ type: to, format: 'der' })), `${name} private ${from}/${format} → ${to}/der`).toBe(hex(privateKey.export({ type: to, format: 'der' })))
          }
          if (hasJwk) expect(json(key.export({ format: 'jwk' })), `${name} private jwk`).toBe(json(privateKey.export({ format: 'jwk' })))
          // the public key of a private one: from the KeyObject, and straight from the encoded private key
          for (const derived of [crypto.createPublicKey(key), crypto.createPublicKey(format === 'pem' ? encoded : { key: encoded, format, type: from })]) {
            expect(derived.type).toBe('public')
            expect(derived.export({ type: 'spki', format: 'pem' }), `${name} derived public key`).toBe(spki(publicKey))
          }
        }
      }
      if (hasJwk) {
        const privateJwk = privateKey.export({ format: 'jwk' })
        const publicJwk = publicKey.export({ format: 'jwk' })
        expect(crypto.createPrivateKey({ key: privateJwk, format: 'jwk' }).export({ type: 'pkcs8', format: 'pem' }), `${name} from a private JWK`).toBe(pkcs8(privateKey))
        expect(crypto.createPublicKey({ key: publicJwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' }), `${name} from a public JWK`).toBe(spki(publicKey))
        expect(crypto.createPublicKey({ key: privateJwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' }), `${name} public from a private JWK`).toBe(spki(publicKey))
      } else {
        expectSameError((c) => (c === crypto ? imported(name) : NODE_KEYS[name]).publicKey.export({ format: 'jwk' }), 'no JWK for rsa-pss')
      }
    }
  })

  it('reads and writes encrypted private keys (PKCS#8 PBES2, and the legacy PEM encryption)', () => {
    expect(crypto.createPrivateKey({ key: FIXTURES.rsaEncryptedPkcs8Pem, passphrase: 'correct horse' }).export({ type: 'pkcs8', format: 'pem' })).toBe(FIXTURES.rsaPrivatePem)
    expect(crypto.createPrivateKey({ key: FIXTURES.rsaEncryptedPkcs1Pem, passphrase: Buffer.from('correct horse') }).export({ type: 'pkcs8', format: 'pem' })).toBe(FIXTURES.rsaPrivatePem)
    expect(crypto.createPublicKey({ key: FIXTURES.rsaEncryptedPkcs8Pem, passphrase: 'correct horse' }).export({ type: 'spki', format: 'pem' })).toBe(FIXTURES.rsaPublicPem)
    for (const name of ['rsa', 'P-256', 'ed25519']) {
      const { privateKey } = NODE_KEYS[name]
      const mine = imported(name).privateKey
      const types = name === 'rsa' ? ['pkcs8', 'pkcs1'] : name === 'P-256' ? ['pkcs8', 'sec1'] : ['pkcs8']
      for (const type of types) {
        for (const format of type === 'pkcs8' ? ['pem', 'der'] : ['pem']) {
          for (const cipher of ['aes-128-cbc', 'aes-192-cbc', 'aes-256-cbc']) {
            const fromNode = privateKey.export({ type, format, cipher, passphrase: 'pass phrase' })
            expect(crypto.createPrivateKey({ key: fromNode, format, type, passphrase: 'pass phrase' }).equals(mine), `${name} ${type} ${format} ${cipher} from Node`).toBe(true)
            const fromShim = mine.export({ type, format, cipher, passphrase: 'pass phrase' })
            if (format === 'pem') expect(fromShim.split('\n')[0]).toBe(fromNode.split('\n')[0])
            expect(hex(nodeCrypto.createPrivateKey({ key: fromShim, format, type, passphrase: 'pass phrase' }).export({ type: 'pkcs8', format: 'der' })), `${name} ${type} ${format} ${cipher} to Node`)
              .toBe(hex(privateKey.export({ type: 'pkcs8', format: 'der' })))
          }
        }
      }
    }
    expect(() => crypto.createPrivateKey({ key: FIXTURES.rsaEncryptedPkcs8Pem, passphrase: 'wrong' })).toThrow()
    expect(() => crypto.createPrivateKey(FIXTURES.rsaEncryptedPkcs8Pem)).toThrow(code('ERR_MISSING_PASSPHRASE'))
    expect(() => crypto.createPrivateKey(FIXTURES.rsaEncryptedPkcs1Pem)).toThrow(code('ERR_MISSING_PASSPHRASE'))
    expectSameError((c) => (c === crypto ? imported('rsa') : NODE_KEYS.rsa).privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-128-cbc' }), 'cipher without passphrase')
    expectSameError((c) => (c === crypto ? imported('rsa') : NODE_KEYS.rsa).privateKey.export({ type: 'pkcs1', format: 'der', cipher: 'aes-128-cbc', passphrase: 'x' }), 'encrypted PKCS#1 DER')
  })

  it('reads the public key of a PEM certificate', () => {
    const key = crypto.createPublicKey(CERTIFICATE)
    expect(key.asymmetricKeyDetails).toEqual({ namedCurve: 'prime256v1' })
    expect(key.export({ type: 'spki', format: 'pem' })).toBe(nodeCrypto.createPublicKey(CERTIFICATE).export({ type: 'spki', format: 'pem' }))
  })

  it('makes secret keys', () => {
    const mine = crypto.createSecretKey(Buffer.from('secret key'))
    const theirs = nodeCrypto.createSecretKey(NodeBuffer.from('secret key'))
    expect([mine.type, mine.symmetricKeySize, mine.asymmetricKeyType]).toEqual([theirs.type, theirs.symmetricKeySize, theirs.asymmetricKeyType])
    expect(hex(mine.export())).toBe(hex(theirs.export()))
    expect(Buffer.isBuffer(mine.export({ format: 'buffer' }))).toBe(true)
    expect(mine.export({ format: 'jwk' })).toEqual(theirs.export({ format: 'jwk' }))
    expect(hex(crypto.createSecretKey('00ff10', 'hex').export())).toBe('00ff10')
    expect(hex(crypto.createSecretKey(new Uint16Array([1, 2]).buffer).export())).toBe(hex(new Uint8Array(new Uint16Array([1, 2]).buffer)))
    expect(crypto.createSecretKey(Buffer.alloc(0)).symmetricKeySize).toBe(0)
    // usable wherever a key is: HMAC, HKDF, ciphers
    expect(crypto.createHmac('sha256', mine).update('data').digest('hex')).toBe(nodeCrypto.createHmac('sha256', theirs).update('data').digest('hex'))
    expect(hex(crypto.hkdfSync('sha256', mine, 'salt', 'info', 20))).toBe(hex(nodeCrypto.hkdfSync('sha256', theirs, 'salt', 'info', 20)))
    expectSameError((c) => c.createSecretKey(5), 'createSecretKey(5)')
    expectSameError((c) => c.createSecretKey(c === crypto ? Buffer.alloc(1) : NodeBuffer.alloc(1)).export({ format: 'pem' }), 'secret export format')
    expectSameError((c) => c.createHmac('sha256', (c === crypto ? imported('rsa') : NODE_KEYS.rsa).publicKey), 'HMAC with a public key')
    expect(String(mine)).toBe('[object KeyObject]')
  })

  it('compares keys with equals()', () => {
    const { publicKey, privateKey } = imported('P-256')
    expect(publicKey.equals(crypto.createPublicKey(privateKey))).toBe(true)
    expect(privateKey.equals(crypto.createPrivateKey(NODE_KEYS['P-256'].privateKey.export({ type: 'sec1', format: 'pem' })))).toBe(true)
    expect(publicKey.equals(privateKey)).toBe(false)
    expect(publicKey.equals(imported('P-384').publicKey)).toBe(false)
    expect(publicKey.equals(imported('rsa').publicKey)).toBe(false)
    expect(crypto.createSecretKey(Buffer.from('a')).equals(crypto.createSecretKey(Buffer.from('a')))).toBe(true)
    expect(crypto.createSecretKey(Buffer.from('a')).equals(crypto.createSecretKey(Buffer.from('b')))).toBe(false)
    expect(crypto.createSecretKey(Buffer.from('a')).equals(publicKey)).toBe(false)
    expect(() => publicKey.equals({})).toThrow(code('ERR_INVALID_ARG_TYPE'))
  })

  it('fails like Node on what is not a key', () => {
    const rsa = (c) => (c === crypto ? imported('rsa') : NODE_KEYS.rsa)
    const ec = (c) => (c === crypto ? imported('P-256') : NODE_KEYS['P-256'])
    const cases = {
      'garbage': (c) => c.createPublicKey('garbage'),
      'a public PEM as a private key': (c) => c.createPrivateKey(FIXTURES.rsaPublicPem),
      'a public KeyObject for createPublicKey': (c) => c.createPublicKey(rsa(c).publicKey),
      'a KeyObject for createPrivateKey': (c) => c.createPrivateKey(rsa(c).privateKey),
      'a secret KeyObject': (c) => c.createPublicKey(c.createSecretKey(NodeBuffer.alloc(1))),
      'a number': (c) => c.createPublicKey(5),
      '{ key: number }': (c) => c.createPublicKey({ key: 5 }),
      'DER without a type': (c) => c.createPublicKey({ key: NodeBuffer.from(FIXTURES.rsaPublicPem), format: 'der' }),
      'an unknown format': (c) => c.createPublicKey({ key: 'x', format: 'zzz' }),
      'JWK kty': (c) => c.createPublicKey({ key: { kty: 'nope' }, format: 'jwk' }),
      'JWK without n': (c) => c.createPublicKey({ key: { kty: 'RSA' }, format: 'jwk' }),
      'JWK as a string': (c) => c.createPublicKey({ key: 'x', format: 'jwk' }),
      'JWK curve': (c) => c.createPublicKey({ key: { kty: 'EC', crv: 'P-999', x: 'AA', y: 'AA' }, format: 'jwk' }),
      'JWK point not on the curve': (c) => c.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: 'AA', y: 'AA' }, format: 'jwk' }),
      'a public JWK as a private key': (c) => c.createPrivateKey({ key: NODE_KEYS.rsa.publicKey.export({ format: 'jwk' }), format: 'jwk' }),
      'export()': (c) => rsa(c).publicKey.export(),
      'export({})': (c) => rsa(c).publicKey.export({}),
      'export format': (c) => rsa(c).publicKey.export({ format: 'x', type: 'spki' }),
      'export a public key as pkcs8': (c) => rsa(c).publicKey.export({ format: 'pem', type: 'pkcs8' }),
      'export a private key as spki': (c) => rsa(c).privateKey.export({ format: 'pem', type: 'spki' }),
      'pkcs1 for an EC key': (c) => ec(c).publicKey.export({ format: 'pem', type: 'pkcs1' }),
      'sec1 for an RSA key': (c) => rsa(c).privateKey.export({ format: 'pem', type: 'sec1' }),
      'pkcs1 for an RSA-PSS key': (c) => (c === crypto ? imported('rsa-pss') : NODE_KEYS['rsa-pss']).privateKey.export({ format: 'pem', type: 'pkcs1' }),
      'equals(not a key)': (c) => rsa(c).publicKey.equals({}),
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
    expect(thrown(() => cases.garbage(crypto))).toMatchObject({ code: 'ERR_OSSL_UNSUPPORTED', message: 'error:1E08010C:DECODER routines::unsupported' })
    // not the same error as OpenSSL's, but an error
    expect(() => crypto.createPublicKey('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n')).toThrow()
    expect(() => crypto.createPublicKey({ key: Buffer.from(NODE_KEYS.rsa.publicKey.export({ type: 'spki', format: 'der' })), format: 'der', type: 'pkcs1' })).toThrow()
    expect(() => crypto.createPrivateKey({ key: Buffer.alloc(40, 0x30), format: 'der', type: 'pkcs8' })).toThrow()
    expect(() => new crypto.KeyObject('secret', {})).toThrow(code('ERR_INVALID_ARG_TYPE'))
    expect(() => new crypto.KeyObject('nope', {})).toThrow(code('ERR_INVALID_ARG_VALUE'))
  })
})

describe('crypto: createSign / createVerify, sign / verify', () => {
  const variantsFor = (name) => {
    if (name.startsWith('rsa-pss-plain')) return [{}, { saltLength: 20 }, { saltLength: 40 }, { padding: 6 }]
    if (name.startsWith('rsa-pss')) return [{}, { saltLength: 31 }, { saltLength: 40 }, { saltLength: -1 }]
    if (name.startsWith('rsa')) return [{}, { padding: 1 }, { padding: 6 }, { padding: 6, saltLength: 0 }, { padding: 6, saltLength: -1 }, { padding: 6, saltLength: 17 }, { padding: 6, saltLength: -2 }]
    return [{}, { dsaEncoding: 'der' }, { dsaEncoding: 'ieee-p1363' }]
  }

  it('signs for Node and verifies Node\'s signatures: RSA PKCS#1 v1.5 and PSS, ECDSA (DER and IEEE P1363)', () => {
    for (const name of ['rsa', 'rsa-2048', 'rsa-1025', 'rsa-pss', 'rsa-pss-plain', 'P-256', 'P-384', 'P-521', 'secp256k1']) {
      const node = NODE_KEYS[name]
      const mine = imported(name)
      const hashes = name === 'rsa-pss' ? ['sha256'] : name === 'rsa-2048' ? ['sha256', 'sha512'] : ['sha1', 'sha256', 'sha384', 'sha512', 'RSA-SHA256', 'sha224']
      for (const hash of hashes) {
        if (name === 'rsa-1025' && hash === 'sha512') continue
        for (const variant of variantsFor(name)) {
          const label = `${name} ${hash} ${json(variant)}`
          // what Node refuses (a salt that does not fit the key), the shim refuses the same way
          if (thrown(() => nodeCrypto.sign(hash, message, { key: node.privateKey, ...variant }))) {
            expectSameError((c) => c.sign(hash, message, { key: (c === crypto ? mine : node).privateKey, ...variant }), label)
            continue
          }
          const signature = crypto.createSign(hash).update(message.subarray(0, 5)).update(message.subarray(5)).sign({ key: mine.privateKey, ...variant })
          expect(Buffer.isBuffer(signature), label).toBe(true)
          expect(nodeCrypto.verify(hash, message, { key: node.publicKey, ...variant }, signature), `${label}: shim → Node`).toBe(true)
          expect(nodeCrypto.createVerify(hash).update(message).verify({ key: spki(node.publicKey), ...variant }, signature), `${label}: shim → Node (createVerify)`).toBe(true)
          const oneShot = crypto.sign(hash, message, { key: pkcs8(node.privateKey), ...variant })
          expect(nodeCrypto.verify(hash, message, { key: node.publicKey, ...variant }, oneShot), `${label}: one-shot → Node`).toBe(true)

          const theirs = nodeCrypto.sign(hash, message, { key: node.privateKey, ...variant })
          if (!name.startsWith('P-') && name !== 'secp256k1') expect(signature).toHaveLength(theirs.length)
          else if (variant.dsaEncoding === 'ieee-p1363') expect(signature).toHaveLength(theirs.length)
          expect(crypto.verify(hash, message, { key: mine.publicKey, ...variant }, theirs), `${label}: Node → shim`).toBe(true)
          expect(crypto.createVerify(hash).update(message).verify({ key: spki(node.publicKey), ...variant }, theirs.toString('base64'), 'base64'), `${label}: Node → shim (createVerify)`).toBe(true)
          // a private key verifies too (its public half is used)
          expect(crypto.verify(hash, message, { key: mine.privateKey, ...variant }, theirs), `${label}: verify with the private key`).toBe(true)
          expect(crypto.verify(hash, NodeBuffer.from('another message'), { key: mine.publicKey, ...variant }, theirs), `${label}: another message`).toBe(false)
          const tampered = NodeBuffer.from(theirs)
          tampered[tampered.length - 1] ^= 1
          expect(crypto.verify(hash, message, { key: mine.publicKey, ...variant }, tampered), `${label}: tampered`).toBe(false)
        }
      }
    }
  })

  it('agrees with Node on which PSS salt lengths verify', () => {
    for (const name of ['rsa', 'rsa-pss', 'rsa-pss-plain']) {
      const node = NODE_KEYS[name]
      const mine = imported(name)
      for (const variant of variantsFor(name)) {
        if (variant.padding === 1 || (name === 'rsa' && !variant.padding)) continue
        const signatures = [crypto.sign('sha256', message, { key: mine.privateKey, ...variant }), nodeCrypto.sign('sha256', message, { key: node.privateKey, ...variant })]
        for (const signature of signatures) {
          for (const saltLength of [0, 17, 20, 31, 32, 40, 94, -1, -2, undefined]) {
            const outcome = (c, key) => {
              try {
                return c.verify('sha256', message, { key, ...variant, saltLength }, signature)
              } catch (error) {
                return error.code
              }
            }
            expect(outcome(crypto, mine.publicKey), `${name} ${json(variant)} verified with saltLength ${saltLength}`).toBe(outcome(nodeCrypto, node.publicKey))
          }
        }
      }
    }
  })

  it('signs with Ed25519 and Ed448 (one-shot, algorithm null), deterministically like Node', () => {
    for (const name of ['ed25519', 'ed448']) {
      const node = NODE_KEYS[name]
      const mine = imported(name)
      const signature = crypto.sign(null, message, mine.privateKey)
      expect(hex(signature), name).toBe(hex(nodeCrypto.sign(null, message, node.privateKey)))
      expect(crypto.verify(null, message, mine.publicKey, signature)).toBe(true)
      expect(crypto.verify(undefined, message, spki(node.publicKey), nodeCrypto.sign(undefined, message, node.privateKey))).toBe(true)
      expect(crypto.verify(null, NodeBuffer.from('other'), mine.publicKey, signature)).toBe(false)
      expect(crypto.verify(null, message, mine.publicKey, Buffer.alloc(5))).toBe(false)
      expectSameError((c) => c.sign('sha256', message, (c === crypto ? mine : node).privateKey), `${name} with a digest`)
      expectSameError((c) => c.createSign('sha256').update('x').sign((c === crypto ? mine : node).privateKey), `${name} with createSign`)
    }
    // RFC 8032, test 2
    const key = crypto.createPrivateKey({ key: NodeBuffer.concat([fromHex('302e020100300506032b657004220420'), fromHex('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb')]), format: 'der', type: 'pkcs8' })
    expect(hex(NodeBuffer.from(crypto.createPublicKey(key).export({ format: 'jwk' }).x, 'base64url'))).toBe('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c')
    expect(crypto.sign(null, fromHex('72'), key).toString('hex'))
      .toBe('92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00')
  })

  it('matches known answers produced by Node', () => {
    // PKCS#1 v1.5 signatures are deterministic: the same bytes as Node's
    expect(crypto.sign('sha256', message, FIXTURES.rsaPrivatePem).toString('base64')).toBe(FIXTURES.rsaPkcs1Sha256)
    expect(crypto.createSign('RSA-SHA256').update(FIXTURES.message).sign(FIXTURES.rsaPrivatePem, 'base64')).toBe(FIXTURES.rsaPkcs1Sha256)
    expect(crypto.createVerify('RSA-SHA256').update(FIXTURES.message).verify(FIXTURES.rsaPublicPem, FIXTURES.rsaPkcs1Sha256, 'base64')).toBe(true)
    expect(crypto.verify('sha256', message, { key: FIXTURES.rsaPublicPem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, NodeBuffer.from(FIXTURES.rsaPssSha256, 'base64'))).toBe(true)
    expect(crypto.verify('sha256', message, { key: FIXTURES.rsaPublicPem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO }, NodeBuffer.from(FIXTURES.rsaPssSha256, 'base64'))).toBe(true)
    expect(crypto.verify('sha256', message, { key: FIXTURES.rsaPublicPem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 20 }, NodeBuffer.from(FIXTURES.rsaPssSha256, 'base64'))).toBe(false)
    expect(crypto.verify('sha256', message, FIXTURES.ecPublicPem, NodeBuffer.from(FIXTURES.ecdsaDer, 'base64'))).toBe(true)
    expect(crypto.verify('sha256', message, { key: FIXTURES.ecPublicPem, dsaEncoding: 'ieee-p1363' }, NodeBuffer.from(FIXTURES.ecdsaP1363, 'base64'))).toBe(true)
    expect(crypto.verify('sha256', message, { key: FIXTURES.ecPrivatePem, dsaEncoding: 'ieee-p1363' }, NodeBuffer.from(FIXTURES.ecdsaDer, 'base64'))).toBe(false)
    expect(crypto.verify('sha512', message, FIXTURES.ecPublicPem, NodeBuffer.from(FIXTURES.ecdsaDer, 'base64'))).toBe(false)
  })

  it('signs JSON Web Tokens the way jsonwebtoken / jws do (RS256, PS256, ES256, EdDSA)', () => {
    const base64url = (data) => NodeBuffer.from(data).toString('base64url')
    const algorithms = {
      RS256: { key: 'rsa-2048', sign: (c, input, key) => c.createSign('RSA-SHA256').update(input).sign(key), verify: (c, input, key, signature) => c.createVerify('RSA-SHA256').update(input).verify(key, signature) },
      PS256: {
        key: 'rsa-2048',
        sign: (c, input, key) => c.createSign('RSA-SHA256').update(input).sign({ key, padding: c.constants.RSA_PKCS1_PSS_PADDING, saltLength: c.constants.RSA_PSS_SALTLEN_DIGEST }),
        verify: (c, input, key, signature) => c.createVerify('RSA-SHA256').update(input).verify({ key, padding: c.constants.RSA_PKCS1_PSS_PADDING, saltLength: c.constants.RSA_PSS_SALTLEN_DIGEST }, signature),
      },
      ES256: {
        key: 'P-256',
        sign: (c, input, key) => c.createSign('RSA-SHA256').update(input).sign({ key, dsaEncoding: 'ieee-p1363' }),
        verify: (c, input, key, signature) => c.createVerify('RSA-SHA256').update(input).verify({ key, dsaEncoding: 'ieee-p1363' }, signature),
      },
      EdDSA: { key: 'ed25519', sign: (c, input, key) => c.sign(null, NodeBuffer.from(input), key), verify: (c, input, key, signature) => c.verify(null, NodeBuffer.from(input), key, signature) },
    }
    for (const [alg, { key, sign, verify }] of Object.entries(algorithms)) {
      const input = `${base64url(JSON.stringify({ alg, typ: 'JWT' }))}.${base64url(JSON.stringify({ sub: 'tauri', iat: 1 }))}`
      const privatePem = pkcs8(NODE_KEYS[key].privateKey)
      const publicPem = spki(NODE_KEYS[key].publicKey)
      const token = `${input}.${base64url(sign(crypto, input, privatePem))}`
      expect(verify(nodeCrypto, input, publicPem, NodeBuffer.from(token.split('.')[2], 'base64url')), `${alg}: shim → Node`).toBe(true)
      const theirs = sign(nodeCrypto, input, privatePem)
      expect(verify(crypto, input, publicPem, theirs), `${alg}: Node → shim`).toBe(true)
      expect(verify(crypto, `${input}x`, publicPem, theirs), `${alg}: another payload`).toBe(false)
    }
  })

  it('is a Writable stream, takes callbacks, and uses SHA-256 when the algorithm is null', async () => {
    const { privateKey, publicKey } = imported('P-256')
    const signer = crypto.createSign('sha256')
    await streamPromises.pipeline(Readable.from(['tauri-electron ', 'wave D']), signer)
    const signature = signer.sign(privateKey, 'hex')
    expect(nodeCrypto.verify('sha256', message, NODE_KEYS['P-256'].publicKey, fromHex(signature))).toBe(true)
    const verifier = crypto.createVerify('sha256')
    verifier.write('tauri-electron ')
    verifier.end('wave D')
    expect(verifier.verify(publicKey, signature, 'hex')).toBe(true)

    const viaCallback = await new Promise((resolve, reject) => crypto.sign('sha256', message, privateKey, (error, result) => (error ? reject(error) : resolve(result))))
    expect(await new Promise((resolve) => crypto.verify('sha256', message, publicKey, viaCallback, (error, result) => resolve(result)))).toBe(true)
    expect(await new Promise((resolve) => crypto.sign('sha256', message, publicKey, (error) => resolve(error.code)))).toBe('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE')

    for (const name of ['rsa', 'P-384', 'rsa-pss']) {
      expect(nodeCrypto.verify('sha256', message, NODE_KEYS[name].publicKey, crypto.sign(null, message, imported(name).privateKey)), name).toBe(true)
      expect(crypto.verify(null, message, imported(name).publicKey, nodeCrypto.sign(undefined, message, NODE_KEYS[name].privateKey)), name).toBe(true)
    }
  })

  it('fails like Node', () => {
    const keys = (c, name) => (c === crypto ? imported(name) : NODE_KEYS[name])
    const cases = {
      'unknown digest': (c) => c.createSign('nope'),
      'digest not a string': (c) => c.createVerify(5),
      'no key': (c) => c.createSign('sha256').sign(),
      'sign() twice': (c) => {
        const signer = c.createSign('sha256')
        signer.sign(keys(c, 'rsa').privateKey)
        signer.sign(keys(c, 'rsa').privateKey)
      },
      'update() after sign()': (c) => {
        const signer = c.createSign('sha256')
        signer.sign(keys(c, 'rsa').privateKey)
        signer.update('x')
      },
      'a public key to sign': (c) => c.createSign('sha256').sign(keys(c, 'rsa').publicKey),
      'a public PEM to sign': (c) => c.sign('sha256', message, FIXTURES.rsaPublicPem),
      'x25519 to sign': (c) => c.sign(null, message, keys(c, 'x25519').privateKey),
      'an RSA-PSS key with another digest': (c) => c.sign('sha1', message, keys(c, 'rsa-pss').privateKey),
      'an RSA-PSS key with too short a salt': (c) => c.sign('sha256', message, { key: keys(c, 'rsa-pss').privateKey, saltLength: 10 }),
      'an RSA-PSS key with PKCS#1 padding': (c) => c.sign('sha256', message, { key: keys(c, 'rsa-pss').privateKey, padding: 1 }),
      'an RSA-PSS key with the largest salt': (c) => c.sign('sha256', message, { key: keys(c, 'rsa-pss').privateKey, padding: 6 }),
      'an RSA-PSS key verifying another digest': (c) => c.verify('sha1', message, keys(c, 'rsa-pss').publicKey, NodeBuffer.alloc(128)),
      'a digest too big for the key': (c) => c.sign('sha512', message, c.createPrivateKey(SMALL_RSA)),
      'PSS salt too long for the key': (c) => c.sign('sha256', message, { key: keys(c, 'rsa').privateKey, padding: 6, saltLength: 200 }),
      'an unknown padding': (c) => c.sign('sha256', message, { key: keys(c, 'rsa').privateKey, padding: 99 }),
      'OAEP padding to sign': (c) => c.sign('sha256', message, { key: keys(c, 'rsa').privateKey, padding: 4 }),
      'saltLength not a number': (c) => c.sign('sha256', message, { key: keys(c, 'rsa').privateKey, padding: 6, saltLength: 'x' }),
      'dsaEncoding': (c) => c.sign('sha256', message, { key: keys(c, 'P-256').privateKey, dsaEncoding: 'x' }),
      'a signature as a string': (c) => c.verify('sha256', message, keys(c, 'rsa').publicKey, 'abc'),
      'one-shot without a key': (c) => c.sign('sha256', message),
      'data that is not bytes': (c) => c.sign('sha256', 5, keys(c, 'rsa').privateKey),
      'createVerify without a key': (c) => c.createVerify('sha256').verify(undefined, NodeBuffer.alloc(1)),
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
    const { publicKey } = imported('rsa')
    expect(crypto.verify('sha256', message, publicKey, Buffer.alloc(5))).toBe(false)
    expect(crypto.verify('sha256', message, publicKey, Buffer.alloc(128, 0xff))).toBe(false)
    expect(crypto.verify('sha256', message, imported('P-256').publicKey, Buffer.alloc(5))).toBe(false)
    expect(crypto.verify('sha256', message, { key: imported('P-256').publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.alloc(5))).toBe(false)
    expect(crypto.createVerify('sha256').update(message).verify(publicKey, 'abc')).toBe(false)
  })
})

// A 512-bit key: too small for a SHA-512 PKCS#1 signature.
const SMALL_RSA = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 512 }).privateKey.export({ type: 'pkcs1', format: 'pem' })

describe('crypto: publicEncrypt / privateDecrypt / privateEncrypt / publicDecrypt', () => {
  it('encrypts for Node and decrypts from Node: OAEP (oaepHash, oaepLabel), PKCS#1 v1.5, no padding', () => {
    for (const name of ['rsa', 'rsa-2048', 'rsa-1025']) {
      const node = NODE_KEYS[name]
      const mine = imported(name)
      const variants = [{}, { padding: 4 }, { oaepHash: 'sha256' }, { oaepHash: 'SHA-1', oaepLabel: NodeBuffer.from('label') }, { padding: 1 }]
      if (name === 'rsa-2048') variants.push({ oaepHash: 'sha512', oaepLabel: new Uint8Array([1, 2, 3]) }, { oaepHash: 'sha384' })
      for (const variant of variants) {
        const label = `${name} ${json(variant)}`
        const fromShim = crypto.publicEncrypt({ key: mine.publicKey, ...variant }, message)
        expect(Buffer.isBuffer(fromShim), label).toBe(true)
        expect(hex(nodeCrypto.privateDecrypt({ key: node.privateKey, ...variant }, fromShim)), `${label}: shim → Node`).toBe(hex(message))
        expect(hex(crypto.privateDecrypt({ key: mine.privateKey, ...variant }, nodeCrypto.publicEncrypt({ key: node.publicKey, ...variant }, message))), `${label}: Node → shim`).toBe(hex(message))
        // an empty message, and a private key or a PEM where a public key is expected
        expect(crypto.privateDecrypt({ key: pkcs8(node.privateKey), ...variant }, crypto.publicEncrypt({ key: mine.privateKey, ...variant }, Buffer.alloc(0)))).toHaveLength(0)
      }
      // privateEncrypt is deterministic: the same bytes as Node's
      expect(hex(crypto.privateEncrypt(mine.privateKey, message)), name).toBe(hex(nodeCrypto.privateEncrypt(node.privateKey, message)))
      expect(hex(crypto.publicDecrypt(mine.publicKey, nodeCrypto.privateEncrypt(node.privateKey, message))), name).toBe(hex(message))
      expect(hex(crypto.publicDecrypt(mine.privateKey, crypto.privateEncrypt(mine.privateKey, 'text')))).toBe(hex('text'))
      const raw = NodeBuffer.alloc(Math.ceil(node.publicKey.asymmetricKeyDetails.modulusLength / 8), 1)
      raw[0] = 0
      const none = { padding: crypto.constants.RSA_NO_PADDING }
      expect(hex(crypto.publicEncrypt({ key: mine.publicKey, ...none }, raw)), name).toBe(hex(nodeCrypto.publicEncrypt({ key: node.publicKey, ...none }, raw)))
      expect(hex(crypto.privateDecrypt({ key: mine.privateKey, ...none }, raw)), name).toBe(hex(nodeCrypto.privateDecrypt({ key: node.privateKey, ...none }, raw)))
      expect(hex(crypto.privateEncrypt({ key: mine.privateKey, ...none }, raw)), name).toBe(hex(nodeCrypto.privateEncrypt({ key: node.privateKey, ...none }, raw)))
      expect(hex(crypto.publicDecrypt({ key: mine.publicKey, ...none }, raw)), name).toBe(hex(nodeCrypto.publicDecrypt({ key: node.publicKey, ...none }, raw)))
    }
  })

  it('decrypts known answers produced by Node', () => {
    expect(crypto.privateDecrypt({ key: FIXTURES.rsaPrivatePem, oaepHash: 'sha256' }, NodeBuffer.from(FIXTURES.rsaOaepSha256, 'base64')).toString()).toBe(FIXTURES.message)
    expect(crypto.privateDecrypt({ key: FIXTURES.rsaPrivatePem, padding: crypto.constants.RSA_PKCS1_PADDING }, NodeBuffer.from(FIXTURES.rsaPkcs1Encrypted, 'base64')).toString()).toBe(FIXTURES.message)
    expect(crypto.privateDecrypt({ key: FIXTURES.rsaEncryptedPkcs8Pem, passphrase: 'correct horse', oaepHash: 'sha256' }, NodeBuffer.from(FIXTURES.rsaOaepSha256, 'base64')).toString()).toBe(FIXTURES.message)
  })

  it('fails like Node', () => {
    const keys = (c, name) => (c === crypto ? imported(name) : NODE_KEYS[name])
    const cases = {
      'OAEP garbage': (c) => c.privateDecrypt(keys(c, 'rsa').privateKey, NodeBuffer.alloc(128, 1)),
      'OAEP of another length': (c) => c.privateDecrypt(keys(c, 'rsa').privateKey, NodeBuffer.alloc(100, 1)),
      'OAEP label mismatch': (c) => c.privateDecrypt({ key: keys(c, 'rsa').privateKey, oaepHash: 'sha256' }, nodeCrypto.publicEncrypt({ key: NODE_KEYS.rsa.publicKey, oaepHash: 'sha256', oaepLabel: NodeBuffer.from('L') }, message)),
      'OAEP hash mismatch': (c) => c.privateDecrypt({ key: keys(c, 'rsa').privateKey, oaepHash: 'sha256' }, nodeCrypto.publicEncrypt(NODE_KEYS.rsa.publicKey, message)),
      'too long for OAEP': (c) => c.publicEncrypt(keys(c, 'rsa').publicKey, NodeBuffer.alloc(100)),
      'too long for PKCS#1': (c) => c.publicEncrypt({ key: keys(c, 'rsa').publicKey, padding: 1 }, NodeBuffer.alloc(120)),
      'too short without padding': (c) => c.publicEncrypt({ key: keys(c, 'rsa').publicKey, padding: 3 }, NodeBuffer.alloc(100)),
      'above the modulus': (c) => c.publicEncrypt({ key: keys(c, 'rsa').publicKey, padding: 3 }, NodeBuffer.alloc(128, 255)),
      'too long for privateEncrypt': (c) => c.privateEncrypt(keys(c, 'rsa').privateKey, NodeBuffer.alloc(120)),
      'publicDecrypt garbage': (c) => c.publicDecrypt(keys(c, 'rsa').publicKey, NodeBuffer.alloc(128, 1)),
      'OAEP for privateEncrypt': (c) => c.privateEncrypt({ key: keys(c, 'rsa').privateKey, padding: 4 }, message),
      'a public key to decrypt': (c) => c.privateDecrypt(keys(c, 'rsa').publicKey, NodeBuffer.alloc(128)),
      'an EC key': (c) => c.publicEncrypt(keys(c, 'P-256').publicKey, message),
      'an RSA-PSS key': (c) => c.publicEncrypt(keys(c, 'rsa-pss').publicKey, message),
      'an unknown oaepHash': (c) => c.publicEncrypt({ key: keys(c, 'rsa').publicKey, oaepHash: 'nope' }, message),
      'no key': (c) => c.publicEncrypt(undefined, message),
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
  })

  it('answers a bad PKCS#1 v1.5 ciphertext with the bytes Node answers (implicit rejection)', () => {
    // OpenSSL 3.2+ does not fail on a bad padding (that would be Bleichenbacher's oracle): it returns
    // pseudo-random bytes derived from the key and the ciphertext. The shim derives the same bytes.
    for (const name of ['rsa', 'rsa-1025', 'rsa-2048']) {
      const node = NODE_KEYS[name]
      const mine = imported(name)
      const size = Math.ceil(node.publicKey.asymmetricKeyDetails.modulusLength / 8)
      for (let round = 0; round < 12; round++) {
        const garbage = nodeCrypto.randomBytes(size)
        garbage[0] = 0
        const input = round % 4 === 3 ? garbage.subarray(2) : garbage
        const decrypt = (c, key) => hex(c.privateDecrypt({ key, padding: c.constants.RSA_PKCS1_PADDING }, input))
        // (an older OpenSSL, without implicit rejection, throws instead: nothing to compare then)
        if (!thrown(() => decrypt(nodeCrypto, node.privateKey))) expect(decrypt(crypto, mine.privateKey), `${name} round ${round}`).toBe(decrypt(nodeCrypto, node.privateKey))
      }
    }
  })
})

describe('crypto: generateKeyPair(Sync), generateKey(Sync)', () => {
  it('generates RSA and RSA-PSS keys Node can use', () => {
    for (const [type, options, details] of [
      ['rsa', { modulusLength: 2048 }, { modulusLength: 2048, publicExponent: 65537n }],
      ['rsa', { modulusLength: 1024, publicExponent: 3 }, { modulusLength: 1024, publicExponent: 3n }],
      ['rsa', { modulusLength: 1025 }, { modulusLength: 1025, publicExponent: 65537n }],
      ['rsa-pss', { modulusLength: 1024 }, { modulusLength: 1024, publicExponent: 65537n }],
      ['rsa-pss', { modulusLength: 1024, hashAlgorithm: 'sha256' }, { modulusLength: 1024, publicExponent: 65537n, hashAlgorithm: 'sha256', mgf1HashAlgorithm: 'sha256', saltLength: 32 }],
      ['rsa-pss', { modulusLength: 1024, mgf1HashAlgorithm: 'sha512' }, { modulusLength: 1024, publicExponent: 65537n, hashAlgorithm: 'sha1', mgf1HashAlgorithm: 'sha512', saltLength: 20 }],
      ['rsa-pss', { modulusLength: 1024, hashAlgorithm: 'sha384', mgf1HashAlgorithm: 'sha1', saltLength: 7 }, { modulusLength: 1024, publicExponent: 65537n, hashAlgorithm: 'sha384', mgf1HashAlgorithm: 'sha1', saltLength: 7 }],
    ]) {
      const label = `${type} ${json(options)}`
      const pair = crypto.generateKeyPairSync(type, options)
      expect([pair.publicKey.type, pair.privateKey.type, pair.publicKey.asymmetricKeyType], label).toEqual(['public', 'private', type])
      expect(pair.privateKey.asymmetricKeyDetails, label).toEqual(details)
      const node = toNode(pair)
      expect(node.privateKey.asymmetricKeyDetails, label).toEqual(details)
      expect(node.publicKey.asymmetricKeyDetails, label).toEqual(details)
      // Node re-exports the very same bytes: the encoding is canonical
      expect(hex(node.privateKey.export({ type: 'pkcs8', format: 'der' })), label).toBe(hex(pair.privateKey.export({ type: 'pkcs8', format: 'der' })))
      expect(hex(node.publicKey.export({ type: 'spki', format: 'der' })), label).toBe(hex(pair.publicKey.export({ type: 'spki', format: 'der' })))
      const digest = details.hashAlgorithm ?? 'sha256'
      expect(crypto.verify(digest, message, pair.publicKey, nodeCrypto.sign(digest, message, node.privateKey)), label).toBe(true)
      expect(nodeCrypto.verify(digest, message, node.publicKey, crypto.sign(digest, message, pair.privateKey)), label).toBe(true)
      if (type === 'rsa') expect(nodeCrypto.privateDecrypt(node.privateKey, crypto.publicEncrypt(pair.publicKey, message)).toString(), label).toBe(FIXTURES.message)
    }
  }, 60_000)

  it('generates EC, Ed25519, Ed448, X25519 and X448 keys Node can use', () => {
    for (const namedCurve of ['P-256', 'prime256v1', 'P-384', 'secp384r1', 'P-521', 'secp521r1', 'secp256k1']) {
      const pair = crypto.generateKeyPairSync('ec', { namedCurve })
      const node = toNode(pair)
      expect(pair.publicKey.asymmetricKeyDetails, namedCurve).toEqual(node.publicKey.asymmetricKeyDetails)
      expect(hex(node.privateKey.export({ type: 'sec1', format: 'der' })), namedCurve).toBe(hex(pair.privateKey.export({ type: 'sec1', format: 'der' })))
      expect(nodeCrypto.verify('sha256', message, node.publicKey, crypto.sign('sha256', message, pair.privateKey)), namedCurve).toBe(true)
      expect(crypto.verify('sha256', message, pair.publicKey, nodeCrypto.sign('sha256', message, node.privateKey)), namedCurve).toBe(true)
    }
    for (const type of ['ed25519', 'ed448', 'x25519', 'x448']) {
      const pair = crypto.generateKeyPairSync(type)
      const node = toNode(pair)
      expect([pair.publicKey.asymmetricKeyType, pair.publicKey.asymmetricKeyDetails], type).toEqual([type, {}])
      expect(hex(nodeCrypto.createPublicKey(node.privateKey).export({ type: 'spki', format: 'der' })), type).toBe(hex(pair.publicKey.export({ type: 'spki', format: 'der' })))
      expect(json(node.privateKey.export({ format: 'jwk' })), type).toBe(json(pair.privateKey.export({ format: 'jwk' })))
      if (type.startsWith('ed')) expect(nodeCrypto.verify(null, message, node.publicKey, crypto.sign(null, message, pair.privateKey)), type).toBe(true)
    }
    expect(crypto.getCurves()).toEqual(['prime256v1', 'secp256k1', 'secp384r1', 'secp521r1'])
    for (const curve of crypto.getCurves()) expect(nodeCrypto.getCurves()).toContain(curve)
  })

  it('encodes the keys when asked (publicKeyEncoding / privateKeyEncoding)', () => {
    const pem = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'sec1', format: 'pem' } })
    expect(pem.publicKey).toMatch(/^-----BEGIN PUBLIC KEY-----\n/)
    expect(pem.privateKey).toMatch(/^-----BEGIN EC PRIVATE KEY-----\n/)
    expect(nodeCrypto.createPublicKey(pem.privateKey).export({ type: 'spki', format: 'pem' })).toBe(pem.publicKey)
    const der = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'der' } })
    expect(Buffer.isBuffer(der.publicKey) && Buffer.isBuffer(der.privateKey)).toBe(true)
    expect(nodeCrypto.createPrivateKey({ key: der.privateKey, format: 'der', type: 'pkcs8' }).asymmetricKeyType).toBe('ed25519')
    const mixed = crypto.generateKeyPairSync('x25519', { publicKeyEncoding: { format: 'jwk' } })
    expect(mixed.publicKey).toMatchObject({ kty: 'OKP', crv: 'X25519' })
    expect(mixed.privateKey).toBeInstanceOf(crypto.KeyObject)
    const encrypted = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, publicKeyEncoding: { type: 'pkcs1', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'top secret' } })
    expect(encrypted.privateKey).toMatch(/^-----BEGIN ENCRYPTED PRIVATE KEY-----\n/)
    expect(nodeCrypto.createPublicKey({ key: encrypted.privateKey, passphrase: 'top secret' }).export({ type: 'pkcs1', format: 'pem' })).toBe(encrypted.publicKey)
  }, 60_000)

  it('generates asynchronously: generateKeyPair(type, options, callback)', async () => {
    const generate = (type, options) => new Promise((resolve, reject) => {
      const callback = (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey }))
      const result = options ? crypto.generateKeyPair(type, options, callback) : crypto.generateKeyPair(type, callback)
      expect(result).toBeUndefined()
    })
    // RSA comes from Web Crypto when there is one (as in a webview): a 3072-bit key in well under a BigInt second
    const rsa = await generate('rsa', { modulusLength: 3072 })
    expect(rsa.privateKey.asymmetricKeyDetails).toEqual({ modulusLength: 3072, publicExponent: 65537n })
    expect(nodeCrypto.verify('sha256', message, toNode(rsa).publicKey, crypto.sign('sha256', message, rsa.privateKey))).toBe(true)
    const pss = await generate('rsa-pss', { modulusLength: 1024, hashAlgorithm: 'sha256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
    expect(nodeCrypto.createPrivateKey(pss.privateKey).asymmetricKeyDetails).toMatchObject({ hashAlgorithm: 'sha256', mgf1HashAlgorithm: 'sha256', saltLength: 32 })
    // an exponent Web Crypto may refuse still works (BigInt fallback)
    const odd = await generate('rsa', { modulusLength: 1024, publicExponent: 5 })
    expect(toNode(odd).publicKey.asymmetricKeyDetails).toEqual({ modulusLength: 1024, publicExponent: 5n })
    const ed = await generate('ed25519')
    expect(nodeCrypto.verify(null, message, toNode(ed).publicKey, crypto.sign(null, message, ed.privateKey))).toBe(true)
    const ec = await generate('ec', { namedCurve: 'secp256k1' })
    expect(ec.publicKey.asymmetricKeyDetails).toEqual({ namedCurve: 'secp256k1' })
    const promisified = await crypto.generateKeyPair[Symbol.for('nodejs.util.promisify.custom')]('x448')
    expect([promisified.publicKey.type, promisified.privateKey.type]).toEqual(['public', 'private'])
    // invalid arguments throw at once, like Node
    expect(() => crypto.generateKeyPair('rsa', {}, () => {})).toThrow(code('ERR_INVALID_ARG_TYPE'))
    expect(() => crypto.generateKeyPair('ed25519', {})).toThrow(code('ERR_INVALID_ARG_TYPE'))
  }, 60_000)

  it('generates secret keys: generateKey(Sync)', async () => {
    expect(crypto.generateKeySync('hmac', { length: 123 }).symmetricKeySize).toBe(nodeCrypto.generateKeySync('hmac', { length: 123 }).symmetricKeySize)
    for (const length of [128, 192, 256]) {
      const key = crypto.generateKeySync('aes', { length })
      expect([key.type, key.symmetricKeySize]).toEqual(['secret', length / 8])
      crypto.createCipheriv(`aes-${length}-gcm`, key, Buffer.alloc(12)).final()
    }
    expect(crypto.generateKeySync('aes', { length: 256 }).equals(crypto.generateKeySync('aes', { length: 256 }))).toBe(false)
    const key = await new Promise((resolve, reject) => crypto.generateKey('hmac', { length: 256 }, (error, result) => (error ? reject(error) : resolve(result))))
    expect(key.symmetricKeySize).toBe(32)
    for (const [label, fn] of Object.entries({
      'hmac too short': (c) => c.generateKeySync('hmac', { length: 7 }),
      'aes length': (c) => c.generateKeySync('aes', { length: 100 }),
      'type': (c) => c.generateKeySync('des', { length: 192 }),
      'no options': (c) => c.generateKeySync('aes'),
    })) expectSameError(fn, label)
  })

  it('fails like Node', () => {
    const cases = {
      'unknown type': (c) => c.generateKeyPairSync('nope'),
      'type not a string': (c) => c.generateKeyPairSync(5),
      'rsa without options': (c) => c.generateKeyPairSync('rsa'),
      'rsa without modulusLength': (c) => c.generateKeyPairSync('rsa', {}),
      'ec without namedCurve': (c) => c.generateKeyPairSync('ec', {}),
      'unknown curve': (c) => c.generateKeyPairSync('ec', { namedCurve: 'nope' }),
      'secp256r1 is not a name OpenSSL knows': (c) => c.generateKeyPairSync('ec', { namedCurve: 'secp256r1' }),
      'rsa-pss digest': (c) => c.generateKeyPairSync('rsa-pss', { modulusLength: 512, hashAlgorithm: 'nope' }),
      'pkcs1 for ed25519': (c) => c.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'pkcs1', format: 'pem' } }),
      'encoding without format': (c) => c.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki' } }),
      'encoding without type': (c) => c.generateKeyPairSync('ed25519', { privateKeyEncoding: { format: 'pem' } }),
      'cipher without passphrase': (c) => c.generateKeyPairSync('ed25519', { privateKeyEncoding: { format: 'pem', type: 'pkcs8', cipher: 'aes-128-cbc' } }),
      'no callback': (c) => c.generateKeyPair('ed25519', {}),
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
    for (const fn of [(c) => c.generateKeyPairSync('rsa', { modulusLength: 512, publicExponent: 4 }), (c) => c.generateKeyPairSync('rsa', { modulusLength: 256 })]) {
      expect(thrown(() => fn(crypto)).message).toBe(thrown(() => fn(nodeCrypto)).message)
    }
  })
})

describe('crypto: createECDH, diffieHellman, createDiffieHellman / getDiffieHellman', () => {
  it('agrees with Node on ECDH secrets and on point formats', () => {
    for (const curve of ['prime256v1', 'secp384r1', 'secp521r1', 'secp256k1']) {
      const mine = crypto.createECDH(curve)
      const theirs = nodeCrypto.createECDH(curve)
      const myPublic = mine.generateKeys()
      const theirPublic = theirs.generateKeys()
      expect(Buffer.isBuffer(myPublic)).toBe(true)
      expect(hex(mine.computeSecret(theirPublic)), curve).toBe(hex(theirs.computeSecret(myPublic)))
      expect(mine.computeSecret(theirPublic.toString('base64'), 'base64', 'hex'), curve).toBe(theirs.computeSecret(myPublic, null, 'hex'))
      for (const format of ['compressed', 'uncompressed', 'hybrid']) {
        expect(mine.getPublicKey('hex', format), `${curve} ${format}`).toBe(nodeCrypto.ECDH.convertKey(myPublic, curve, undefined, 'hex', format))
        expect(crypto.ECDH.convertKey(theirs.getPublicKey(null, format), curve, undefined, 'hex', 'uncompressed'), `${curve} ${format}`).toBe(hex(theirPublic))
        expect(crypto.ECDH.convertKey(theirs.getPublicKey('base64', format), curve, 'base64', 'base64', 'compressed'), `${curve} ${format}`).toBe(theirs.getPublicKey('base64', 'compressed'))
        expect(hex(mine.computeSecret(theirs.getPublicKey(null, format))), `${curve} ${format}`).toBe(hex(theirs.computeSecret(myPublic)))
      }
      const copy = crypto.createECDH(curve)
      expect(copy.setPrivateKey(theirs.getPrivateKey())).toBe(copy)
      expect([copy.getPublicKey('hex'), copy.getPrivateKey('hex')], curve).toEqual([theirs.getPublicKey('hex'), theirs.getPrivateKey('hex')])
      expect(typeof mine.generateKeys('hex', 'compressed')).toBe('string')
    }
    const small = crypto.createECDH('prime256v1')
    small.setPrivateKey(Buffer.from([5]))
    const reference = nodeCrypto.createECDH('prime256v1')
    reference.setPrivateKey(NodeBuffer.from([5]))
    expect([small.getPrivateKey('hex'), small.getPublicKey('hex')]).toEqual([reference.getPrivateKey('hex'), reference.getPublicKey('hex')])
    const cases = {
      'unknown curve': (c) => c.createECDH('nope'),
      'P-256 is not an ECDH curve name': (c) => c.createECDH('P-256'),
      'no keys': (c) => c.createECDH('prime256v1').getPublicKey(),
      'no private key': (c) => c.createECDH('prime256v1').getPrivateKey(),
      'computeSecret() without keys': (c) => c.createECDH('prime256v1').computeSecret(reference.getPublicKey()),
      'a point off the curve': (c) => c.createECDH('prime256v1').setPrivateKey(NodeBuffer.from([5])).computeSecret(NodeBuffer.alloc(65, 4)),
      'a short point': (c) => c.createECDH('prime256v1').setPrivateKey(NodeBuffer.from([5])).computeSecret(NodeBuffer.alloc(5, 4)),
      'format': (c) => c.createECDH('prime256v1').setPrivateKey(NodeBuffer.from([5])).getPublicKey('hex', 'nope'),
      'private key 0': (c) => c.createECDH('prime256v1').setPrivateKey(NodeBuffer.alloc(32)),
      'private key above the order': (c) => c.createECDH('prime256v1').setPrivateKey(NodeBuffer.alloc(32, 255)),
      'convertKey curve': (c) => c.ECDH.convertKey(NodeBuffer.alloc(33, 2), 'nope'),
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
  })

  it('derives the secrets Node derives: diffieHellman({ privateKey, publicKey })', async () => {
    for (const name of ['P-256', 'P-384', 'P-521', 'secp256k1', 'x25519', 'x448']) {
      const mine = name.startsWith('x') ? crypto.generateKeyPairSync(name) : crypto.generateKeyPairSync('ec', { namedCurve: name })
      const node = NODE_KEYS[name]
      const secret = crypto.diffieHellman({ privateKey: mine.privateKey, publicKey: imported(name).publicKey })
      expect(Buffer.isBuffer(secret)).toBe(true)
      expect(hex(secret), name).toBe(hex(nodeCrypto.diffieHellman({ privateKey: node.privateKey, publicKey: toNode(mine).publicKey })))
      // a private key stands for its public half
      expect(hex(crypto.diffieHellman({ privateKey: mine.privateKey, publicKey: imported(name).privateKey })), name).toBe(hex(secret))
    }
    // RFC 7748, section 6.1
    const jwk = (bytes) => NodeBuffer.from(bytes, 'hex').toString('base64url')
    const alice = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: jwk('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a'), x: jwk('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a') }, format: 'jwk' })
    const bob = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: jwk('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f') }, format: 'jwk' })
    expect(crypto.diffieHellman({ privateKey: alice, publicKey: bob }).toString('hex')).toBe('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742')
    expect((await new Promise((resolve, reject) => crypto.diffieHellman({ privateKey: alice, publicKey: bob }, (error, secret) => (error ? reject(error) : resolve(secret))))).toString('hex'))
      .toBe('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742')

    const keys = (c, name) => (c === crypto ? imported(name) : NODE_KEYS[name])
    const cases = {
      'two curves': (c) => c.diffieHellman({ privateKey: keys(c, 'P-256').privateKey, publicKey: keys(c, 'P-384').publicKey }),
      'two key types': (c) => c.diffieHellman({ privateKey: keys(c, 'P-256').privateKey, publicKey: keys(c, 'x25519').publicKey }),
      'ed25519': (c) => c.diffieHellman({ privateKey: keys(c, 'ed25519').privateKey, publicKey: keys(c, 'ed25519').publicKey }),
      'rsa': (c) => c.diffieHellman({ privateKey: keys(c, 'rsa').privateKey, publicKey: keys(c, 'rsa').publicKey }),
      'no options': (c) => c.diffieHellman(),
      'no public key': (c) => c.diffieHellman({ privateKey: keys(c, 'P-256').privateKey }),
      'a public key as the private key': (c) => c.diffieHellman({ privateKey: keys(c, 'P-256').publicKey, publicKey: keys(c, 'P-256').publicKey }),
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
  })

  it('has the MODP groups of Node and agrees on the secrets', () => {
    for (const name of ['modp1', 'modp2', 'modp5', 'modp14', 'modp15', 'modp16', 'modp17', 'modp18']) {
      const mine = crypto.getDiffieHellman(name)
      const theirs = nodeCrypto.getDiffieHellman(name)
      expect(mine.getPrime('hex'), name).toBe(theirs.getPrime('hex'))
      expect(mine.getGenerator('hex'), name).toBe(theirs.getGenerator('hex'))
      expect([mine.verifyError, Object.keys(mine)], name).toEqual([theirs.verifyError, Object.keys(theirs)])
      if (name === 'modp17' || name === 'modp18') continue // slow in Node too
      const myPublic = mine.generateKeys()
      const theirPublic = theirs.generateKeys()
      expect(Buffer.isBuffer(myPublic)).toBe(true)
      // OpenSSL's short exponents for the large groups (225 bits for modp14): the same sizes here
      expect(Math.abs(mine.getPrivateKey().length - theirs.getPrivateKey().length), name).toBeLessThanOrEqual(2)
      expect(hex(mine.computeSecret(theirPublic)), name).toBe(hex(theirs.computeSecret(myPublic)))
      expect(mine.computeSecret(theirPublic.toString('hex'), 'hex', 'base64'), name).toBe(theirs.computeSecret(myPublic).toString('base64'))
    }
    expect(crypto.createDiffieHellmanGroup).toBe(crypto.getDiffieHellman)
    expect(crypto.getDiffieHellman('modp14')).toBeInstanceOf(crypto.DiffieHellmanGroup)
    expect(crypto.getDiffieHellman('modp14').setPrivateKey).toBeUndefined()
    expectSameError((c) => c.getDiffieHellman('nope'), 'unknown group')
  })

  it('does Diffie-Hellman with a given prime and generator', () => {
    const prime = nodeCrypto.getDiffieHellman('modp2').getPrime()
    for (const [mine, theirs] of [
      [crypto.createDiffieHellman(prime.toString('hex'), 'hex', 5), nodeCrypto.createDiffieHellman(prime, 5)],
      [crypto.createDiffieHellman(prime), nodeCrypto.createDiffieHellman(prime.toString('base64'), 'base64')],
      [crypto.createDiffieHellman(prime, Buffer.from([3])), nodeCrypto.createDiffieHellman(prime, NodeBuffer.from([3]))],
      [crypto.createDiffieHellman(prime.toString('base64'), 'base64', '05', 'hex'), nodeCrypto.createDiffieHellman(prime, 5)],
    ]) {
      expect(mine).toBeInstanceOf(crypto.DiffieHellman)
      expect([mine.getPrime('hex'), mine.getGenerator('hex')]).toEqual([theirs.getPrime('hex'), theirs.getGenerator('hex')])
      const myPublic = mine.generateKeys('hex')
      const theirPublic = theirs.generateKeys()
      expect(mine.getPublicKey('hex')).toBe(myPublic)
      expect(mine.computeSecret(theirPublic, null, 'hex')).toBe(theirs.computeSecret(myPublic, 'hex', 'hex'))
      expect(mine.verifyError).toBe(theirs.verifyError)
    }
    // the same private key gives the same public key; the secret is padded to the prime's length
    const mine = crypto.createDiffieHellman(prime)
    const theirs = nodeCrypto.createDiffieHellman(prime)
    theirs.generateKeys()
    expect(mine.setPrivateKey(theirs.getPrivateKey())).toBe(mine)
    expect(mine.generateKeys('hex')).toBe(theirs.getPublicKey('hex'))
    expect(mine.getPrivateKey('hex')).toBe(theirs.getPrivateKey('hex'))
    const tiny = crypto.createDiffieHellman(prime)
    tiny.setPrivateKey(Buffer.from([1]))
    tiny.generateKeys()
    expect(hex(tiny.getPublicKey())).toBe('02')
    expect(tiny.computeSecret(Buffer.from([2]))).toHaveLength(128)
    // a modulus that is not prime is reported by verifyError
    const composite = NodeBuffer.from((BigInt(`0x${prime.toString('hex')}`) + 2n).toString(16), 'hex')
    expect(crypto.createDiffieHellman(composite).verifyError).toBe(nodeCrypto.createDiffieHellman(composite).verifyError)
    expect(crypto.createDiffieHellman(composite).verifyError & crypto.constants.DH_CHECK_P_NOT_PRIME).toBe(crypto.constants.DH_CHECK_P_NOT_PRIME)
    const cases = {
      'no arguments': (c) => c.createDiffieHellman(),
      'generator 1': (c) => c.createDiffieHellman(prime, 1),
      'a prime size under 512 bits': (c) => c.createDiffieHellman(64),
      'no public key yet': (c) => c.createDiffieHellman(prime).getPublicKey(),
    }
    for (const [label, fn] of Object.entries(cases)) expectSameError(fn, label)
    expect(() => crypto.createDiffieHellman(prime).computeSecret(Buffer.from([2]))).toThrow(code('ERR_CRYPTO_INVALID_STATE'))
  })

  it('generates a safe prime for createDiffieHellman(primeLength)', () => {
    const mine = crypto.createDiffieHellman(512)
    const prime = BigInt(`0x${mine.getPrime('hex')}`)
    expect(prime.toString(2)).toHaveLength(512)
    expect(nodeCrypto.checkPrimeSync(prime) && nodeCrypto.checkPrimeSync((prime - 1n) / 2n)).toBe(true)
    expect(mine.verifyError).toBe(0)
    const theirs = nodeCrypto.createDiffieHellman(NodeBuffer.from(mine.getPrime()), NodeBuffer.from(mine.getGenerator()))
    const myPublic = mine.generateKeys()
    expect(hex(mine.computeSecret(theirs.generateKeys()))).toBe(hex(theirs.computeSecret(myPublic)))
  }, 60_000)
})

describe('crypto: checkPrime(Sync), generatePrime(Sync)', () => {
  it('tests primes like Node', async () => {
    const primes = [2n, 3n, 5n, 65537n, 2n ** 61n - 1n, 2n ** 127n - 1n, 2n ** 521n - 1n]
    const composites = [0n, 1n, 4n, 561n, 3215031751n, 2n ** 127n, (2n ** 61n - 1n) * (2n ** 89n - 1n)]
    for (const value of [...primes, ...composites]) {
      expect(crypto.checkPrimeSync(value), String(value)).toBe(nodeCrypto.checkPrimeSync(value))
      expect(crypto.checkPrimeSync(value, { checks: 3 }), String(value)).toBe(primes.includes(value))
    }
    expect(crypto.checkPrimeSync(Buffer.from([1, 0, 1]))).toBe(true)
    expect(crypto.checkPrimeSync(new Uint8Array([0, 7]).buffer)).toBe(true)
    expect(crypto.checkPrimeSync(Buffer.alloc(0))).toBe(false)
    expect(crypto.checkPrimeSync(nodeCrypto.generatePrimeSync(512))).toBe(true)
    expect(await new Promise((resolve, reject) => crypto.checkPrime(7n, (error, result) => (error ? reject(error) : resolve(result))))).toBe(true)
    expect(await new Promise((resolve, reject) => crypto.checkPrime(Buffer.from([9]), { checks: 2 }, (error, result) => (error ? reject(error) : resolve(result))))).toBe(false)
    for (const [label, fn] of Object.entries({
      'a negative bigint': (c) => c.checkPrimeSync(-7n),
      'a number': (c) => c.checkPrimeSync(7),
      'checks not a number': (c) => c.checkPrimeSync(7n, { checks: 'x' }),
    })) expectSameError(fn, label)
  })

  it('generates primes Node accepts', async () => {
    for (const size of [2, 3, 8, 9, 16, 31, 64, 256, 512]) {
      const prime = crypto.generatePrimeSync(size, { bigint: true })
      expect(prime.toString(2), `${size} bits`).toHaveLength(size)
      expect(nodeCrypto.checkPrimeSync(prime), `${size} bits: ${prime}`).toBe(true)
      const buffer = crypto.generatePrimeSync(size)
      expect(buffer).toBeInstanceOf(ArrayBuffer)
      expect(buffer.byteLength).toBe(nodeCrypto.generatePrimeSync(size).byteLength)
      expect(nodeCrypto.checkPrimeSync(buffer)).toBe(true)
    }
    for (const size of [3, 8, 32, 128]) {
      const prime = crypto.generatePrimeSync(size, { safe: true, bigint: true })
      expect(prime.toString(2)).toHaveLength(size)
      expect(nodeCrypto.checkPrimeSync(prime) && nodeCrypto.checkPrimeSync((prime - 1n) / 2n), `safe ${prime}`).toBe(true)
    }
    expect(crypto.generatePrimeSync(32, { add: 12n, rem: 5n, bigint: true }) % 12n).toBe(5n)
    expect(crypto.generatePrimeSync(32, { add: 12n, bigint: true }) % 12n).toBe(1n)
    expect(crypto.generatePrimeSync(32, { add: Buffer.from([12]), rem: Buffer.from([7]), bigint: true }) % 12n).toBe(7n)
    expect(crypto.generatePrimeSync(32, { add: 8n, safe: true, bigint: true }) % 8n).toBe(3n)
    const prime = await new Promise((resolve, reject) => crypto.generatePrime(64, { bigint: true }, (error, result) => (error ? reject(error) : resolve(result))))
    expect(nodeCrypto.checkPrimeSync(prime)).toBe(true)
    expect(await new Promise((resolve, reject) => crypto.generatePrime(24, (error, result) => (error ? reject(error) : resolve(result))))).toBeInstanceOf(ArrayBuffer)
    for (const [label, fn] of Object.entries({
      'size 0': (c) => c.generatePrimeSync(0),
      'size not a number': (c) => c.generatePrimeSync('8'),
      'add larger than the size': (c) => c.generatePrimeSync(8, { add: 1000n }),
      'rem above add': (c) => c.generatePrimeSync(8, { add: 7n, rem: 9n }),
      'add not a bigint': (c) => c.generatePrimeSync(8, { add: 7 }),
    })) expectSameError(fn, label)
    // where OpenSSL would search forever (no prime is 3 modulo 12), this throws
    expect(() => crypto.generatePrimeSync(32, { add: 12n, rem: 3n })).toThrow(RangeError)
  }, 60_000)
})
