/**
 * The client side of the `ws` shim (./ws.js): the opening handshake of a
 * `new WebSocket(address)`.
 *
 * The handshake is an HTTP/1.1 upgrade written directly on a socket of the
 * `net` shim (`tls` for `wss:`), because the `http` client shim sends its
 * requests through reqwest and never exposes the connection. That keeps what
 * only a socket can do: any request header, `Origin`, client certificates,
 * `rejectUnauthorized`, the response of a refused upgrade
 * (`'unexpected-response'`) and redirects.
 *
 * Without the socket shims (tauri-plugin-electron's `node-net` feature, and
 * `node-tls` for `wss:`, are off; no Tauri; a sandboxed renderer window) the
 * connection is made by the webview's own `WebSocket` instead, wrapped in the
 * same API (`BrowserConnection`). See ./ws.js for what that cannot do.
 */
import { EventEmitter } from '../internal/emitter.js'
import { hasFeature } from '../internal/native.js'
import { inTauri, NotImplementedError, warnOnce } from '../internal/runtime.js'
import { Buffer } from '../node/buffer.js'
import { createHash, randomBytes } from '../node/crypto.js'
import { IncomingMessage, STATUS_CODES, validateHeaderName, validateHeaderValue } from '../node/http-client.js'
import * as net from '../node/net.js'
import * as tls from '../node/tls.js'
import { EMPTY_BUFFER, isBlob, isValidStatusCode, toBuffer } from './ws-frames.js'

export const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export const CLOSE_TIMEOUT = 30000

const CONNECTING = 0
const OPEN = 1
const CLOSING = 2

/** Marks this module's WebSocket class (and its subclasses), to tell it from the webview's. */
export const kShim = Symbol('tauri-electron.ws')
/** The webview's own WebSocket, as it was before any application code ran. */
const initialBrowserWebSocket = globalThis.WebSocket

/**
 * The webview's WebSocket class for the fallback, or undefined. Applications
 * sometimes assign `ws` to `globalThis.WebSocket`: falling back to that would
 * be this module calling itself, so then it is the one seen at load time.
 */
function browserWebSocket() {
  const current = globalThis.WebSocket
  const candidate = typeof current === 'function' && current[kShim] ? initialBrowserWebSocket : current
  return typeof candidate === 'function' && !candidate[kShim] ? candidate : undefined
}

const PROTOCOL_VERSIONS = [8, 13]
const SUBPROTOCOL = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/
const CRLF = '\r\n'
/** As Node's `--max-http-header-size` default. */
const MAX_HEADER_SIZE = 16 * 1024
/** Headers of which Node keeps the first value only. */
const SINGLE = new Set(['age', 'authorization', 'content-length', 'content-type', 'etag', 'expires', 'from', 'host', 'if-modified-since', 'if-unmodified-since', 'last-modified', 'location', 'max-forwards', 'proxy-authorization', 'referer', 'retry-after', 'server', 'user-agent'])

/** `Sec-WebSocket-Accept` for a `Sec-WebSocket-Key` (RFC 6455 section 4.2.2). */
export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

/** Emit `'error'` and `'close'` for a connection that never opened. */
export function emitErrorAndClose(websocket, error) {
  websocket._readyState = CLOSING
  websocket._errorEmitted = true
  try {
    websocket.emit('error', error)
  } finally {
    // Also when nobody listens for 'error' (emit throws then): the socket must not stay CONNECTING.
    websocket.emitClose()
  }
}

/** Give up the opening handshake: drop the connection, then `'error'` and `'close'`. */
export function abortHandshake(websocket, message) {
  websocket._readyState = CLOSING
  const error = new Error(message)
  const attempt = websocket._req
  websocket._req = null
  attempt?._abort()
  queueMicrotask(() => emitErrorAndClose(websocket, error))
}

// --- the request and its response ------------------------------------------------------------------

/**
 * What ws hands to `'redirect'` and `'unexpected-response'` listeners and to
 * `finishRequest` as the `http.ClientRequest` of the handshake: its headers
 * can be read and (before `end()`) changed, and it can be aborted.
 */
