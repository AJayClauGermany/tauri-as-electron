import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import nodeCrypto from 'node:crypto'
import nodeFs from 'node:fs'
import nodeHttp from 'node:http'
import nodeHttps from 'node:https'
import nodeNet from 'node:net'
import os from 'node:os'
import nodePath from 'node:path'
import { createRequire } from 'node:module'
import RealWebSocket, { WebSocketServer as RealWebSocketServer, Receiver as RealReceiver, Sender as RealSender, createWebSocketStream as realCreateWebSocketStream } from 'ws'
import { CA, CERT, KEY } from '../../../apps/kitchen-sink/src/fixtures/tls-test-cert.js'

// Wave D: the `ws` package on tauri-electron's net / tls / http shims
// (src/native/ws.js), tested against the real `ws` in both directions.
//
// Rust's socket table (crates/tauri-plugin-electron/src/node_net.rs) is played
// by real Node sockets here: the same commands and events as in net.test.js,
// but on the loopback interface, so the real package can be the other end.
const state = vi.hoisted(() => ({ features: ['node-net', 'node-tls'], calls: [], inTauri: true }))

vi.mock('../src/internal/runtime.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    get inTauri() {
      return state.inTauri
    },
  }
})
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal()),
  Channel: class {
    constructor() {
      this.onmessage = null
    }
  },
}))
// The http client shim sends through tauri-plugin-http (reqwest); Node's fetch stands in for it.
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (url, init) => globalThis.fetch(url, init) }))
vi.mock('../src/internal/native.js', async (importOriginal) => {
  const actual = await importOriginal()
  const net = await import('node:net')
  const tls = await import('node:tls')
  const sockets = new Map()
  const servers = new Map()
  let nextId = 1
  const failure = (error, extra = {}) => ({ code: error.code ?? 'EIO', errno: error.errno, syscall: error.syscall, message: error.message, ...extra })
  const addresses = (socket) => ({
    localAddress: socket.localAddress, localPort: socket.localPort, localFamily: socket.localFamily,
    remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, remoteFamily: socket.remoteFamily,
  })
  /** Forward a real socket's data / end / error as the events Rust sends. */
  const adopt = (socket, emit) => {
    const id = nextId++
    sockets.set(id, socket)
    socket.on('data', (chunk) => emit(id, { type: 'data', data: chunk.toString('base64') }))
    socket.on('end', () => emit(id, { type: 'end' }))
    socket.on('error', (error) => emit(id, { type: 'error', error: failure(error) }))
    socket.on('close', () => sockets.delete(id))
    return id
  }
  return {
    ...actual,
    hasFeature: (name) => state.features.includes(name),
    native(command, args) {
      state.calls.push({ command, args })
      if (state.refuse?.(command, args)) return Promise.reject(state.refuse(command, args))
      switch (command) {
        case 'net_connect':
          return new Promise((resolve, reject) => {
            const { host, port, path, tls: secure } = args.options
            const target = path ? { path } : { host: host ?? 'localhost', port }
            const options = { ...target, allowHalfOpen: true }
            const socket = secure
              ? tls.connect({ ...options, servername: secure.servername, ca: secure.ca.length ? secure.ca : undefined, rejectUnauthorized: secure.rejectUnauthorized })
              : net.connect(options)
            const onError = (error) => reject(failure(error, { syscall: 'connect', address: host, port }))
            socket.once('error', onError)
            socket.once(secure ? 'secureConnect' : 'connect', () => {
              socket.removeListener('error', onError)
              const id = adopt(socket, (_, event) => args.onEvent.onmessage(event))
              resolve({ id, ...addresses(socket), ...(secure ? { authorized: socket.authorized, authorizationError: socket.authorizationError ?? null, protocol: socket.getProtocol(), servername: secure.servername } : {}) })
            })
          })
        case 'net_listen':
          return new Promise((resolve, reject) => {
            const { host, port, tls: secure } = args.options
            const onConnection = (socket) => {
              const id = adopt(socket, (socketId, event) => args.onEvent.onmessage({ ...event, socket: socketId }))
              args.onEvent.onmessage({ type: 'connection', socket: id, ...addresses(socket), ...(secure ? { authorized: false, protocol: socket.getProtocol() } : {}) })
            }
            const server = secure
              ? tls.createServer({ allowHalfOpen: true, key: secure.key, cert: secure.cert }, onConnection)
              : net.createServer({ allowHalfOpen: true }, onConnection)
            server.once('error', (error) => reject(failure(error, { syscall: 'listen', address: host, port })))
            server.listen(port ?? 0, host ?? '127.0.0.1', () => {
              const id = nextId++
              servers.set(id, server)
              const { address, family, port: bound } = server.address()
              resolve({ id, address, family, port: bound })
            })
          })
        case 'net_write':
          return new Promise((resolve, reject) => {
            const socket = sockets.get(args.id)
            if (!socket) return reject({ code: 'EPIPE', syscall: 'write', message: 'write EPIPE' })
            socket.write(Buffer.from(args.data, 'base64'), (error) => (error ? reject(failure(error, { syscall: 'write' })) : resolve(null)))
          })
        case 'net_end':
          return new Promise((resolve) => {
            const socket = sockets.get(args.id)
            if (!socket || socket.writableEnded) return resolve(null)
            socket.end(() => resolve(null))
          })
        case 'net_destroy': {
          const server = servers.get(args.id)
          if (server) {
            servers.delete(args.id)
            return new Promise((resolve) => server.close(() => resolve(null)) && server.closeIdleConnections?.())
          }
          sockets.get(args.id)?.destroy()
          sockets.delete(args.id)
          return Promise.resolve(null)
        }
        case 'net_pause': {
          const socket = sockets.get(args.id)
          if (socket) args.paused ? socket.pause() : socket.resume()
          return Promise.resolve(null)
        }
        default:
          return Promise.resolve(true)
      }
    },
  }
})

const wsModule = await import('../src/native/ws.js')
const { default: WebSocket, WebSocketServer, createWebSocketStream } = wsModule
const http = (await import('../src/node/http.js')).default
const https = (await import('../src/node/https.js')).default
const net = await import('../src/node/net.js')
const { Buffer: ShimBuffer } = await import('../src/node/buffer.js')
const { NotImplementedError } = await import('../src/internal/runtime.js')
const { Receiver, encodeFrame } = await import('../src/native/ws-frames.js')

const once = (emitter, event) => new Promise((resolve, reject) => {
  emitter.once(event, (...args) => resolve(args))
  if (event !== 'error' && event !== 'close') emitter.once('error', reject)
})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** 'error' and 'close' of a connection that fails to open: ws emits them back to back. */
const failed = (ws) => new Promise((resolve) => {
  let error
  ws.once('error', (failure) => (error = failure))
  ws.once('close', (code, reason) => resolve({ error, code, reason }))
})
const text = (data) => Buffer.from(data).toString()

/** Things to close after each test, whatever happened in it. */
const cleanup = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
beforeEach(() => {
  state.features = ['node-net', 'node-tls']
  state.calls = []
  state.inTauri = true
  state.refuse = null
})

/** A real `ws` server on a free loopback port. */
async function realServer(options = {}) {
  const wss = new RealWebSocketServer({ port: 0, host: '127.0.0.1', ...options })
  await once(wss, 'listening')
  cleanup.push(() => new Promise((resolve) => {
    for (const client of wss.clients) client.terminate()
    wss.close(() => resolve())
  }))
  return { wss, port: wss.address().port, url: `ws://127.0.0.1:${wss.address().port}` }
}

/** The shim's server on a free loopback port. */
async function shimServer(options = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', ...options })
  await once(wss, 'listening')
  cleanup.push(() => new Promise((resolve) => {
    for (const client of wss.clients ?? []) client.terminate()
    wss.close(() => resolve())
  }))
  return { wss, port: wss.address().port, url: `ws://127.0.0.1:${wss.address().port}` }
}

/** Open a client (the shim's or the real one) and wait for 'open'. */
async function open(Client, ...args) {
  const ws = new Client(...args)
  cleanup.push(() => ws.terminate())
  await once(ws, 'open')
  return ws
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/**
 * A TCP server that answers the opening handshake by hand and then lets the
 * test write raw bytes: `onUpgraded(socket, response, requestHead)`. What the
 * client sends afterwards is decoded by the real ws Receiver (`socket.frames`).
 */
async function rawServer(onUpgraded) {
  const port = await tcpServer((socket) => {
    let buffered = Buffer.alloc(0)
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk])
      const end = buffered.indexOf('\r\n\r\n')
      if (end === -1) return
      socket.removeListener('data', onData)
      const head = buffered.subarray(0, end).toString()
      const key = /^sec-websocket-key: (.*)$/im.exec(head)[1].trim()
      const accept = nodeCrypto.createHash('sha1').update(key + GUID).digest('base64')
      socket.frames = new RealReceiver({ isServer: true })
      socket.pipe(socket.frames)
      onUpgraded(socket, `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`, head)
    }
    socket.on('data', onData)
  })
  return `ws://127.0.0.1:${port}`
}

/** A plain TCP server on a free loopback port, closed (with its connections) after the test. */
async function tcpServer(onConnection) {
  const sockets = new Set()
  const server = nodeNet.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    onConnection(socket)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy()
    server.close(() => resolve())
  }))
  return server.address().port
}

/** An unmasked frame as a server sends it, built by the real ws Sender. */
const serverFrame = (data, options = {}) => Buffer.concat(RealSender.frame(Buffer.from(data), { fin: true, opcode: 1, mask: false, readOnly: false, rsv1: false, ...options }))

