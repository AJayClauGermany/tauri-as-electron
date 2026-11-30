import { describe, expect, it } from 'vitest'
import buffer, { Buffer, isUtf8, isAscii, constants } from '../src/node/buffer.js'
import { encode, decode } from '../src/internal/serialize.js'

describe('buffer', () => {
  it('is a Uint8Array subclass with Node\'s encodings', () => {
    const b = Buffer.from('héllo')
    expect(b).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(b)).toBe(true)
    expect(b.toString('hex')).toBe('68c3a96c6c6f')
    expect(Buffer.from('aGk=', 'base64').toString()).toBe('hi')
    expect(Buffer.concat([Buffer.from('a'), Buffer.from('b')]).toString('latin1')).toBe('ab')
    expect(buffer.Buffer).toBe(Buffer)
    expect(constants.MAX_LENGTH).toBeGreaterThan(0)
    expect(isUtf8(Buffer.from([0xc3, 0xa9]))).toBe(true)
    expect(isUtf8(Buffer.from([0xff]))).toBe(false)
    expect(isAscii(Buffer.from('abc'))).toBe(true)
  })

  it('crosses IPC as bytes, like in Electron', () => {
    const out = decode(JSON.parse(JSON.stringify(encode([Buffer.from('xy')]))))
    expect(out[0]).toBeInstanceOf(Uint8Array)
    expect([...out[0]]).toEqual([0x78, 0x79])
  })
})

describe('Buffer: where the buffer package differed from Node', () => {
  it('decodes invalid UTF-8 like Node, for every range form', async () => {
    const { Buffer: Shim } = await import('../src/node/buffer.js')
    const { Buffer: NodeBuffer } = await import('node:buffer')
    const nodeCrypto = await import('node:crypto')
    for (let i = 0; i < 500; i++) {
      const bytes = nodeCrypto.randomBytes(1 + (i % 40))
      const shim = Shim.from(bytes)
      expect(shim.toString()).toBe(bytes.toString())
      expect(shim.toString('utf8', 1, bytes.length - 1)).toBe(bytes.toString('utf8', 1, bytes.length - 1))
      expect(shim.toString('UTF-8')).toBe(bytes.toString('utf-8'))
    }
    const bom = [0xef, 0xbb, 0xbf, 0x41]
    expect(Shim.from(bom).toString()).toBe(NodeBuffer.from(bom).toString())
    const text = Shim.from('héllo wörld')
    for (const [start, end] of [[-5, 3], [2, 100], [4, 2], [0, 0], [undefined, 4], [3, undefined]]) {
      expect(text.toString('utf8', start, end)).toBe(NodeBuffer.from('héllo wörld').toString('utf8', start, end))
    }
    expect(Shim.from([0xff, 0xfe]).toString('latin1')).toBe(NodeBuffer.from([0xff, 0xfe]).toString('latin1'))
    expect(Shim.from('abc').toString('hex')).toBe('616263')
  })

  it("has the 'base64url' encoding", async () => {
    const { Buffer: Shim } = await import('../src/node/buffer.js')
    const { Buffer: NodeBuffer } = await import('node:buffer')
    const bytes = [0xfb, 0xff, 0xfe, 0x3e, 0x3f, 0x00, 0x01]
    expect(Shim.from(bytes).toString('base64url')).toBe(NodeBuffer.from(bytes).toString('base64url'))
    expect([...Shim.from('-_-_', 'base64url')]).toEqual([...NodeBuffer.from('-_-_', 'base64url')])
    expect([...Shim.from(NodeBuffer.from(bytes).toString('base64url'), 'base64url')]).toEqual(bytes)
    expect(Shim.isEncoding('base64url')).toBe(true)
    expect(Shim.isEncoding('BASE64URL')).toBe(true)
    expect(Shim.isEncoding('nope')).toBe(false)
    expect(Shim.byteLength('-_-_', 'base64url')).toBe(NodeBuffer.byteLength('-_-_', 'base64url'))
    const target = Shim.alloc(3)
    expect(target.write('-_-_', 'base64url')).toBe(3)
    expect([...target]).toEqual([...NodeBuffer.from('-_-_', 'base64url')])
  })
})