class HandshakeRequest extends EventEmitter {
  constructor({ path, host, protocol }) {
    super()
    this.method = 'GET'
    this.path = path
    this.host = host
    this.protocol = protocol
    this.socket = null
    this.aborted = false
    this.destroyed = false
    this.finished = false
    this.reusedSocket = false
    this._headers = new Map()
    this._send = null
    this._onDestroy = null
  }

  setHeader(name, value) {
    if (this.finished) throw Object.assign(new Error('Cannot set headers after they are sent to the client'), { code: 'ERR_HTTP_HEADERS_SENT' })
    validateHeaderName(name)
    for (const item of [value].flat()) validateHeaderValue(name, item)
    this._headers.set(String(name).toLowerCase(), [String(name), value])
    return this
  }

  getHeader(name) {
    return this._headers.get(String(name).toLowerCase())?.[1]
  }

  getHeaders() {
    const out = Object.create(null)
    for (const [key, [, value]] of this._headers) out[key] = value
    return out
  }

  getHeaderNames() {
    return [...this._headers.keys()]
  }

  getRawHeaderNames() {
    return [...this._headers.values()].map(([name]) => name)
  }

  hasHeader(name) {
    return this._headers.has(String(name).toLowerCase())
  }

  removeHeader(name) {
    if (this.finished) throw Object.assign(new Error('Cannot remove headers after they are sent to the client'), { code: 'ERR_HTTP_HEADERS_SENT' })
    this._headers.delete(String(name).toLowerCase())
  }

  /** Send the request (a handshake has no body). */
  end() {
    if (this.finished || this.destroyed) return this
    this.finished = true
    this._send?.()
    return this
  }

  abort() {
    if (this.aborted) return
    this.aborted = true
    this.emit('abort')
    this.destroy()
  }

  destroy(error) {
    if (this.destroyed) return this
    this.destroyed = true
    this.socket?.destroy()
    this._onDestroy?.(error)
    queueMicrotask(() => this.emit('close'))
    return this
  }

  /** The request line and headers. */
  _head() {
    const lines = [`GET ${this.path} HTTP/1.1`]
    for (const [name, value] of this._headers.values()) for (const item of [value].flat()) lines.push(`${name}: ${item}`)
    return lines.join(CRLF) + CRLF + CRLF
  }
}

function parseHeaders(lines) {
  const headers = {}
  const rawHeaders = []
  for (const line of lines) {
    const index = line.indexOf(':')
    if (index <= 0) throw new Error('Parse Error: Invalid header value char')
    const name = line.slice(0, index).trim()
    const value = line.slice(index + 1).trim()
    rawHeaders.push(name, value)
    const key = name.toLowerCase()
    if (key === 'set-cookie') headers[key] = [...(headers[key] ?? []), value]
    else if (!(key in headers)) headers[key] = value
    else if (!SINGLE.has(key)) headers[key] = `${headers[key]}, ${value}`
  }
  return { headers, rawHeaders }
}

/** The response head as Node's IncomingMessage. */
function parseResponse(head, socket) {
  const [statusLine, ...headerLines] = head.split(CRLF)
  const match = /^HTTP\/(\d)\.(\d) (\d{3})(?: (.*))?$/.exec(statusLine)
  if (!match) throw Object.assign(new Error('Parse Error: Expected HTTP/'), { code: 'HPE_INVALID_CONSTANT' })
  const res = new IncomingMessage(null)
  res.httpVersionMajor = Number(match[1])
  res.httpVersionMinor = Number(match[2])
  res.httpVersion = `${match[1]}.${match[2]}`
  res.statusCode = Number(match[3])
  res.statusMessage = match[4] ?? STATUS_CODES[res.statusCode] ?? ''
  Object.assign(res, parseHeaders(headerLines))
  res.socket = socket
  res.connection = socket
  return res
}

/**
 * Deliver the body of a response that is not an upgrade through `res`
 * (`Content-Length`, chunked, or everything until the server closes), then
 * drop the connection: nothing else is sent on it.
 */