describe('the shim client against a real ws server', () => {
  it('opens, exchanges text and binary messages, and reports the upgrade', async () => {
    const { wss, url } = await realServer()
    wss.on('connection', (socket) => socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary })))
    const ws = new WebSocket(`${url}/echo?x=1`)
    cleanup.push(() => ws.terminate())
    expect(ws.readyState).toBe(WebSocket.CONNECTING)
    expect(() => ws.send('too early')).toThrow('WebSocket is not open: readyState 0 (CONNECTING)')
    expect(() => ws.ping()).toThrow('WebSocket is not open: readyState 0 (CONNECTING)')
    const [response] = await once(ws, 'upgrade')
    expect(response.statusCode).toBe(101)
    expect(response.headers.upgrade).toBe('websocket')
    expect(ws.readyState).toBe(ws.OPEN)
    expect(ws.url).toBe(`${url}/echo?x=1`)
    expect(ws.protocol).toBe('')
    expect(ws.extensions).toBe('')
    expect([WebSocket.CONNECTING, WebSocket.OPEN, WebSocket.CLOSING, WebSocket.CLOSED, ws.CLOSED]).toEqual([0, 1, 2, 3, 3])

    ws.send('héllo wörld')
    let [data, isBinary] = await once(ws, 'message')
    expect(ShimBuffer.isBuffer(data)).toBe(true)
    expect(isBinary).toBe(false)
    expect(data.toString()).toBe('héllo wörld')

    ws.send(new Uint8Array([1, 2, 3, 254]))
    ;[data, isBinary] = await once(ws, 'message')
    expect(isBinary).toBe(true)
    expect([...data]).toEqual([1, 2, 3, 254])
  })

  it('sends every kind of data ws accepts, with options and callbacks', async () => {
    const { wss, url } = await realServer()
    const received = []
    wss.on('connection', (socket) => socket.on('message', (data, isBinary) => received.push([isBinary, data.toString('latin1')])))
    const ws = await open(WebSocket, url)
    const sent = (...args) => new Promise((resolve, reject) => ws.send(...args, (error) => (error ? reject(error) : resolve())))
    await sent('text')
    await sent(Buffer.from('node buffer'))
    await sent(new Uint8Array([104, 105]).buffer)
    await sent(new DataView(new Uint8Array([0, 111, 107, 0]).buffer, 1, 2))
    await sent(new Uint16Array([0x6261]))
    await sent(new Blob(['blob ', 'parts']))
    await sent(42)
    await sent('as binary', { binary: true })
    await sent(Buffer.from('as text'), { binary: false })
    await sent('compress is ignored', { compress: true })
    await sent('')
    // A Blob is read asynchronously, yet nothing overtakes it.
    ws.send(new Blob(['first']))
    await sent('second')
    while (received.length < 13) await sleep(5)
    expect(received).toEqual([
      [false, 'text'], [true, 'node buffer'], [true, 'hi'], [true, 'ok'], [true, 'ab'], [true, 'blob parts'], [false, '42'],
      [true, 'as binary'], [false, 'as text'], [false, 'compress is ignored'], [false, ''], [true, 'first'], [false, 'second'],
    ])
  })

  it('carries large payloads (16-bit and 64-bit lengths) both ways', async () => {
    const { wss, url } = await realServer()
    wss.on('connection', (socket) => socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary })))
    const ws = await open(WebSocket, url)
    for (const size of [125, 126, 65535, 65536, 300 * 1024]) {
      const payload = nodeCrypto.randomBytes(size)
      ws.send(payload)
      const [data, isBinary] = await once(ws, 'message')
      expect(isBinary).toBe(true)
      expect(data.length).toBe(size)
      expect(Buffer.compare(Buffer.from(data), payload)).toBe(0)
    }
    const long = 'ä€😀'.repeat(20000)
    ws.send(long)
    const [data] = await once(ws, 'message')
    expect(data.toString()).toBe(long)
  })

  it('sends and reassembles fragmented messages', async () => {
    const { wss, url } = await realServer()
    const serverSaw = []
    wss.on('connection', (socket) => {
      socket.on('message', (data, isBinary) => serverSaw.push([data.toString(), isBinary]))
      socket.send('frag', { fin: false })
      socket.send('men', { fin: false })
      socket.ping('between fragments')
      socket.send('ted', { fin: true })
      socket.send(Buffer.from([1, 2]), { fin: false })
      socket.send(Buffer.from([3]), { fin: true })
    })
    const ws = new WebSocket(url)
    cleanup.push(() => ws.terminate())
    const messages = []
    ws.on('message', (data, isBinary) => {
      messages.push([data, isBinary])
      // From the second message on, binary data arrives as its fragments.
      ws.binaryType = 'fragments'
    })
    const [ping] = await once(ws, 'ping')
    expect(ping.toString()).toBe('between fragments')
    while (messages.length < 2) await sleep(5)
    expect(messages[0][0].toString()).toBe('fragmented')
    expect(messages[0][1]).toBe(false)
    expect(messages[1][0].map((part) => [...part])).toEqual([[1, 2], [3]])
    expect(ws.binaryType).toBe('fragments')
    ws.binaryType = 'nonsense'
    expect(ws.binaryType).toBe('fragments')

    ws.send('Hel', { fin: false })
    ws.send('lo ', { fin: false })
    ws.send('world', { fin: true })
    ws.send('whole')
    while (serverSaw.length < 2) await sleep(5)
    expect(serverSaw).toEqual([['Hello world', false], ['whole', false]])
  })

  it('delivers binary messages as ArrayBuffer or Blob when asked', async () => {
    const { wss, url } = await realServer()
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(data, { binary: true })))
    const ws = await open(WebSocket, url)
    ws.binaryType = 'arraybuffer'
    ws.send(Buffer.from([9, 8, 7]))
    let [data] = await once(ws, 'message')
    expect(data).toBeInstanceOf(ArrayBuffer)
    expect([...new Uint8Array(data)]).toEqual([9, 8, 7])
    ws.binaryType = 'blob'
    ws.send(Buffer.from('blob'))
    ;[data] = await once(ws, 'message')
    expect(data).toBeInstanceOf(Blob)
    expect(await data.text()).toBe('blob')
  })

  it('pings, pongs, and answers the server\'s pings by itself', async () => {
    const { wss, url } = await realServer()
    const serverPings = []
    const serverPongs = []
    wss.on('connection', (socket) => {
      socket.on('ping', (data) => serverPings.push(data.toString()))
      socket.on('pong', (data) => serverPongs.push(data.toString()))
      socket.on('message', () => socket.ping('from server'))
    })
    const ws = await open(WebSocket, url)
    const pinged = new Promise((resolve, reject) => ws.ping('are you there', undefined, (error) => (error ? reject(error) : resolve())))
    const [pong] = await once(ws, 'pong')
    await pinged
    expect(pong.toString()).toBe('are you there')
    expect(serverPings).toEqual(['are you there'])

    ws.send('ping me')
    const [ping] = await once(ws, 'ping')
    expect(ping.toString()).toBe('from server')
    while (serverPongs.length < 1) await sleep(5)
    expect(serverPongs).toEqual(['from server'])

    // An unsolicited pong, a ping without data (callback as the first argument), and the size limit.
    ws.pong('unasked')
    await new Promise((resolve) => ws.ping(resolve))
    while (serverPongs.length < 2 || serverPings.length < 2) await sleep(5)
    expect(serverPongs[1]).toBe('unasked')
    expect(serverPings[1]).toBe('')
    expect(() => ws.ping('x'.repeat(126))).toThrow(new RangeError('The data size must not be greater than 125 bytes'))
  })

  it('leaves pings unanswered with autoPong: false', async () => {
    const { wss, url } = await realServer()
    let pongs = 0
    wss.on('connection', (socket) => {
      socket.on('pong', () => pongs++)
      socket.ping('1')
    })
    const ws = new WebSocket(url, { autoPong: false })
    cleanup.push(() => ws.terminate())
    await once(ws, 'ping')
    await sleep(30)
    expect(pongs).toBe(0)
  })

  it('closes with a code and a reason, from either side', async () => {
    const { wss, url } = await realServer()
    const serverCloses = []
    wss.on('connection', (socket) => {
      socket.on('close', (code, reason) => serverCloses.push([code, reason.toString()]))
      socket.on('message', (data) => socket.close(1001, data.toString()))
    })

    const first = await open(WebSocket, url)
    expect(() => first.close(1005)).toThrow(new TypeError('First argument must be a valid error code number'))
    expect(() => first.close(1000, 'x'.repeat(124))).toThrow(new RangeError('The message must not be greater than 123 bytes'))
    first.close(4001, 'bye for now')
    expect(first.readyState).toBe(WebSocket.CLOSING)
    let [code, reason] = await once(first, 'close')
    expect(code).toBe(4001)
    expect(ShimBuffer.isBuffer(reason)).toBe(true)
    expect(reason.toString()).toBe('bye for now')
    expect(first.readyState).toBe(WebSocket.CLOSED)
    // Closed: nothing is sent, callbacks get the error, nothing throws.
    const error = await new Promise((resolve) => first.send('late', resolve))
    expect(error.message).toBe('WebSocket is not open: readyState 3 (CLOSED)')
    expect(first.bufferedAmount).toBe(4)
    first.close()
    first.terminate()

    const second = await open(WebSocket, url)
    second.send('going away')
    ;[code, reason] = await once(second, 'close')
    expect([code, reason.toString()]).toEqual([1001, 'going away'])

    const third = await open(WebSocket, url)
    third.close()
    ;[code, reason] = await once(third, 'close')
    expect([code, reason.length]).toEqual([1005, 0])

    while (serverCloses.length < 3) await sleep(5)
    expect(serverCloses).toEqual([[4001, 'bye for now'], [1001, 'going away'], [1005, '']])
  })

  it('terminates without a closing handshake', async () => {
    const { wss, url } = await realServer()
    const serverClosed = new Promise((resolve) => wss.on('connection', (socket) => socket.on('close', (code) => resolve(code))))
    const ws = await open(WebSocket, url)
    ws.terminate()
    expect(ws.readyState).toBe(WebSocket.CLOSING)
    const [code, reason] = await once(ws, 'close')
    expect([code, reason.length]).toEqual([1006, 0])
    expect(await serverClosed).toBe(1006)
  })

  it('gives up a connection that is still opening', async () => {
    const { url } = await realServer()
    for (const method of ['close', 'terminate']) {
      const ws = new WebSocket(url)
      ws[method]()
      expect(ws.readyState).toBe(WebSocket.CLOSING)
      const { error: error, code } = await failed(ws)
      expect(error.message).toBe('WebSocket was closed before the connection was established')
      expect(code).toBe(1006)
      expect(ws.readyState).toBe(WebSocket.CLOSED)
    }
  })

  it('negotiates subprotocols', async () => {
    const { url } = await realServer({ handleProtocols: (protocols) => (protocols.has('refuse') ? false : [...protocols].at(-1)) })
    const ws = await open(WebSocket, url, ['chat.v1', 'chat.v2'])
    expect(ws.protocol).toBe('chat.v2')
    const single = await open(WebSocket, url, 'only')
    expect(single.protocol).toBe('only')
    const viaOptions = await open(WebSocket, url, { protocols: ['x', 'y'] })
    expect(viaOptions.protocol).toBe('y')

    const refused = new WebSocket(url, ['refuse'])
    const { error: error } = await failed(refused)
    expect(error.message).toBe('Server sent no subprotocol')

    expect(() => new WebSocket(url, ['a', 'a'])).toThrow(new SyntaxError('An invalid or duplicated subprotocol was specified'))
    expect(() => new WebSocket(url, ['not a token'])).toThrow(SyntaxError)
  })

  it('sends custom headers, Origin and URL credentials', async () => {
    const { wss, url, port } = await realServer()
    const requests = []
    wss.on('connection', (socket, request) => requests.push(request))
    await open(WebSocket, url.replace('ws://', 'ws://us%65r:p%40ss@'), { headers: { 'X-Token': 'secret', Cookie: ['a=1', 'b=2'] }, origin: 'https://app.example' })
    await open(WebSocket, url, { headers: { authorization: 'Bearer abc', host: 'virtual.example' }, protocolVersion: 8, origin: 'https://old.example' })
    while (requests.length < 2) await sleep(5)
    expect(requests[0].headers).toMatchObject({
      'x-token': 'secret', cookie: 'a=1; b=2', origin: 'https://app.example', host: `127.0.0.1:${port}`,
      authorization: `Basic ${Buffer.from('user:p@ss').toString('base64')}`, 'sec-websocket-version': '13', upgrade: 'websocket',
    })
    // No extension is offered: permessage-deflate is not implemented.
    expect(requests[0].headers['sec-websocket-extensions']).toBeUndefined()
    expect(requests[1].headers).toMatchObject({ authorization: 'Bearer abc', host: 'virtual.example', 'sec-websocket-version': '8', 'sec-websocket-origin': 'https://old.example' })
    expect(() => new WebSocket(url, { headers: { 'X-Bad': 'line\r\nbreak' } })).toThrow(/Invalid character in header content/)
    expect(() => new WebSocket(url, { protocolVersion: 12 })).toThrow(new RangeError('Unsupported protocol version: 12 (supported versions: 8, 13)'))
  })

  it('rejects URLs ws rejects and accepts http: URLs and URL objects', async () => {
    const { url } = await realServer()
    expect(() => new WebSocket('not a url')).toThrow(new SyntaxError('Invalid URL: not a url'))
    expect(() => new WebSocket('ftp://example.test')).toThrow(/The URL's protocol must be one of "ws:", "wss:", "http:", "https:", or "ws\+unix:"/)
    expect(() => new WebSocket(`${url}/#fragment`)).toThrow(new SyntaxError('The URL contains a fragment identifier'))
    const viaHttp = await open(WebSocket, url.replace('ws:', 'http:'))
    expect(viaHttp.url).toBe(`${url}/`)
    const viaObject = await open(WebSocket, new URL(`${url}/path`))
    expect(viaObject.url).toBe(`${url}/path`)
  })

  it('hands a refused upgrade to unexpected-response, or fails', async () => {
    const { url } = await realServer({ verifyClient: (info, done) => done(info.req.headers['x-token'] === 'secret', 403, 'No entry for you', { 'X-Why': 'missing token' }) })
    await open(WebSocket, url, { headers: { 'X-Token': 'secret' } })

    const refused = new WebSocket(url)
    const [request, response] = await once(refused, 'unexpected-response')
    expect(response.statusCode).toBe(403)
    expect(response.statusMessage).toBe('Forbidden')
    expect(response.headers['x-why']).toBe('missing token')
    expect(request.method).toBe('GET')
    expect(request.getHeader('upgrade')).toBe('websocket')
    let body = ''
    for await (const chunk of response) body += chunk
    expect(body).toBe('No entry for you')
    // The listener decides what happens next; the socket is still "connecting".
    expect(refused.readyState).toBe(WebSocket.CONNECTING)
    refused.close()
    const { error: error } = await failed(refused)
    expect(error.message).toBe('WebSocket was closed before the connection was established')

    const unheard = new WebSocket(url)
    const { error: failure, code } = await failed(unheard)
    expect(failure.message).toBe('Unexpected server response: 403')
    expect(code).toBe(1006)
  })

  it('follows redirects only when asked, up to maxRedirects', async () => {
    const { wss, url, port } = await realServer()
    const seen = []
    wss.on('connection', (socket, request) => seen.push(request.headers))
    let hops = 0
    const redirector = nodeHttp.createServer((req, res) => {
      hops++
      if (req.url === '/loop') res.writeHead(302, { Location: '/loop' }).end()
      else res.writeHead(307, { Location: `http://localhost:${port}/landed` }).end('moved')
    })
    await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise((resolve) => redirector.close(resolve)))
    const from = `ws://127.0.0.1:${redirector.address().port}`

    const plain = new WebSocket(`${from}/start`, { headers: { Authorization: 'Bearer t', 'X-Keep': '1' } })
    const { error: error } = await failed(plain)
    expect(error.message).toBe('Unexpected server response: 307')

    const followed = new WebSocket(`${from}/start`, { followRedirects: true, headers: { Authorization: 'Bearer t', 'X-Keep': '1' } })
    cleanup.push(() => followed.terminate())
    await once(followed, 'open')
    expect(followed.url).toBe(`ws://localhost:${port}/landed`)
    // Credentials do not follow to another host; other headers do.
    expect(seen[0].authorization).toBeUndefined()
    expect(seen[0]['x-keep']).toBe('1')
    expect(seen[0].host).toBe(`localhost:${port}`)

    // A 'redirect' listener takes over that decision and may change the request.
    const listened = new WebSocket(`${from}/start`, { followRedirects: true, headers: { Authorization: 'Bearer t' } })
    cleanup.push(() => listened.terminate())
    const redirects = []
    listened.on('redirect', (location, request) => {
      redirects.push(location)
      request.setHeader('X-Added', 'on redirect')
    })
    await once(listened, 'open')
    expect(redirects).toEqual([`ws://localhost:${port}/landed`])
    expect(seen[1]).toMatchObject({ authorization: 'Bearer t', 'x-added': 'on redirect' })

    hops = 0
    const looping = new WebSocket(`${from}/loop`, { followRedirects: true, maxRedirects: 3 })
    const { error: tooMany } = await failed(looping)
    expect(tooMany.message).toBe('Maximum redirects exceeded')
    expect(hops).toBe(4)
  })

  it('lets finishRequest complete the handshake request', async () => {
    const { wss, url } = await realServer()
    const headers = new Promise((resolve) => wss.on('connection', (socket, request) => resolve(request.headers)))
    let given
    const ws = new WebSocket(url, {
      // Called from the constructor, with the WebSocket being constructed.
      finishRequest: (request, websocket) => {
        given = websocket
        setTimeout(() => {
          request.setHeader('X-Late', 'signed')
          request.end()
        }, 5)
      },
    })
    cleanup.push(() => ws.terminate())
    await once(ws, 'open')
    expect(given).toBe(ws)
    expect((await headers)['x-late']).toBe('signed')
  })

  it('connects through createConnection and masks with generateMask when given', async () => {
    const { wss, url, port } = await realServer()
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(data.toString())))
    let asked
    const ws = await open(WebSocket, url, {
      createConnection: (options) => {
        asked = options
        return net.connect(options)
      },
      generateMask: (mask) => mask.fill(0x20),
    })
    expect(asked).toMatchObject({ host: '127.0.0.1', port: String(port) })
    ws.send('masked my way')
    expect((await once(ws, 'message'))[0].toString()).toBe('masked my way')
    const frame = Buffer.from(state.calls.filter((call) => call.command === 'net_write').at(-1).args.data, 'base64')
    expect([...frame.subarray(0, 6)]).toEqual([0x81, 0x80 | 13, 0x20, 0x20, 0x20, 0x20])
  })

  it('enforces maxPayload with close code 1009', async () => {
    const { wss, url } = await realServer()
    const serverClosed = new Promise((resolve) => wss.on('connection', (socket) => {
      socket.on('close', (code) => resolve(code))
      socket.send('x'.repeat(16))
      socket.send('x'.repeat(17))
    }))
    const ws = new WebSocket(url, { maxPayload: 16 })
    cleanup.push(() => ws.terminate())
    // Both messages may be parsed from one chunk: listen for everything before waiting.
    const closed = once(ws, 'close')
    const errored = once(ws, 'error')
    const [allowed] = await new Promise((resolve) => ws.once('message', (...args) => resolve(args)))
    expect(allowed.length).toBe(16)
    const [error] = await errored
    expect(error).toBeInstanceOf(RangeError)
    expect(error.message).toBe('Max payload size exceeded')
    expect(error.code).toBe('WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')
    expect(await serverClosed).toBe(1009)
    // The side that fails the connection stops reading, as in ws: it does not see the peer's close frame.
    const [code] = await closed
    expect(code).toBe(1006)
  })

  it('closes with 1007 on invalid UTF-8 in a text message, unless validation is skipped', async () => {
    const { wss, url } = await realServer()
    const closes = []
    wss.on('connection', (socket) => {
      socket.on('close', (code) => closes.push(code))
      socket.send(Buffer.from([0x68, 0xff, 0xfe]), { binary: false })
    })
    const strict = new WebSocket(url)
    cleanup.push(() => strict.terminate())
    const [error] = await once(strict, 'error')
    expect(error.message).toBe('Invalid WebSocket frame: invalid UTF-8 sequence')
    expect(error.code).toBe('WS_ERR_INVALID_UTF8')
    await once(strict, 'close')
    while (closes.length < 1) await sleep(5)
    expect(closes).toEqual([1007])

    const lenient = new WebSocket(url, { skipUTF8Validation: true })
    cleanup.push(() => lenient.terminate())
    const [data, isBinary] = await once(lenient, 'message')
    expect([[...data], isBinary]).toEqual([[0x68, 0xff, 0xfe], false])
  })

  it('reports bufferedAmount and pauses the socket', async () => {
    const { wss, url } = await realServer()
    let serverSocket
    wss.on('connection', (socket) => (serverSocket = socket))
    const ws = await open(WebSocket, url)
    expect(ws.bufferedAmount).toBe(0)
    const written = new Promise((resolve) => ws.send(Buffer.alloc(256 * 1024), resolve))
    // The frame is with the socket (or on its way to Rust) until the write is acknowledged.
    expect(ws.bufferedAmount).toBeGreaterThanOrEqual(256 * 1024)
    await written
    expect(ws.bufferedAmount).toBe(0)

    const messages = []
    ws.on('message', (data) => messages.push(data.toString()))
    expect(ws.isPaused).toBe(false)
    ws.pause()
    expect(ws.isPaused).toBe(true)
    expect(ws._socket.isPaused()).toBe(true)
    serverSocket.send('one')
    serverSocket.send('two')
    await sleep(40)
    expect(messages).toEqual([])
    ws.resume()
    expect(ws.isPaused).toBe(false)
    while (messages.length < 2) await sleep(5)
    expect(messages).toEqual(['one', 'two'])
  })

  it('offers the DOM-style interface', async () => {
    const { wss, url } = await realServer()
    wss.on('connection', (socket) => socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary })))
    const ws = new WebSocket(url)
    cleanup.push(() => ws.terminate())
    expect(ws.onopen).toBeNull()
    const opened = new Promise((resolve) => (ws.onopen = resolve))
    expect(typeof ws.onopen).toBe('function')
    const openEvent = await opened
    expect(openEvent.type).toBe('open')
    expect(openEvent.target).toBe(ws)

    const viaAttribute = []
    const viaListener = []
    const viaObject = []
    const listener = (event) => viaListener.push(event.data)
    ws.onmessage = (event) => viaAttribute.push(event)
    ws.addEventListener('message', listener)
    ws.addEventListener('message', listener) // the same listener is added once
    ws.addEventListener('message', { handleEvent: (event) => viaObject.push(event.data) }, { once: true })
    ws.addEventListener('unknown', listener)
    expect(ws.listenerCount('message')).toBe(3)
    ws.send('text')
    ws.send(Buffer.from([1]))
    while (viaAttribute.length < 2) await sleep(5)
    expect(viaAttribute[0].data).toBe('text')
    expect(viaAttribute[0].type).toBe('message')
    expect([...viaAttribute[1].data]).toEqual([1])
    expect(viaListener.length).toBe(2)
    expect(viaObject).toEqual(['text'])
    ws.removeEventListener('message', listener)
    ws.onmessage = null
    expect(ws.listenerCount('message')).toBe(0)

    const closed = new Promise((resolve) => (ws.onclose = resolve))
    ws.close(1000, 'done')
    const closeEvent = await closed
    expect(closeEvent).toMatchObject({ type: 'close', code: 1000, reason: 'done', wasClean: true })

    const failing = new WebSocket(url)
    let errorEvent
    failing.onerror = (event) => (errorEvent = event)
    failing.terminate()
    const unclean = await new Promise((resolve) => failing.addEventListener('close', resolve))
    expect(errorEvent.type).toBe('error')
    expect(errorEvent.message).toBe('WebSocket was closed before the connection was established')
    expect(errorEvent.error).toBeInstanceOf(Error)
    expect(unclean).toMatchObject({ code: 1006, reason: '', wasClean: false })
  })

  it('wraps a connection in a Duplex stream', async () => {
    const { wss, url } = await realServer()
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(data.toString().toUpperCase())))
    const ws = new WebSocket(url)
    const duplex = createWebSocketStream(ws, { encoding: 'utf8' })
    // Written before the connection is open: sent once it is.
    duplex.write('hello ')
    duplex.write('stream')
    const chunks = []
    duplex.on('data', (chunk) => {
      chunks.push(chunk)
      if (chunks.length === 2) duplex.end()
    })
    await once(duplex, 'close')
    expect(chunks).toEqual(['HELLO ', 'STREAM'])
    expect(ws.readyState).toBe(WebSocket.CLOSED)

    const second = new WebSocket(url)
    const destroyed = createWebSocketStream(second)
    await once(second, 'open')
    destroyed.destroy()
    await once(destroyed, 'close')
    expect(second.readyState).toBe(WebSocket.CLOSED)
  })

  it('reports connection failures as error and close', async () => {
    const probe = nodeNet.createServer()
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address()
    await new Promise((resolve) => probe.close(resolve))
    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const { error: error, code } = await failed(ws)
    expect(error.code).toBe('ECONNREFUSED')
    expect(code).toBe(1006)
    expect(ws.readyState).toBe(WebSocket.CLOSED)
  })

  it('times out a handshake nobody answers, and fails one answered with garbage', async () => {
    const silent = await tcpServer(() => {})
    const garbage = await tcpServer((socket) => socket.end('SSH-2.0-OpenSSH\r\n\r\n'))
    const hangup = await tcpServer((socket) => socket.destroy())
    const failure = async (port, options) => (await failed(new WebSocket(`ws://127.0.0.1:${port}`, options))).error
    expect((await failure(silent, { handshakeTimeout: 40 })).message).toBe('Opening handshake has timed out')
    expect((await failure(garbage)).message).toBe('Parse Error: Expected HTTP/')
    expect(await failure(hangup)).toMatchObject({ message: 'socket hang up', code: 'ECONNRESET' })
  })

  it('connects over TLS with the options ws passes to tls.connect', async () => {
    const server = nodeHttps.createServer({ key: KEY, cert: CERT })
    const wss = new RealWebSocketServer({ server })
    wss.on('connection', (socket) => socket.send('secure'))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise((resolve) => {
      for (const client of wss.clients) client.terminate()
      server.close(() => resolve())
    }))
    const url = `wss://localhost:${server.address().port}`

    const ws = new WebSocket(url, { ca: CA })
    cleanup.push(() => ws.terminate())
    const [data] = await once(ws, 'message')
    expect(data.toString()).toBe('secure')
    expect(ws._socket.encrypted).toBe(true)
    expect(ws._socket.authorized).toBe(true)
    const sent = state.calls.find((call) => call.command === 'net_connect').args.options
    expect(sent.tls).toMatchObject({ servername: 'localhost', rejectUnauthorized: true, ca: [CA] })

    // The test CA is not trusted without `ca`.
    const untrusted = new WebSocket(url)
    const { error: error } = await failed(untrusted)
    expect(error.code).toMatch(/UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY/)

    state.calls = []
    await open(WebSocket, url, { rejectUnauthorized: false })
    expect(state.calls.find((call) => call.command === 'net_connect').args.options.tls.rejectUnauthorized).toBe(false)
  })
})