function readBody(res, socket, rest) {
  const chunked = /\bchunked\b/i.test(String(res.headers['transfer-encoding'] ?? ''))
  const declared = res.headers['content-length'] === undefined ? NaN : Number(res.headers['content-length'])
  let remaining = [204, 304].includes(res.statusCode) ? 0 : chunked ? 0 : Number.isFinite(declared) ? declared : Infinity
  let pending = EMPTY_BUFFER // chunked: bytes not yet decoded
  let chunkedDone = false

  const finish = () => {
    if (res.complete) return
    res.complete = true
    res.push(null)
    socket.removeListener('data', onData)
    socket.destroy()
  }
  const decodeChunks = () => {
    while (!chunkedDone) {
      if (remaining > 0) {
        if (!pending.length) return
        const take = Math.min(remaining, pending.length)
        res.push(pending.subarray(0, take))
        pending = pending.subarray(take)
        remaining -= take
        if (remaining > 0) return
        remaining = -2 // the CRLF after the chunk's data
      }
      if (remaining === -2) {
        if (pending.length < 2) return
        pending = pending.subarray(2)
        remaining = 0
      }
      const end = pending.indexOf(CRLF)
      if (end === -1) return
      const size = parseInt(pending.subarray(0, end).toString('latin1'), 16)
      pending = pending.subarray(end + 2)
      // Trailers are not reported: the last chunk ends the body.
      if (!(size > 0)) chunkedDone = true
      else remaining = size
    }
    finish()
  }
  function onData(chunk) {
    if (chunked) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
      decodeChunks()
      return
    }
    const take = Math.min(remaining, chunk.length)
    if (take) res.push(take === chunk.length ? chunk : chunk.subarray(0, take))
    remaining -= take
    if (remaining === 0) finish()
  }

  socket.on('data', onData)
  socket.once('close', () => {
    if (res.complete) return
    // A body without a length ends when the server closes; any other is cut short.
    if (!chunked && remaining === Infinity) return finish()
    res.aborted = true
    res.emit('aborted')
    res.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))
  })
  if (rest.length) onData(rest)
  else if (!chunked && remaining === 0) finish()
}

// --- connecting ---------------------------------------------------------------------------------------

/**
 * Start connecting `websocket` to `address`. Throws what ws throws from the
 * constructor (an invalid URL, protocol version or subprotocol list);
 * everything later is reported through events.
 *
 * @returns {object} the options with ws's defaults filled in
 */
export function initAsClient(websocket, address, protocols, options) {
  const opts = {
    allowSynchronousEvents: true,
    autoPong: true,
    closeTimeout: CLOSE_TIMEOUT,
    protocolVersion: PROTOCOL_VERSIONS[1],
    maxBufferedChunks: 256 * 1024,
    maxFragments: 16 * 1024,
    maxPayload: 100 * 1024 * 1024,
    maxPendingAutoPongs: 60,
    skipUTF8Validation: false,
    perMessageDeflate: true,
    followRedirects: false,
    maxRedirects: 10,
    ...options,
  }
  if (!PROTOCOL_VERSIONS.includes(opts.protocolVersion)) {
    throw new RangeError(`Unsupported protocol version: ${opts.protocolVersion} (supported versions: ${PROTOCOL_VERSIONS.join(', ')})`)
  }
  const protocolSet = new Set()
  for (const protocol of protocols) {
    if (typeof protocol !== 'string' || !SUBPROTOCOL.test(protocol) || protocolSet.has(protocol)) {
      throw new SyntaxError('An invalid or duplicated subprotocol was specified')
    }
    protocolSet.add(protocol)
  }
  // The caller's headers, lower-cased so that a redirect can drop some of them by name.
  const headers = {}
  for (const [name, value] of Object.entries(opts.headers ?? {})) headers[name.toLowerCase()] = [name, value]
  attempt(websocket, address, { opts, protocols, protocolSet, headers, original: null })
  return opts
}

/** One handshake: the first, or the next after a redirect. */
function attempt(websocket, address, state) {
  const { opts, protocols, protocolSet } = state
  const first = websocket._redirects === 0
  /** Errors of the first handshake are thrown by the constructor; later ones have nobody to catch them. */
  const refuse = (error) => {
    if (first) throw error
    emitErrorAndClose(websocket, error)
  }

  let url
  if (address instanceof URL) url = address
  else {
    try {
      url = new URL(address)
    } catch {
      return refuse(new SyntaxError(`Invalid URL: ${address}`))
    }
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    url = new URL(url)
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  }
  websocket._url = url.href

  const isSecure = url.protocol === 'wss:'
  const isIpc = url.protocol === 'ws+unix:'
  if (url.protocol !== 'ws:' && !isSecure && !isIpc) {
    return refuse(new SyntaxError('The URL\'s protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"'))
  }
  if (isIpc && !url.pathname) return refuse(new SyntaxError("The URL's pathname is empty"))
  if (url.hash) return refuse(new SyntaxError('The URL contains a fragment identifier'))

  const defaultPort = isSecure ? 443 : 80
  const port = url.port || defaultPort
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  let path = url.pathname + url.search
  let socketPath
  if (isIpc) {
    // ws+unix:///path/to.sock:/request/path
    const index = path.indexOf(':')
    socketPath = index === -1 ? path : path.slice(0, index)
    path = index === -1 ? '' : path.slice(index + 1)
  }
  let auth = url.username || url.password ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}` : undefined

  // What a redirect may take along (curl's rules, as in ws): credentials stay
  // with the host they were given for, and never move from wss: to ws:.
  const dropped = new Set()
  if (opts.followRedirects) {
    const hostOrSocketPath = isIpc ? socketPath : url.host
    if (first) {
      state.original = { ipc: isIpc, secure: isSecure, hostOrSocketPath }
    } else if (websocket.listenerCount('redirect') === 0) {
      const sameHost = isIpc === state.original.ipc && hostOrSocketPath === state.original.hostOrSocketPath
      if (!sameHost || (state.original.secure && !isSecure)) {
        dropped.add('authorization').add('cookie')
        if (!sameHost) dropped.add('host')
        auth = undefined
      }
    }
    // The first Authorization wins and is kept for the redirects that may carry it.
    if (auth && !state.headers.authorization) state.headers.authorization = ['Authorization', `Basic ${Buffer.from(auth).toString('base64')}`]
  }

  const key = randomBytes(16).toString('base64')
  const req = new HandshakeRequest({ path: path || '/', host, protocol: isSecure ? 'https:' : 'http:' })
  try {
    for (const [lower, [name, value]] of Object.entries(state.headers)) if (!dropped.has(lower) && value !== undefined) req.setHeader(name, value)
    req.setHeader('Sec-WebSocket-Version', opts.protocolVersion)
    req.setHeader('Sec-WebSocket-Key', key)
    req.setHeader('Connection', 'Upgrade')
    req.setHeader('Upgrade', 'websocket')
    // permessage-deflate is not implemented, so it is never offered (no Sec-WebSocket-Extensions).
    if (protocols.length) req.setHeader('Sec-WebSocket-Protocol', protocols.join(','))
    if (opts.origin) req.setHeader(opts.protocolVersion < 13 ? 'Sec-WebSocket-Origin' : 'Origin', opts.origin)
    if (auth && !req.hasHeader('authorization')) req.setHeader('Authorization', `Basic ${Buffer.from(auth).toString('base64')}`)
    if (!req.hasHeader('host')) {
      const name = isIpc ? 'localhost' : url.hostname
      req.setHeader('Host', Number(port) === defaultPort ? name : `${name}:${port}`)
    }
  } catch (error) {
    return refuse(error)
  }

  // The webview's WebSocket instead of a socket, where there are none.
  const useBrowser = () => {
    websocket._req = null
    connectWithBrowser(websocket, url, protocols, opts, state)
  }
  if (!isIpc && !opts.createConnection && browserWebSocket() && (!inTauri || !hasFeature(isSecure ? 'node-tls' : 'node-net'))) {
    return useBrowser()
  }

  let socket
  try {
    const connectOptions = { ...opts, host, port, path: socketPath, timeout: undefined, headers: undefined }
    if (opts.createConnection) socket = opts.createConnection(connectOptions)
    else socket = isSecure ? tls.connect(connectOptions) : net.connect(connectOptions)
  } catch (error) {
    if (error instanceof NotImplementedError && !isIpc && browserWebSocket()) return useBrowser()
    return refuse(error)
  }

  let done = false // this handshake was decided (opened, failed, redirected or aborted)
  let responded = false
  let buffered = EMPTY_BUFFER
  let timer = null
  const settle = () => {
    done = true
    clearTimeout(timer)
    socket.removeListener('data', onData)
    socket.removeListener('error', onError)
    socket.removeListener('close', onClose)
  }
  const fail = (error) => {
    if (done) return
    settle()
    socket.on('error', () => {})
    socket.destroy()
    websocket._req = null
    emitErrorAndClose(websocket, error)
  }
  function onError(error) {
    if (done) return
    // The socket shims refused (feature off although the plugin did not say so, a sandboxed renderer).
    if (error instanceof NotImplementedError && !responded && !isIpc && !opts.createConnection && browserWebSocket()) {
      settle()
      socket.on('error', () => {})
      return useBrowser()
    }
    fail(error)
  }
  function onClose() {
    // 'close' may come before the socket's 'error' (which of the two a destroyed stream emits first depends on the runtime's nextTick).
    onError(socket.errored ?? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
  }
  function onData(chunk) {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
    const end = buffered.indexOf(CRLF + CRLF)
    if (end === -1) {
      if (buffered.length > MAX_HEADER_SIZE) fail(Object.assign(new Error('Parse Error: Header overflow'), { code: 'HPE_HEADER_OVERFLOW' }))
      return
    }
    let res
    try {
      res = parseResponse(buffered.subarray(0, end).toString('latin1'), socket)
    } catch (error) {
      return fail(error)
    }
    responded = true
    clearTimeout(timer)
    onResponse(res, buffered.subarray(end + 4))
  }

  function onResponse(res, rest) {
    if (res.statusCode === 101) return onUpgrade(res, rest)
    const location = res.headers.location
    if (location && opts.followRedirects && res.statusCode >= 300 && res.statusCode < 400) {
      if (++websocket._redirects > opts.maxRedirects) return abortHandshake(websocket, 'Maximum redirects exceeded')
      settle()
      socket.on('error', () => {})
      socket.destroy()
      websocket._req = null
      let next
      try {
        next = new URL(location, url)
      } catch {
        return emitErrorAndClose(websocket, new SyntaxError(`Invalid URL: ${location}`))
      }
      return attempt(websocket, next, state)
    }
    // Not an upgrade: the listener gets the response (and reads its body), or the handshake fails.
    socket.removeListener('data', onData)
    socket.removeListener('close', onClose)
    readBody(res, socket, rest)
    if (!websocket.emit('unexpected-response', req, res)) abortHandshake(websocket, `Unexpected server response: ${res.statusCode}`)
  }

  function onUpgrade(res, rest) {
    res.complete = true
    res.push(null)
    websocket.emit('upgrade', res)
    // A listener may have closed the connection.
    if (websocket.readyState !== CONNECTING) return

    const upgrade = res.headers.upgrade
    if (upgrade === undefined || upgrade.toLowerCase() !== 'websocket') return abortHandshake(websocket, 'Invalid Upgrade header')
    if (res.headers['sec-websocket-accept'] !== acceptKey(key)) return abortHandshake(websocket, 'Invalid Sec-WebSocket-Accept header')

    const serverProtocol = res.headers['sec-websocket-protocol']
    let protocolError
    if (serverProtocol !== undefined) {
      if (!protocolSet.size) protocolError = 'Server sent a subprotocol but none was requested'
      else if (!protocolSet.has(serverProtocol)) protocolError = 'Server sent an invalid subprotocol'
    } else if (protocolSet.size) {
      protocolError = 'Server sent no subprotocol'
    }
    if (protocolError) return abortHandshake(websocket, protocolError)
    if (serverProtocol) websocket._protocol = serverProtocol

    if (res.headers['sec-websocket-extensions'] !== undefined) {
      return abortHandshake(websocket, 'Server sent a Sec-WebSocket-Extensions header but no extension was requested')
    }

    settle()
    websocket._req = null
    websocket.setSocket(socket, rest, {
      generateMask: opts.generateMask,
      maxBufferedChunks: opts.maxBufferedChunks,
      maxFragments: opts.maxFragments,
      maxPayload: opts.maxPayload,
      skipUTF8Validation: opts.skipUTF8Validation,
    })
  }

  socket.on('data', onData)
  socket.on('error', onError)
  socket.on('close', onClose)

  req.socket = socket
  req._abort = () => {
    if (!done) settle()
    socket.on('error', () => {})
    socket.destroy()
  }
  // Writes wait in the socket until it is connected (and, for wss:, until the certificate was accepted).
  req._send = () => socket.write(req._head(), 'latin1')
  // The application destroyed the request itself (in a 'redirect' or 'unexpected-response' listener).
  req._onDestroy = (error) => {
    if (websocket._req !== req || websocket.readyState !== CONNECTING) return
    if (!done) settle()
    if (!error && responded) return
    websocket._req = null
    websocket._readyState = CLOSING
    queueMicrotask(() => emitErrorAndClose(websocket, error ?? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })))
  }
  websocket._req = req

  if (opts.handshakeTimeout) {
    timer = setTimeout(() => {
      if (!done && websocket._req === req) abortHandshake(websocket, 'Opening handshake has timed out')
    }, opts.handshakeTimeout)
  }
  if (!first) websocket.emit('redirect', websocket.url, req)
  if (opts.finishRequest) opts.finishRequest(req, websocket)
  else req.end()
}

// --- the webview's WebSocket ---------------------------------------------------------------------

/** Close codes the browser API lets a script send. */
const browserCloseCode = (code) => code === 1000 || (code >= 3000 && code <= 4999)

/**
 * A connection carried by the webview's `WebSocket`, for a `WebSocket` of
 * this module that could not get a socket. It keeps ws's events and methods;
 * what a browser does not expose is documented in ./ws.js.
 */
class BrowserConnection {
  constructor(websocket, native, opts) {
    this._websocket = websocket
    this._native = native
    this._paused = false
    this._queue = [] // events that arrived while paused
    this._fragments = null // parts of a message sent with fin: false
    this._timer = null
    native.binaryType = 'arraybuffer'

    native.onopen = () => {
      clearTimeout(this._timer)
      websocket._req = null
      websocket._protocol = native.protocol ?? ''
      websocket._readyState = OPEN
      websocket.emit('open')
    }
    native.onmessage = (event) => this._deliver(() => this._onMessage(event.data))
    native.onerror = () => {
      if (websocket._errorEmitted) return
      websocket._errorEmitted = true
      // Browsers do not say why (deliberately: it would leak what is reachable).
      const opened = websocket.readyState !== CONNECTING
      websocket.emit('error', new Error(opened ? 'WebSocket error' : `WebSocket connection to '${websocket.url}' failed`))
    }
    native.onclose = (event) => this._deliver(() => this._onClose(event))
    if (opts.handshakeTimeout) {
      this._timer = setTimeout(() => {
        if (websocket.readyState === CONNECTING) abortHandshake(websocket, 'Opening handshake has timed out')
      }, opts.handshakeTimeout)
    }
  }

  get bufferedAmount() {
    return this._native.bufferedAmount
  }

  get extensions() {
    return this._native.extensions ?? ''
  }

  /** Run now, or after `resume()`: a browser cannot stop reading, so what arrives while paused is kept. */
  _deliver(event) {
    if (this._paused) this._queue.push(event)
    else event()
  }

  _onMessage(data) {
    const websocket = this._websocket
    if (typeof data === 'string') return websocket.emit('message', Buffer.from(data), false)
    const type = websocket.binaryType
    if (type === 'arraybuffer') websocket.emit('message', data, true)
    else if (type === 'blob') websocket.emit('message', new Blob([data]), true)
    else if (type === 'fragments') websocket.emit('message', [Buffer.from(data)], true)
    else websocket.emit('message', Buffer.from(data), true)
  }

  _onClose(event) {
    const websocket = this._websocket
    this._detach()
    websocket._req = null
    websocket._closeCode = event.code ?? 1006
    websocket._closeMessage = event.reason ? Buffer.from(event.reason) : EMPTY_BUFFER
    websocket._closeFrameReceived = websocket._closeFrameSent = Boolean(event.wasClean)
    websocket.emitClose()
  }

  _detach() {
    clearTimeout(this._timer)
    const native = this._native
    native.onopen = native.onmessage = native.onerror = native.onclose = null
  }

  /** The handshake was given up (close() / terminate() while connecting, a timeout). */
  _abort() {
    this._detach()
    try {
      this._native.close()
    } catch {
      // Already closed.
    }
  }

  send(data, options, callback) {
    const binary = options.binary ?? typeof data !== 'string'
    if (isBlob(data) && options.fin !== false && !this._fragments && binary) return this._send(data, callback)
    if (isBlob(data)) {
      // The browser reads Blobs itself, but not as text or as part of a message: read it first.
      data.arrayBuffer().then((bytes) => this.send(Buffer.from(bytes), options, callback), (error) => callback?.(error))
      return
    }
    const bytes = typeof data === 'string' ? Buffer.from(data) : toBuffer(data)
    if (options.fin === false || this._fragments) {
      // The browser API has no fragments: the parts are sent as one message when the last one comes.
      this._fragments ??= { binary, parts: [] }
      this._fragments.parts.push(bytes)
      if (options.fin === false) return void (callback && queueMicrotask(() => callback()))
      const { binary: first, parts } = this._fragments
      this._fragments = null
      const whole = Buffer.concat(parts)
      return this._send(first ? whole : whole.toString(), callback)
    }
    this._send(binary ? bytes : typeof data === 'string' ? data : bytes.toString(), callback)
  }

  _send(payload, callback) {
    try {
      this._native.send(payload)
    } catch (error) {
      if (callback) queueMicrotask(() => callback(error))
      return
    }
    // The browser does not report when the bytes left.
    if (callback) queueMicrotask(() => callback())
  }

  /** Browsers neither send pings nor show the ones they answer: only the callback runs. */
  ping(callback) {
    if (callback) queueMicrotask(() => callback())
  }

  close(code, reason) {
    const websocket = this._websocket
    if (websocket.readyState === CLOSING) return
    if (code !== undefined && (typeof code !== 'number' || !isValidStatusCode(code))) throw new TypeError('First argument must be a valid error code number')
    const text = reason === undefined ? undefined : typeof reason === 'string' ? reason : Buffer.from(reason).toString()
    if (text !== undefined && Buffer.byteLength(text) > 123) throw new RangeError('The message must not be greater than 123 bytes')
    websocket._readyState = CLOSING
    // A script may only send 1000 and 3000 to 4999; the other codes ws accepts become 1000.
    if (code === undefined) this._native.close()
    else this._native.close(browserCloseCode(code) ? code : 1000, text ?? '')
  }

  /** A browser cannot drop the connection: it is closed normally and reported as gone at once. */
  terminate() {
    const websocket = this._websocket
    websocket._readyState = CLOSING
    this._abort()
    this._queue = []
    queueMicrotask(() => websocket.emitClose())
  }

  pause() {
    this._paused = true
  }

  resume() {
    this._paused = false
    while (!this._paused && this._queue.length) this._queue.shift()()
  }
}

function connectWithBrowser(websocket, url, protocols, opts, state) {
  const lost = ['headers', 'origin', 'ca', 'cert', 'key', 'pfx'].filter((name) => (name === 'headers' ? Object.keys(state.headers).length > 0 : opts[name] !== undefined))
  if (opts.rejectUnauthorized === false) lost.push('rejectUnauthorized')
  if (lost.length) {
    const feature = url.protocol === 'wss:' ? '"node-net" and "node-tls" features' : '"node-net" feature'
    warnOnce(`ws:fallback:${lost.join()}`, `ws: the webview's WebSocket carries this connection, so the option${lost.length > 1 ? 's' : ''} ${lost.join(', ')} cannot be applied. Enable the ${feature} of tauri-plugin-electron for ws's full client.`)
  }
  let native
  try {
    // Credentials in the URL are a SyntaxError for browsers; they could only travel in a header.
    const target = new URL(url)
    target.username = target.password = ''
    native = new (browserWebSocket())(target.href, protocols)
  } catch (error) {
    websocket._readyState = CLOSING
    queueMicrotask(() => emitErrorAndClose(websocket, error))
    return
  }
  const connection = new BrowserConnection(websocket, native, opts)
  websocket._browser = connection
  websocket._req = connection
}