describe('the shim client against a server that breaks the protocol', () => {
  /** Connect to a raw server that sends `bytes` after the handshake; resolves with the error and what the client answered. */
  async function violation(bytes, options) {
    let answered
    const url = await rawServer((socket, response) => {
      answered = new Promise((resolve) => {
        socket.frames.on('conclude', (code) => resolve(code))
        socket.frames.on('error', () => resolve('error'))
        socket.on('close', () => resolve('closed'))
      })
      socket.write(Buffer.concat([Buffer.from(response), bytes]))
    })
    const ws = new WebSocket(url, options)
    cleanup.push(() => ws.terminate())
    const [error] = await once(ws, 'error')
    return { error, code: await answered, ws }
  }

  it('fails the connection with 1002 and ws\'s error codes', async () => {
    const cases = [
      [Buffer.concat(RealSender.frame(Buffer.from('masked'), { fin: true, opcode: 1, mask: true, readOnly: false, rsv1: false })), 'MASK must be clear', 'WS_ERR_UNEXPECTED_MASK'],
      [serverFrame('compressed', { rsv1: true }), 'RSV1 must be clear', 'WS_ERR_UNEXPECTED_RSV_1'],
      [Buffer.from([0xa1, 0x00]), 'RSV2 and RSV3 must be clear', 'WS_ERR_UNEXPECTED_RSV_2_3'],
      [Buffer.from([0x83, 0x00]), 'invalid opcode 3', 'WS_ERR_INVALID_OPCODE'],
      [Buffer.from([0x80, 0x00]), 'invalid opcode 0', 'WS_ERR_INVALID_OPCODE'],
      [Buffer.concat([serverFrame('a', { fin: false }), serverFrame('b')]), 'invalid opcode 1', 'WS_ERR_INVALID_OPCODE'],
      [Buffer.from([0x09, 0x00]), 'FIN must be set', 'WS_ERR_EXPECTED_FIN'],
      [Buffer.from([0x89, 0x7e, 0x00, 0x7e]), 'invalid payload length 126', 'WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH'],
      [Buffer.from([0x88, 0x01, 0x03]), 'invalid payload length 1', 'WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH'],
      [Buffer.from([0x88, 0x02, 0x03, 0xed]), 'invalid status code 1005', 'WS_ERR_INVALID_CLOSE_CODE'],
    ]
    for (const [bytes, message, errorCode] of cases) {
      const { error, code, ws } = await violation(bytes)
      expect(error).toBeInstanceOf(RangeError)
      expect(error.message).toBe(`Invalid WebSocket frame: ${message}`)
      expect(error.code).toBe(errorCode)
      expect(code, message).toBe(1002)
      expect(ws.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING)
    }
  })

  it('answers oversized and over-fragmented messages with 1009 and 1008', async () => {
    const huge = await violation(Buffer.from([0x82, 0x7f, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))
    expect(huge.error.message).toBe('Unsupported WebSocket frame: payload length > 2^53 - 1')
    expect(huge.error.code).toBe('WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH')
    expect(huge.code).toBe(1009)

    // Refused from the frame header alone: the 4 GiB are never buffered.
    const large = await violation(Buffer.from([0x82, 0x7f, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]))
    expect(large.error.code).toBe('WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')
    expect(large.code).toBe(1009)

    const parts = Buffer.concat([serverFrame('a', { fin: false }), serverFrame('b', { fin: false, opcode: 0 }), serverFrame('c', { fin: false, opcode: 0 }), serverFrame('d', { opcode: 0 })])
    const fragmented = await violation(parts, { maxFragments: 3 })
    expect(fragmented.error.message).toBe('Too many message fragments')
    expect(fragmented.error.code).toBe('WS_ERR_TOO_MANY_BUFFERED_PARTS')
    expect(fragmented.code).toBe(1008)
  })

  it('parses frames that arrive with the handshake response, after the open listeners ran', async () => {
    const url = await rawServer((socket, response) => {
      socket.write(Buffer.concat([Buffer.from(response), serverFrame('with the handshake'), serverFrame([1, 2, 3], { opcode: 2 }), Buffer.from([0x88, 0x02, 0x03, 0xe8])]))
    })
    const ws = new WebSocket(url)
    cleanup.push(() => ws.terminate())
    await once(ws, 'open')
    const messages = []
    ws.on('message', (data, isBinary) => messages.push([data.toString('latin1'), isBinary]))
    const [code] = await once(ws, 'close')
    expect(messages).toEqual([['with the handshake', false], ['\x01\x02\x03', true]])
    expect(code).toBe(1000)
  })

  it('rejects a handshake response that is not a valid upgrade', async () => {
    const answers = [
      [(response) => response.replace('Upgrade: websocket', 'Upgrade: h2c'), 'Invalid Upgrade header'],
      [(response) => response.replace(/Sec-WebSocket-Accept: .*/, 'Sec-WebSocket-Accept: bm9wZQ=='), 'Invalid Sec-WebSocket-Accept header'],
      [(response) => response.replace('\r\n\r\n', '\r\nSec-WebSocket-Protocol: surprise\r\n\r\n'), 'Server sent a subprotocol but none was requested'],
      [(response) => response.replace('\r\n\r\n', '\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n'), 'Server sent a Sec-WebSocket-Extensions header but no extension was requested'],
    ]
    for (const [change, message] of answers) {
      const url = await rawServer((socket, response) => socket.write(change(response)))
      const ws = new WebSocket(url)
      const { error: error, code } = await failed(ws)
      expect(error.message).toBe(message)
      expect(code).toBe(1006)
    }
    const url = await rawServer((socket, response) => socket.write(response.replace('\r\n\r\n', '\r\nSec-WebSocket-Protocol: other\r\n\r\n')))
    const wrong = new WebSocket(url, ['mine'])
    const { error: error } = await failed(wrong)
    expect(error.message).toBe('Server sent an invalid subprotocol')
  })

  it('destroys the socket when the peer never finishes the closing handshake', async () => {
    let closeFrames = 0
    const url = await rawServer((socket, response) => {
      socket.frames.on('conclude', () => closeFrames++)
      socket.write(response)
    })
    const ws = await open(WebSocket, url, { closeTimeout: 40 })
    const started = Date.now()
    ws.close(1000)
    const [code] = await once(ws, 'close')
    expect(code).toBe(1006)
    expect(closeFrames).toBe(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(35)
  })

  it('reads the body of a refused upgrade, chunked or until the server closes', async () => {
    const respond = (head, body) => tcpServer((socket) => socket.once('data', () => socket.end(`${head}\r\n\r\n${body}`)))
    const ports = [
      await respond('HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked', '5\r\nbusy \r\n6;ext=1\r\nserver\r\n0\r\n\r\n'),
      await respond('HTTP/1.0 500 Oops', 'until the end'),
      await respond('HTTP/1.1 204 No Content\r\nX-Empty: yes', ''),
    ]
    const bodies = []
    for (const port of ports) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      const [request, response] = await once(ws, 'unexpected-response')
      let body = ''
      for await (const chunk of response) body += chunk
      bodies.push([response.statusCode, response.statusMessage, response.httpVersion, body])
      // Destroying the request with an error fails the WebSocket with it.
      request.destroy(new Error('gave up'))
      const { error: error } = await failed(ws)
      expect(error.message).toBe('gave up')
    }
    expect(bodies).toEqual([[503, 'Service Unavailable', '1.1', 'busy server'], [500, 'Oops', '1.0', 'until the end'], [204, 'No Content', '1.1', '']])
  })
})

describe('the frame codec', () => {
  const collect = (options = {}) => {
    const events = []
    const receiver = new Receiver({ isServer: true, ...options }, {
      onMessage: (data, isBinary) => events.push(['message', Buffer.from(data).toString('latin1'), isBinary]),
      onPing: (data) => events.push(['ping', data.toString()]),
      onPong: (data) => events.push(['pong', data.toString()]),
      onConclude: (code, reason) => events.push(['conclude', code, reason.toString()]),
      onError: (error) => events.push(['error', error.code]),
    })
    return { events, receiver }
  }

  it('decodes frames however the bytes are split', () => {
    const frames = Buffer.concat([
      encodeFrame(ShimBuffer.from('Hel'), { opcode: 1, fin: false, mask: true }),
      encodeFrame(ShimBuffer.from('ping'), { opcode: 9, fin: true, mask: true }),
      encodeFrame(ShimBuffer.from('lo'), { opcode: 0, fin: true, mask: true }),
      encodeFrame(ShimBuffer.alloc(0), { opcode: 2, fin: true, mask: true }),
      encodeFrame(ShimBuffer.alloc(300, 0x61), { opcode: 2, fin: true, mask: true }),
      encodeFrame(ShimBuffer.from('pong'), { opcode: 10, fin: true, mask: true }),
      encodeFrame(ShimBuffer.from([0x03, 0xe9, 0x62, 0x79, 0x65]), { opcode: 8, fin: true, mask: true }),
      encodeFrame(ShimBuffer.from('after close'), { opcode: 1, fin: true, mask: true }),
    ])
    const expected = [['message', 'Hello', false], ['ping', 'ping'], ['message', '', true], ['message', 'a'.repeat(300), true], ['pong', 'pong'], ['conclude', 1001, 'bye']]
    for (const size of [1, 2, 3, 7, 64, frames.length]) {
      const { events, receiver } = collect()
      // Each test run gets its own copy: unmasking happens in place.
      const bytes = ShimBuffer.from(frames)
      for (let i = 0; i < bytes.length; i += size) receiver.write(bytes.subarray(i, i + size))
      expect(events.filter(([type]) => type !== 'ping'), `chunks of ${size}`).toEqual(expected.filter(([type]) => type !== 'ping'))
      expect(events[0]).toEqual(['ping', 'ping'])
      expect(receiver.finished).toBe(true)
    }
  })

  it('agrees with the real ws codec in both directions', async () => {
    for (const size of [0, 1, 125, 126, 65535, 65536, 70000]) {
      const payload = nodeCrypto.randomBytes(size)
      for (const mask of [true, false]) {
        // The shim's frames, read by ws.
        const real = new RealReceiver({ isServer: mask })
        const got = new Promise((resolve, reject) => real.on('message', resolve).on('error', reject))
        real.write(Buffer.from(encodeFrame(ShimBuffer.from(payload), { opcode: 2, fin: true, mask })))
        expect(Buffer.compare(await got, payload), `shim to ws, ${size} bytes`).toBe(0)
        // ws's frames, read by the shim.
        const { events, receiver } = collect({ isServer: mask })
        receiver.write(ShimBuffer.from(Buffer.concat(RealSender.frame(Buffer.from(payload), { fin: true, opcode: 2, mask, readOnly: true, rsv1: false }))))
        expect(events.length).toBe(1)
        expect(events[0][1]).toBe(payload.toString('latin1'))
      }
    }
    const fixed = encodeFrame(ShimBuffer.from('abcd'), { opcode: 1, fin: true, mask: true, generateMask: (mask) => mask.fill(0) })
    expect([...fixed]).toEqual([0x81, 0x84, 0, 0, 0, 0, 0x61, 0x62, 0x63, 0x64])
    const source = ShimBuffer.from('untouched')
    encodeFrame(source, { opcode: 1, fin: true, mask: true })
    expect(source.toString()).toBe('untouched')
  })

  it('requires masks from clients and limits buffered chunks', () => {
    const unmasked = collect()
    unmasked.receiver.write(encodeFrame(ShimBuffer.from('x'), { opcode: 1, fin: true, mask: false }))
    expect(unmasked.events).toEqual([['error', 'WS_ERR_EXPECTED_MASK']])
    expect(unmasked.receiver.errored).toBe(true)

    const dribble = collect({ maxBufferedChunks: 4 })
    const frame = encodeFrame(ShimBuffer.alloc(64), { opcode: 2, fin: true, mask: true })
    for (let i = 0; i < 12; i++) dribble.receiver.write(ShimBuffer.from(frame.subarray(i, i + 1)))
    expect(dribble.events).toEqual([['error', 'WS_ERR_TOO_MANY_BUFFERED_PARTS']])
  })
})

describe('a real ws client against the shim server', () => {
  it('listens, accepts connections and echoes text and binary messages', async () => {
    const { wss, port, url } = await shimServer()
    expect(wss.address()).toMatchObject({ address: '127.0.0.1', port })
    const connections = []
    wss.on('connection', (socket, request) => {
      connections.push([socket, request])
      socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }))
    })
    const client = await open(RealWebSocket, `${url}/room/1?user=a`)
    expect(client.extensions).toBe('')
    client.send('héllo')
    let [data, isBinary] = await once(client, 'message')
    expect([data.toString(), isBinary]).toEqual(['héllo', false])
    client.send(Buffer.from([0, 255, 7]))
    ;[data, isBinary] = await once(client, 'message')
    expect([[...data], isBinary]).toEqual([[0, 255, 7], true])

    const [socket, request] = connections[0]
    expect(socket).toBeInstanceOf(WebSocket)
    expect(socket.readyState).toBe(WebSocket.OPEN)
    expect(request.url).toBe('/room/1?user=a')
    expect(request.method).toBe('GET')
    expect(request.headers.upgrade).toBe('websocket')
    expect(request.socket.remoteAddress).toBe('127.0.0.1')
    expect(socket._socket).toBe(request.socket)
    expect(wss.clients).toBeInstanceOf(Set)
    expect([...wss.clients]).toEqual([socket])

    client.close()
    await once(socket, 'close')
    expect(wss.clients.size).toBe(0)
  })

  it('answers plain HTTP requests with 426', async () => {
    const { port } = await shimServer()
    const response = await new Promise((resolve, reject) => nodeHttp.get({ port, host: '127.0.0.1', agent: false }, resolve).on('error', reject))
    let body = ''
    for await (const chunk of response) body += chunk
    expect([response.statusCode, response.headers['content-type'], body]).toEqual([426, 'text/plain', 'Upgrade Required'])
  })

  it('carries large and fragmented messages both ways', async () => {
    const { wss, url } = await shimServer()
    const serverSaw = []
    wss.on('connection', (socket) => {
      socket.on('message', (data, isBinary) => {
        serverSaw.push([data.length, isBinary])
        if (isBinary) socket.send(data)
      })
      socket.send('from ', { fin: false })
      socket.send('the ', { fin: false })
      socket.send('server', { fin: true })
    })
    const client = new RealWebSocket(url)
    cleanup.push(() => client.terminate())
    const [greeting] = await once(client, 'message')
    expect(greeting.toString()).toBe('from the server')

    for (const size of [126, 65536, 400 * 1024]) {
      const payload = nodeCrypto.randomBytes(size)
      client.send(payload)
      const [data] = await once(client, 'message')
      expect(Buffer.compare(data, payload), `${size} bytes`).toBe(0)
    }
    client.send('a'.repeat(70000), { fin: false })
    client.send('b'.repeat(10), { fin: false })
    client.send('c', { fin: true })
    while (serverSaw.length < 4) await sleep(5)
    expect(serverSaw).toEqual([[126, true], [65536, true], [400 * 1024, true], [70011, false]])
  })

  it('pings, pongs and answers pings', async () => {
    const { wss, url } = await shimServer()
    const events = []
    let serverSocket
    wss.on('connection', (socket) => {
      serverSocket = socket
      socket.on('ping', (data) => events.push(['ping', data.toString()]))
      socket.on('pong', (data) => events.push(['pong', data.toString()]))
    })
    const client = await open(RealWebSocket, url)
    client.ping('from client')
    const [pong] = await once(client, 'pong')
    expect(pong.toString()).toBe('from client')
    const pinged = once(client, 'ping')
    await new Promise((resolve, reject) => serverSocket.ping('from server', (error) => (error ? reject(error) : resolve())))
    expect((await pinged)[0].toString()).toBe('from server')
    while (events.length < 2) await sleep(5)
    expect(events).toEqual([['ping', 'from client'], ['pong', 'from server']])
  })

  it('closes with a code and a reason, from either side, and terminates', async () => {
    const { wss, url } = await shimServer()
    const serverCloses = []
    wss.on('connection', (socket) => {
      socket.on('close', (code, reason) => serverCloses.push([code, reason.toString()]))
      socket.on('message', (data) => {
        if (data.toString() === 'terminate') socket.terminate()
        else socket.close(4002, data.toString())
      })
    })
    const first = await open(RealWebSocket, url)
    first.close(1000, 'client is done')
    let [code, reason] = await once(first, 'close')
    expect([code, reason.toString()]).toEqual([1000, 'client is done'])

    const second = await open(RealWebSocket, url)
    second.send('server says bye')
    ;[code, reason] = await once(second, 'close')
    expect([code, reason.toString()]).toEqual([4002, 'server says bye'])

    const third = await open(RealWebSocket, url)
    third.send('terminate')
    ;[code, reason] = await once(third, 'close')
    expect([code, reason.toString()]).toEqual([1006, ''])

    while (serverCloses.length < 3) await sleep(5)
    expect(serverCloses).toEqual([[1000, 'client is done'], [4002, 'server says bye'], [1006, '']])
  })

  it('selects a subprotocol: the first offered, or what handleProtocols returns', async () => {
    const first = await shimServer()
    const seen = []
    first.wss.on('connection', (socket) => seen.push(socket.protocol))
    expect((await open(RealWebSocket, first.url, ['v2', 'v1'])).protocol).toBe('v2')
    expect((await open(RealWebSocket, first.url)).protocol).toBe('')

    let offered
    const picky = await shimServer({
      handleProtocols: (protocols, request) => {
        offered = [[...protocols], request.url]
        return protocols.has('v1') ? 'v1' : false
      },
    })
    picky.wss.on('connection', (socket) => seen.push(socket.protocol))
    expect((await open(RealWebSocket, `${picky.url}/p`, ['v2', 'v1'])).protocol).toBe('v1')
    expect(offered).toEqual([['v2', 'v1'], '/p'])
    const { error } = await failed(new RealWebSocket(picky.url, ['v3']))
    expect(error.message).toBe('Server sent no subprotocol')
    while (seen.length < 4) await sleep(5)
    expect(seen).toEqual(['v2', '', 'v1', ''])
  })

  it('asks verifyClient, synchronously or with a callback', async () => {
    const infos = []
    const sync = await shimServer({
      verifyClient: (info) => {
        infos.push({ origin: info.origin, secure: info.secure, token: info.req.headers['x-token'] })
        return info.req.headers['x-token'] === 'secret'
      },
    })
    await open(RealWebSocket, sync.url, { headers: { 'X-Token': 'secret' }, origin: 'https://app.example' })
    expect(infos).toEqual([{ origin: 'https://app.example', secure: false, token: 'secret' }])
    const refused = await failed(new RealWebSocket(sync.url))
    expect(refused.error.message).toBe('Unexpected server response: 401')

    const callback = await shimServer({
      verifyClient: (info, done) => setTimeout(() => {
        if (info.req.headers['x-token'] === 'secret') done(true)
        else done(false, 403, 'Token required', { 'X-Reason': 'no token' })
      }, 5),
    })
    callback.wss.on('connection', (socket) => socket.send('welcome'))
    const accepted = new RealWebSocket(callback.url, { headers: { 'x-token': 'secret' } })
    cleanup.push(() => accepted.terminate())
    expect((await once(accepted, 'message'))[0].toString()).toBe('welcome')

    const denied = new RealWebSocket(callback.url)
    const [request, response] = await once(denied, 'unexpected-response')
    let body = ''
    for await (const chunk of response) body += chunk
    expect([response.statusCode, response.headers['x-reason'], response.headers.connection, body]).toEqual([403, 'no token', 'close', 'Token required'])
    request.destroy()
    expect(sync.wss.clients.size + callback.wss.clients.size).toBe(2)
  })

  it('shares an http server through noServer and handleUpgrade', async () => {
    const server = http.createServer((req, res) => res.end('plain http'))
    const chat = new WebSocketServer({ noServer: true })
    const admin = new WebSocketServer({ noServer: true, verifyClient: ({ req }) => req.headers['x-admin'] === 'yes' })
    expect(() => chat.address()).toThrow('The server is operating in "noServer" mode')
    chat.on('connection', (socket, request) => socket.send(`chat ${request.url}`))
    admin.on('connection', (socket) => socket.send('admin'))
    server.on('upgrade', (request, socket, head) => {
      if (request.url.startsWith('/chat')) chat.handleUpgrade(request, socket, head, (ws) => chat.emit('connection', ws, request))
      else if (request.url === '/admin') admin.handleUpgrade(request, socket, head, (ws) => admin.emit('connection', ws, request))
      else socket.destroy()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise((resolve) => {
      for (const client of [...chat.clients, ...admin.clients]) client.terminate()
      server.close(() => resolve())
    }))
    const { port } = server.address()
    const url = `ws://127.0.0.1:${port}`

    const receive = async (path, options) => {
      const client = new RealWebSocket(`${url}${path}`, options)
      cleanup.push(() => client.terminate())
      return (await once(client, 'message'))[0].toString()
    }
    expect(await receive('/chat/7')).toBe('chat /chat/7')
    expect(await receive('/admin', { headers: { 'X-Admin': 'yes' } })).toBe('admin')
    expect((await failed(new RealWebSocket(`${url}/admin`))).error.message).toBe('Unexpected server response: 401')
    expect((await failed(new RealWebSocket(`${url}/elsewhere`))).error.code).toBe('ECONNRESET')

    // The http server still serves requests.
    const response = await new Promise((resolve, reject) => nodeHttp.get({ port, host: '127.0.0.1', agent: false }, resolve).on('error', reject))
    let body = ''
    for await (const chunk of response) body += chunk
    expect(body).toBe('plain http')

    // handleUpgrade() twice for one socket is a programming error, as in ws.
    const twice = new Promise((resolve) => server.once('upgrade', (request, socket, head) => {
      queueMicrotask(() => {
        try {
          chat.handleUpgrade(request, socket, head, () => {})
        } catch (error) {
          resolve(error)
        }
      })
    }))
    await receive('/chat/again')
    expect((await twice).message).toMatch(/server\.handleUpgrade\(\) was called more than once with the same socket/)

    // A closed server refuses new upgrades and reports 'close' when its clients are gone.
    const closed = new Promise((resolve) => admin.close(resolve))
    expect((await failed(new RealWebSocket(`${url}/admin`, { headers: { 'X-Admin': 'yes' } }))).error.message).toBe('Unexpected server response: 503')
    for (const client of admin.clients) client.terminate()
    expect(await closed).toBeUndefined()
  })

  it('attaches to an existing server and filters by path', async () => {
    const server = http.createServer((req, res) => res.end('ok'))
    const wss = new WebSocketServer({ server, path: '/socket' })
    const listening = once(wss, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    cleanup.push(() => new Promise((resolve) => {
      for (const client of wss.clients) client.terminate()
      server.close(() => resolve())
    }))
    const url = `ws://127.0.0.1:${wss.address().port}`
    expect(wss.shouldHandle({ url: '/socket?x=1' })).toBe(true)
    expect(wss.shouldHandle({ url: '/socket/more' })).toBe(false)
    wss.on('connection', (socket) => socket.send('here'))
    const client = new RealWebSocket(`${url}/socket?token=1`)
    cleanup.push(() => client.terminate())
    expect((await once(client, 'message'))[0].toString()).toBe('here')
    expect((await failed(new RealWebSocket(`${url}/other`))).error.message).toBe('Unexpected server response: 400')

    // close() detaches from the server it was given and leaves it running.
    const closed = new Promise((resolve) => wss.close(resolve))
    expect(wss.address()).toBeNull()
    client.terminate()
    await closed
    expect(server.listening).toBe(true)
    expect(server.listenerCount('upgrade')).toBe(0)
  })

  it('emits headers before answering and lets listeners add to them', async () => {
    const { wss, url } = await shimServer()
    wss.on('headers', (headers, request) => headers.push(`Set-Cookie: session=${request.url.slice(1)}`, 'X-Served-By: shim'))
    const client = new RealWebSocket(`${url}/abc`)
    cleanup.push(() => client.terminate())
    // ws emits 'upgrade' and 'open' in the same tick.
    const opened = once(client, 'open')
    const [response] = await once(client, 'upgrade')
    expect(response.headers).toMatchObject({ 'set-cookie': ['session=abc'], 'x-served-by': 'shim', upgrade: 'websocket', connection: 'Upgrade' })
    await opened
  })

  it('refuses malformed handshakes with 4xx, or leaves them to wsClientError', async () => {
    const { wss, port } = await shimServer()
    const exchange = (headers) => new Promise((resolve, reject) => {
      const socket = nodeNet.connect(port, '127.0.0.1')
      let received = ''
      socket.on('data', (chunk) => (received += chunk))
      socket.on('close', () => resolve(received))
      socket.on('error', reject)
      socket.write(`GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n${headers.join('\r\n')}\r\n\r\n`)
    })
    const key = 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
    const badVersion = await exchange(['Upgrade: websocket', key, 'Sec-WebSocket-Version: 12'])
    expect(badVersion).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/)
    expect(badVersion).toMatch(/Sec-WebSocket-Version: 13, 8\r\n/)
    expect(badVersion).toMatch(/\r\n\r\nMissing or invalid Sec-WebSocket-Version header$/)
    expect(await exchange(['Upgrade: websocket', 'Sec-WebSocket-Key: short', 'Sec-WebSocket-Version: 13'])).toMatch(/Missing or invalid Sec-WebSocket-Key header$/)
    expect(await exchange(['Upgrade: h2c', key, 'Sec-WebSocket-Version: 13'])).toMatch(/Invalid Upgrade header$/)
    expect(await exchange(['Upgrade: websocket', key, 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Protocol: a, a'])).toMatch(/Invalid Sec-WebSocket-Protocol header$/)
    // The RFC's own example handshake is accepted.
    const good = nodeNet.connect(port, '127.0.0.1')
    good.write(`GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    const [answer] = await once(good, 'data')
    expect(answer.toString()).toMatch(/^HTTP\/1\.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n\r\n$/)
    good.destroy()

    const errors = []
    wss.on('wsClientError', (error, socket, request) => {
      errors.push([error.message, request.headers['sec-websocket-version']])
      socket.end('HTTP/1.1 418 I\'m a Teapot\r\nConnection: close\r\n\r\n')
    })
    expect(await exchange(['Upgrade: websocket', key, 'Sec-WebSocket-Version: 7'])).toMatch(/^HTTP\/1\.1 418 /)
    expect(errors).toEqual([['Missing or invalid Sec-WebSocket-Version header', '7']])
  })

  it('enforces maxPayload and UTF-8 on what clients send', async () => {
    const { wss, url } = await shimServer({ maxPayload: 32 })
    const errors = []
    wss.on('connection', (socket) => socket.on('error', (error) => errors.push([error.code, error.message])))
    const big = await open(RealWebSocket, url)
    big.send(Buffer.alloc(33))
    let [code] = await once(big, 'close')
    expect(code).toBe(1009)

    const invalid = await open(RealWebSocket, url)
    invalid.send(Buffer.from([0xc3, 0x28]), { binary: false })
    ;[code] = await once(invalid, 'close')
    expect(code).toBe(1007)

    // An unmasked frame from a client is a protocol error.
    const unmasked = await open(RealWebSocket, url)
    unmasked.send('plain', { mask: false })
    ;[code] = await once(unmasked, 'close')
    expect(code).toBe(1002)
    while (errors.length < 3) await sleep(5)
    expect(errors).toEqual([
      ['WS_ERR_UNSUPPORTED_MESSAGE_LENGTH', 'Max payload size exceeded'],
      ['WS_ERR_INVALID_UTF8', 'Invalid WebSocket frame: invalid UTF-8 sequence'],
      ['WS_ERR_EXPECTED_MASK', 'Invalid WebSocket frame: MASK must be set'],
    ])
  })

  it('talks to clients that offer permessage-deflate without accepting it', async () => {
    const { wss, url } = await shimServer({ perMessageDeflate: true })
    let offered
    wss.on('connection', (socket, request) => {
      offered = request.headers['sec-websocket-extensions']
      socket.on('message', (data) => socket.send(data.toString().repeat(2), { compress: true }))
    })
    const client = await open(RealWebSocket, url, { perMessageDeflate: true })
    expect(offered).toMatch(/permessage-deflate/)
    expect(client.extensions).toBe('')
    client.send('abc'.repeat(1000))
    const [data] = await once(client, 'message')
    expect(data.toString()).toBe('abc'.repeat(2000))
    expect([...wss.clients][0].extensions).toBe('')
  })

  it('streams through createWebSocketStream on both ends', async () => {
    const { wss, url } = await shimServer()
    wss.on('connection', (socket) => {
      const duplex = createWebSocketStream(socket, { encoding: 'utf8' })
      duplex.on('data', (chunk) => duplex.write(chunk.toUpperCase()))
      duplex.on('end', () => duplex.end())
    })
    const client = new RealWebSocket(url)
    const duplex = realCreateWebSocketStream(client, { encoding: 'utf8' })
    duplex.write('abc')
    duplex.write('def')
    const chunks = []
    duplex.on('data', (chunk) => {
      chunks.push(chunk)
      if (chunks.join('').length === 6) duplex.end()
    })
    await once(duplex, 'close')
    expect(chunks.join('')).toBe('ABCDEF')
  })

  it('closes: stops listening, waits for its clients, and says when it was not running', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }, () => {})
    await once(wss, 'listening')
    const url = `ws://127.0.0.1:${wss.address().port}`
    let serverSocket
    wss.on('connection', (socket) => (serverSocket = socket))
    const client = await open(RealWebSocket, url)
    while (!serverSocket) await sleep(5)
    let closed = false
    const done = new Promise((resolve) => wss.close((error) => {
      closed = true
      resolve(error)
    }))
    expect(wss.address()).toBeNull()
    await sleep(30)
    // Open connections are not closed by close(); the server waits for them.
    expect(closed).toBe(false)
    expect(serverSocket.readyState).toBe(WebSocket.OPEN)
    expect((await failed(new RealWebSocket(url))).error.code).toBe('ECONNREFUSED')
    client.close()
    expect(await done).toBeUndefined()
    const again = await new Promise((resolve) => wss.close(resolve))
    expect(again.message).toBe('The server is not running')
  })

  it('validates its options and tracks clients only when asked', async () => {
    expect(() => new WebSocketServer({})).toThrow(new TypeError('One and only one of the "port", "server", or "noServer" options must be specified'))
    expect(() => new WebSocketServer({ port: 0, noServer: true })).toThrow(TypeError)
    const { wss, url } = await shimServer({ clientTracking: false })
    expect(wss.clients).toBeUndefined()
    wss.on('connection', (socket) => socket.close(1000))
    const client = new RealWebSocket(url)
    await once(client, 'close')
    expect(wsModule.Server).toBe(WebSocketServer)
    expect(WebSocket.Server).toBe(WebSocketServer)
    expect(WebSocket.WebSocketServer).toBe(WebSocketServer)
    expect(WebSocket.WebSocket).toBe(WebSocket)
    expect(WebSocket.createWebSocketStream).toBe(createWebSocketStream)
    expect([...wsModule.subprotocol.parse('a, b ,c')]).toEqual(['a', 'b', 'c'])
    expect(() => wsModule.subprotocol.parse('a,,b')).toThrow(SyntaxError)
  })

  it('serves wss on the https shim', async () => {
    const server = https.createServer({ key: KEY, cert: CERT })
    const wss = new WebSocketServer({ server, verifyClient: (info) => info.secure })
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(`secure ${data}`)))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise((resolve) => {
      for (const client of wss.clients) client.terminate()
      server.close(() => resolve())
    }))
    const client = await open(RealWebSocket, `wss://localhost:${server.address().port}`, { ca: CA })
    client.send('hello')
    expect((await once(client, 'message'))[0].toString()).toBe('secure hello')
  })
})

describe('the shim against itself', () => {
  it('connects, greets with the handshake, echoes and closes cleanly', async () => {
    const { wss, url } = await shimServer()
    const serverEvents = []
    wss.on('connection', (socket, request) => {
      socket.send(`welcome ${request.headers['x-name']}`)
      socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }))
      socket.on('close', (code, reason) => serverEvents.push([code, reason.toString()]))
    })
    const ws = new WebSocket(url, 'echo', { headers: { 'X-Name': 'shim' } })
    cleanup.push(() => ws.terminate())
    const messages = []
    ws.on('message', (data, isBinary) => messages.push([data.toString('latin1'), isBinary]))
    await once(ws, 'open')
    expect(ws.protocol).toBe('echo')
    ws.send('text')
    ws.send(new Uint8Array(70000).fill(0x41))
    ws.send('part 1, ', { fin: false })
    ws.send('part 2', { fin: true })
    while (messages.length < 4) await sleep(5)
    expect(messages).toEqual([['welcome shim', false], ['text', false], ['A'.repeat(70000), true], ['part 1, part 2', false]])
    ws.close(3000, 'finished')
    const [code, reason] = await once(ws, 'close')
    expect([code, reason.toString()]).toEqual([3000, 'finished'])
    while (serverEvents.length < 1) await sleep(5)
    expect(serverEvents).toEqual([[3000, 'finished']])
  })

  it('runs over a unix socket URL', async () => {
    if (process.platform === 'win32') return
    const path = nodePath.join(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'ws-ipc-')), 'ws.sock')
    const real = nodeHttp.createServer()
    const wss = new RealWebSocketServer({ server: real })
    wss.on('connection', (socket, request) => socket.send(`${request.url} ${request.headers.host}`))
    await new Promise((resolve) => real.listen(path, resolve))
    cleanup.push(() => new Promise((resolve) => {
      for (const client of wss.clients) client.terminate()
      real.close(() => resolve())
    }))
    const ws = new WebSocket(`ws+unix://${path}:/the/path?q=1`)
    cleanup.push(() => ws.terminate())
    expect((await once(ws, 'message'))[0].toString()).toBe('/the/path?q=1 localhost')
  })
})

describe('without the socket shims', () => {
  /** What a webview offers: enough of the DOM WebSocket to see what the wrapper does with it. */
  class BrowserWebSocket {
    static instances = []

    constructor(url, protocols) {
      Object.assign(this, { url, protocols, sent: [], closed: null, readyState: 0, bufferedAmount: 0, extensions: '', protocol: '', binaryType: 'blob' })
      BrowserWebSocket.instances.push(this)
    }

    send(data) {
      this.sent.push(data)
    }

    close(code, reason) {
      this.closed = [code, reason]
    }

    // What the webview would do, driven by the test.
    open(protocol = '') {
      this.protocol = protocol
      this.readyState = 1
      this.onopen?.({ type: 'open' })
    }

    message(data) {
      this.onmessage?.({ type: 'message', data })
    }

    end(code, reason, wasClean = true) {
      this.readyState = 3
      this.onclose?.({ type: 'close', code, reason, wasClean })
    }
  }

  let warn
  beforeEach(() => {
    BrowserWebSocket.instances = []
    vi.stubGlobal('WebSocket', BrowserWebSocket)
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    warn.mockRestore()
  })

  it('falls back to the webview\'s WebSocket behind the same API', async () => {
    state.features = []
    const ws = new WebSocket('ws://user:pw@example.test/feed?x=1', ['v1', 'v2'], { headers: { 'X-Token': 't' }, origin: 'https://o.example' })
    const [native] = BrowserWebSocket.instances
    expect(state.calls.filter((call) => call.command === 'net_connect')).toEqual([])
    expect([native.url, native.protocols, native.binaryType]).toEqual(['ws://example.test/feed?x=1', ['v1', 'v2'], 'arraybuffer'])
    expect(warn.mock.calls[0][0]).toMatch(/the webview's WebSocket carries this connection, so the options headers, origin cannot be applied\. Enable the "node-net" feature/)
    expect(ws.url).toBe('ws://user:pw@example.test/feed?x=1')
    expect(ws.readyState).toBe(WebSocket.CONNECTING)
    expect(() => ws.send('early')).toThrow(/readyState 0/)

    const events = []
    ws.on('open', () => events.push(['open']))
    ws.on('message', (data, isBinary) => events.push(['message', data, isBinary]))
    ws.on('close', (code, reason) => events.push(['close', code, reason.toString()]))
    native.open('v2')
    expect([ws.readyState, ws.protocol, ws.extensions, ws._socket]).toEqual([WebSocket.OPEN, 'v2', '', null])

    native.message('text ✓')
    native.message(new Uint8Array([1, 2, 3]).buffer)
    ws.binaryType = 'arraybuffer'
    native.message(new Uint8Array([4]).buffer)
    ws.binaryType = 'fragments'
    native.message(new Uint8Array([5]).buffer)
    expect(events[1].slice(1).map(String)).toEqual(['text ✓', 'false'])
    expect(ShimBuffer.isBuffer(events[1][1])).toBe(true)
    expect([ShimBuffer.isBuffer(events[2][1]), [...events[2][1]], events[2][2]]).toEqual([true, [1, 2, 3], true])
    expect(events[3][1]).toBeInstanceOf(ArrayBuffer)
    expect(events[4][1].map((part) => [...part])).toEqual([[5]])

    const callbacks = []
    ws.send('hello', (error) => callbacks.push(error))
    ws.send(Buffer.from('bytes'))
    ws.send('as bytes', { binary: true })
    ws.send(new Uint8Array([104, 105]), { binary: false })
    ws.send('frag', { fin: false })
    ws.send('ments', { fin: true })
    const blob = new Blob(['blob'])
    ws.send(blob)
    expect(native.sent.map((item) => (typeof item === 'string' ? item : item === blob ? 'the blob' : [...item].length))).toEqual(['hello', 5, 8, 'hi', 'fragments', 'the blob'])
    native.bufferedAmount = 7
    expect(ws.bufferedAmount).toBe(7)

    // Pings cannot be sent from a webview: only the callbacks run.
    ws.ping('data', undefined, (error) => callbacks.push(error))
    ws.pong(() => callbacks.push('pong callback'))
    await sleep(0)
    expect(callbacks).toEqual([undefined, undefined, 'pong callback'])
    expect(native.sent.length).toBe(6)

    // Held back while paused.
    ws.pause()
    native.message('while paused')
    expect(events.length).toBe(5)
    ws.resume()
    expect(events[5][1].toString()).toBe('while paused')

    expect(() => ws.close(1005)).toThrow(TypeError)
    ws.close(1001, 'going away')
    // Scripts may only send 1000 and 3000-4999.
    expect(native.closed).toEqual([1000, 'going away'])
    expect(ws.readyState).toBe(WebSocket.CLOSING)
    native.end(1000, 'going away')
    expect(events.at(-1)).toEqual(['close', 1000, 'going away'])
    expect(ws.readyState).toBe(WebSocket.CLOSED)
  })

  it('reports failures, terminates and times out through the fallback', async () => {
    state.features = ['node-net']
    // wss: needs node-tls too.
    const failing = new WebSocket('wss://example.test')
    const [native] = BrowserWebSocket.instances
    expect(native.url).toBe('wss://example.test/')
    const outcome = failed(failing)
    native.onerror({ type: 'error' })
    native.end(1006, '', false)
    const { error, code } = await outcome
    expect(error.message).toBe("WebSocket connection to 'wss://example.test/' failed")
    expect(code).toBe(1006)

    const terminated = new WebSocket('wss://example.test', { closeTimeout: 1 })
    BrowserWebSocket.instances[1].open()
    const closed = once(terminated, 'close')
    terminated.terminate()
    expect(BrowserWebSocket.instances[1].closed).toEqual([undefined, undefined])
    expect((await closed)[0]).toBe(1006)

    const slow = new WebSocket('wss://example.test', { handshakeTimeout: 20 })
    expect((await failed(slow)).error.message).toBe('Opening handshake has timed out')
    expect(BrowserWebSocket.instances[2].closed).not.toBeNull()

    const abandoned = new WebSocket('wss://example.test/x')
    abandoned.close()
    expect((await failed(abandoned)).error.message).toBe('WebSocket was closed before the connection was established')

    // A code the page may send goes out unchanged.
    const custom = new WebSocket('wss://example.test')
    BrowserWebSocket.instances[4].open()
    custom.close(4000, Buffer.from('custom'))
    expect(BrowserWebSocket.instances[4].closed).toEqual([4000, 'custom'])
    expect(warn).not.toHaveBeenCalled()
  })

  it('falls back when the plugin refuses the socket only once asked, and outside Tauri', async () => {
    // The page does not know the features yet (hasFeature is true), Rust says no.
    state.refuse = (command) => (command === 'net_connect' ? { code: 'ERR_FEATURE_DISABLED', feature: 'node-net', message: 'node-net is disabled' } : null)
    const ws = new WebSocket('ws://example.test/late')
    expect(BrowserWebSocket.instances.length).toBe(0)
    while (BrowserWebSocket.instances.length < 1) await sleep(1)
    expect(BrowserWebSocket.instances[0].url).toBe('ws://example.test/late')
    const opened = once(ws, 'open')
    BrowserWebSocket.instances[0].open()
    await opened
    ws.send('via fallback')
    expect(BrowserWebSocket.instances[0].sent).toEqual(['via fallback'])
    ws.terminate()

    state.refuse = null
    state.inTauri = false
    const outside = new WebSocket('ws://example.test/browser')
    expect(BrowserWebSocket.instances[1].url).toBe('ws://example.test/browser')
    // Still connecting: giving up is an 'error' (and 'close'), as in ws.
    const abandoned = failed(outside)
    outside.terminate()
    expect((await abandoned).error.message).toBe('WebSocket was closed before the connection was established')
  })

  it('does not fall back to itself when the application made ws the global WebSocket', async () => {
    state.features = []
    // The WebSocket the page had when the module loaded (Node's own here) carries the connection instead.
    vi.stubGlobal('WebSocket', class extends WebSocket {})
    const port = await tcpServer((socket) => socket.destroy())
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}`)
    const [error] = await once(ws, 'error')
    expect(error.message).toBe(`WebSocket connection to 'ws://127.0.0.1:${port}/' failed`)
    expect(state.calls.filter((call) => call.command === 'net_connect')).toEqual([])
    ws.on('error', () => {})
    ws.terminate()
  })

  it('has no fallback for servers, unix sockets, or pages without a WebSocket', () => {
    state.features = []
    const failure = (() => {
      try {
        return new WebSocketServer({ port: 0 })
      } catch (error) {
        return error
      }
    })()
    expect(failure).toBeInstanceOf(NotImplementedError)
    expect(failure.reason).toBe('feature')
    expect(failure.message).toMatch(/^ws\.WebSocketServer is disabled: a Cargo feature of tauri-plugin-electron is off\. Add "node-net" to the features/)
    expect(() => new WebSocket('ws+unix:///tmp/x.sock')).toThrow(/node-net/)
    // noServer mode needs no socket of its own.
    expect(new WebSocketServer({ noServer: true }).clients.size).toBe(0)

    vi.stubGlobal('WebSocket', undefined)
    expect(() => new WebSocket('ws://example.test')).toThrow(NotImplementedError)
    state.inTauri = false
    expect(() => new WebSocketServer({ port: 0 })).toThrow(/ws\.WebSocketServer is not supported on Tauri.*needs the Tauri runtime/)
  })
})

describe('the ws alias', () => {
  const require = createRequire(import.meta.url)
  const shared = require('../bundler/shared.cjs')
  const { redirect, TauriElectronPlugin } = require('../webpack.cjs')

  it('the Vite plugin aliases ws to the shim', async () => {
    const tauriElectron = (await import('../vite.js')).default
    const config = tauriElectron().config({ root: nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'ws-vite-')) })
    const aliased = (id) => config.resolve.alias.find((alias) => alias.find.test?.(id))?.replacement
    expect(aliased('ws')).toBe('tauri-electron/ws')
    // Only the package itself: not its files, not packages that merely start with its name.
    expect(aliased('ws/lib/websocket.js')).toBeUndefined()
    expect(aliased('wsl-utils')).toBeUndefined()
    // CommonJS code in a build gets the class, not the module namespace.
    expect(shared.rewriteBuiltinRequires("const WebSocket = require('ws')")).toContain('m.default')
  })

  it('the webpack plugin redirects ws; require() gives the WebSocket class', () => {
    const file = redirect('ws', { userResolved: new Set() })
    expect(file).toMatch(/bundler[\\/]ws\.cjs$/)
    // A project's own alias (to the real package in a forked Node process, say) wins.
    expect(redirect('ws', { userResolved: new Set(['ws']) })).toBeNull()
    const Required = require(file)
    expect(typeof Required).toBe('function')
    expect(Required.name).toBe('WebSocket')
    expect(Required.WebSocket).toBe(Required)
    expect(Required.Server).toBe(Required.WebSocketServer)
    expect(typeof Required.createWebSocketStream).toBe('function')
    expect(Required.OPEN).toBe(1)
  })

  it('a webpack build bundles the shim, not the package\'s browser stub', async () => {
    const webpack = require('webpack')
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'ws-webpack-'))
    nodeFs.mkdirSync(nodePath.join(dir, 'src'))
    nodeFs.writeFileSync(
      nodePath.join(dir, 'src/main.js'),
      "const WebSocket = require('ws')\nimport('ws').then(({ WebSocketServer }) => { globalThis.loaded = [WebSocket.Server, WebSocketServer] })\n",
    )
    const outDir = nodePath.join(dir, 'dist')
    const stats = await new Promise((resolve, reject) =>
      webpack(
        { mode: 'development', devtool: false, context: dir, target: 'electron-main', output: { path: outDir }, plugins: [new TauriElectronPlugin({ main: './src/main.js' })], infrastructureLogging: { level: 'error' } },
        (error, result) => (error ? reject(error) : resolve(result)),
      ),
    )
    expect(stats.hasErrors() ? stats.toString({ all: false, errors: true }) : '').toBe('')
    const bundle = nodeFs.readdirSync(outDir).filter((name) => name.endsWith('.js')).map((name) => nodeFs.readFileSync(nodePath.join(outDir, name), 'utf8')).join('\n')
    for (const file of ['bundler/ws.cjs', 'src/native/ws.js', 'src/native/ws-frames.js']) expect(bundle).toContain(file)
    // The real package's browser build (what bundlers pick for a web target) is a stub that throws.
    expect(bundle).not.toContain('node_modules/ws/')
  }, 60000)

  it('the global require() serves it where the Node layer is', async () => {
    const { requireShim } = await import('../src/require.js')
    expect(() => requireShim('ws')).toThrow(/in the main process ws and /)
    const { installNodeLayer } = await import('../src/node/install.js')
    installNodeLayer({ timers: false })
    expect(requireShim('ws')).toBe(WebSocket)
    expect(requireShim('ws').Server).toBe(WebSocketServer)
  })

  it('both packages export it, and it needs no Cargo feature of its own', async () => {
    const lib = JSON.parse(nodeFs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const root = JSON.parse(nodeFs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
    expect(lib.exports['./ws']).toBe('./src/native/ws.js')
    expect(root.exports['./ws']).toBe('./packages/tauri-electron/src/native/ws.js')
    expect(nodeFs.existsSync(new URL(`../${lib.exports['./ws']}`, import.meta.url))).toBe(true)
    // ws is a devDependency for these tests only: the shim itself has no dependency on it.
    expect(lib.dependencies.ws).toBeUndefined()
    expect(lib.devDependencies.ws).toBeDefined()
    const { FEATURES } = await import('../src/native/common.js')
    expect(FEATURES.ws).toBeUndefined()
  })
})

describe('the kitchen sink\'s ws checks', () => {
  // apps/kitchen-sink/src/checks-wave-d-ws.js runs on Electron with the real
  // package (and passes on Node with it); here its imports are what the
  // bundler plugins make of them in the main process.
  it('pass on the shim, unchanged', async () => {
    vi.doMock('ws', () => wsModule)
    vi.doMock('node:http', () => ({ default: http }))
    vi.doMock('node:events', async () => await import('../src/events.js'))
    vi.stubGlobal('Buffer', ShimBuffer)
    try {
      const { waveDWsChecks } = await import('../../../apps/kitchen-sink/src/checks-wave-d-ws.js')
      expect(waveDWsChecks.length).toBeGreaterThanOrEqual(3)
      for (const { id, run } of waveDWsChecks) expect(await run(), id).toBeTypeOf('string')
      // It was the shim that listened and connected, through the socket commands.
      expect(state.calls.filter((call) => call.command === 'net_listen').length).toBeGreaterThanOrEqual(waveDWsChecks.length)
      expect(state.calls.some((call) => call.command === 'net_connect')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
      vi.doUnmock('ws')
      vi.doUnmock('node:http')
      vi.doUnmock('node:events')
    }
  })
})
