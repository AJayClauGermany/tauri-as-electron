/**
 * The server side of the `ws` shim (./ws.js): `WebSocketServer`, on the
 * `'upgrade'` event of the `http` / `https` server shims (and so on
 * tauri-plugin-electron's `node-net` feature; there is no other way to
 * accept connections in a webview).
 *
 * It answers the opening handshake the way ws does (the same checks in the
 * same order, the same refusals) and hands the socket to a `WebSocket`.
 */
import { EventEmitter } from '../internal/emitter.js'
import { hasFeature, featureError } from '../internal/native.js'
import { inTauri } from '../internal/runtime.js'
import { noTauri } from '../internal/node-bridge.js'
import { Buffer } from '../node/buffer.js'
import { STATUS_CODES } from '../node/http-client.js'
import { createServer } from '../node/http-server.js'
import { CLOSE_TIMEOUT, acceptKey } from './ws-client.js'
import { WebSocket, kWebSocket } from './ws-websocket.js'

const KEY = /^[+/0-9A-Za-z]{22}==$/
const TOKEN = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/

const RUNNING = 0
const CLOSING = 1
const CLOSED = 2

/** The subprotocols of a `Sec-WebSocket-Protocol` header; throws a SyntaxError for a malformed or repeating list. */
export function parseSubprotocols(header) {
  const protocols = new Set()
  for (const part of header.split(',')) {
    const protocol = part.replace(/^[ \t]+|[ \t]+$/g, '')
    if (!TOKEN.test(protocol)) throw new SyntaxError(protocol ? `Unexpected character in "${protocol}"` : 'Unexpected end of input')
    if (protocols.has(protocol)) throw new SyntaxError(`The "${protocol}" subprotocol is duplicated`)
    protocols.add(protocol)
  }
  return protocols
}

/** ws's WebSocketServer. */
export class WebSocketServer extends EventEmitter {
  /**
   * @param {object} options one of `port` (with `host`, `backlog`), `server` or `noServer`, and `path`,
   *   `verifyClient`, `handleProtocols`, `clientTracking`, `maxPayload`, `skipUTF8Validation`, `autoPong`,
   *   `closeTimeout`, `WebSocket`; `perMessageDeflate` is accepted and never negotiated
   * @param {() => void} [callback] a 'listening' listener for the server `port` creates
   */
  constructor(options, callback) {
    super()
    options = {
      allowSynchronousEvents: true,
      autoPong: true,
      maxBufferedChunks: 256 * 1024,
      maxFragments: 16 * 1024,
      maxPayload: 100 * 1024 * 1024,
      maxPendingAutoPongs: 60,
      skipUTF8Validation: false,
      perMessageDeflate: false,
      handleProtocols: null,
      clientTracking: true,
      closeTimeout: CLOSE_TIMEOUT,
      verifyClient: null,
      noServer: false,
      backlog: null,
      server: null,
      host: null,
      path: null,
      port: null,
      WebSocket,
      ...options,
    }

    if (
      (options.port == null && !options.server && !options.noServer) ||
      (options.port != null && (options.server || options.noServer)) ||
      (options.server && options.noServer)
    ) {
      throw new TypeError('One and only one of the "port", "server", or "noServer" options must be specified')
    }

    if (options.port != null) {
      // Listening needs Rust's sockets: say so in ws's name, not as a failure inside net.
      if (!inTauri) throw noTauri('ws.WebSocketServer', 'net', 'node-net')
      if (!hasFeature('node-net')) throw featureError('ws.WebSocketServer', 'node-net')
      this._server = createServer((req, res) => {
        const body = STATUS_CODES[426]
        res.writeHead(426, { 'Content-Length': body.length, 'Content-Type': 'text/plain' })
        res.end(body)
      })
      this._server.listen(options.port, options.host, options.backlog, callback)
    } else if (options.server) {
      this._server = options.server
    }

    if (this._server) {
      const server = this._server
      const listeners = {
        listening: this.emit.bind(this, 'listening'),
        error: this.emit.bind(this, 'error'),
        upgrade: (req, socket, head) => this.handleUpgrade(req, socket, head, this.emit.bind(this, 'connection')),
      }
      for (const [event, listener] of Object.entries(listeners)) server.on(event, listener)
      this._removeListeners = () => {
        for (const [event, listener] of Object.entries(listeners)) server.removeListener(event, listener)
      }
    }

    if (options.perMessageDeflate === true) options.perMessageDeflate = {}
    if (options.clientTracking) {
      /** The open connections (with `clientTracking`, the default). */
      this.clients = new Set()
      this._shouldEmitClose = false
    }
    this.options = options
    this._state = RUNNING
  }

  /** The address of the underlying server (`null` after `close()`); throws in `noServer` mode. */
  address() {
    if (this.options.noServer) throw new Error('The server is operating in "noServer" mode')
    if (!this._server) return null
    return this._server.address()
  }

  /**
   * Stop accepting connections. Open connections are not closed (close the
   * `clients`); 'close' is emitted once they are gone. A server passed as
   * `server` is left running.
   */
  close(cb) {
    if (this._state === CLOSED) {
      if (cb) this.once('close', () => cb(new Error('The server is not running')))
      queueMicrotask(() => emitClose(this))
      return
    }
    if (cb) this.once('close', cb)
    if (this._state === CLOSING) return
    this._state = CLOSING

    if (this.options.noServer || this.options.server) {
      if (this._server) {
        this._removeListeners()
        this._removeListeners = this._server = null
      }
      if (this.clients?.size) this._shouldEmitClose = true
      else queueMicrotask(() => emitClose(this))
    } else {
      const server = this._server
      this._removeListeners()
      this._removeListeners = this._server = null
      server.close(() => emitClose(this))
    }
  }

  /** Whether a request is for this server: its path matches the `path` option, if there is one. */
  shouldHandle(req) {
    if (this.options.path) {
      const index = req.url.indexOf('?')
      const pathname = index !== -1 ? req.url.slice(0, index) : req.url
      if (pathname !== this.options.path) return false
    }
    return true
  }

  /**
   * Answer an HTTP upgrade request (the arguments of an http server's
   * 'upgrade' event) and call `cb(websocket, request)` with the connection.
   */
  handleUpgrade(req, socket, head, cb) {
    socket.on('error', socketOnError)

    const key = req.headers['sec-websocket-key']
    const upgrade = req.headers.upgrade
    const version = req.headers['sec-websocket-version']

    if (req.method !== 'GET') return abortHandshakeOrEmitwsClientError(this, req, socket, 405, 'Invalid HTTP method')
    if (upgrade === undefined || upgrade.toLowerCase() !== 'websocket') {
      return abortHandshakeOrEmitwsClientError(this, req, socket, 400, 'Invalid Upgrade header')
    }
    if (key === undefined || !KEY.test(key)) {
      return abortHandshakeOrEmitwsClientError(this, req, socket, 400, 'Missing or invalid Sec-WebSocket-Key header')
    }
    if (version !== '13' && version !== '8') {
      return abortHandshakeOrEmitwsClientError(this, req, socket, 400, 'Missing or invalid Sec-WebSocket-Version header', { 'Sec-WebSocket-Version': '13, 8' })
    }
    if (!this.shouldHandle(req)) return abortHandshake(socket, 400)

    let protocols = new Set()
    if (req.headers['sec-websocket-protocol'] !== undefined) {
      try {
        protocols = parseSubprotocols(req.headers['sec-websocket-protocol'])
      } catch {
        return abortHandshakeOrEmitwsClientError(this, req, socket, 400, 'Invalid Sec-WebSocket-Protocol header')
      }
    }
    // Sec-WebSocket-Extensions is not looked at: permessage-deflate is never accepted, and an offer may be ignored.

    if (this.options.verifyClient) {
      const info = {
        origin: req.headers[version === '8' ? 'sec-websocket-origin' : 'origin'],
        secure: Boolean(req.socket.authorized || req.socket.encrypted),
        req,
      }
      if (this.options.verifyClient.length === 2) {
        this.options.verifyClient(info, (verified, code, message, headers) => {
          if (!verified) return abortHandshake(socket, code || 401, message, headers)
          this.completeUpgrade({}, key, protocols, req, socket, head, cb)
        })
        return
      }
      if (!this.options.verifyClient(info)) return abortHandshake(socket, 401)
    }
    this.completeUpgrade({}, key, protocols, req, socket, head, cb)
  }

  /** Send the 101 response and turn the socket into a WebSocket (ws's signature; `extensions` is always empty here). */
  completeUpgrade(extensions, key, protocols, req, socket, head, cb) {
    // The client gave up while verifyClient was deciding.
    if (!socket.readable || !socket.writable) return socket.destroy()
    if (socket[kWebSocket]) {
      throw new Error('server.handleUpgrade() was called more than once with the same socket, possibly due to a misconfiguration')
    }
    if (this._state > RUNNING) return abortHandshake(socket, 503)

    const headers = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptKey(key)}`]
    const ws = new this.options.WebSocket(null, undefined, this.options)

    if (protocols.size) {
      // Without handleProtocols, the client's first choice.
      const protocol = this.options.handleProtocols ? this.options.handleProtocols(protocols, req) : protocols.values().next().value
      if (protocol) {
        headers.push(`Sec-WebSocket-Protocol: ${protocol}`)
        ws._protocol = protocol
      }
    }

    // Listeners may add headers (cookies, say) to the array.
    this.emit('headers', headers, req)
    socket.write(headers.concat('\r\n').join('\r\n'))
    socket.removeListener('error', socketOnError)

    ws.setSocket(socket, head, {
      maxBufferedChunks: this.options.maxBufferedChunks,
      maxFragments: this.options.maxFragments,
      maxPayload: this.options.maxPayload,
      skipUTF8Validation: this.options.skipUTF8Validation,
    })

    if (this.clients) {
      this.clients.add(ws)
      ws.on('close', () => {
        this.clients.delete(ws)
        if (this._shouldEmitClose && !this.clients.size) queueMicrotask(() => emitClose(this))
      })
    }
    cb(ws, req)
  }
}

function emitClose(server) {
  server._state = CLOSED
  server.emit('close')
}

function socketOnError() {
  this.destroy()
}

/** Refuse the upgrade with an HTTP response, then close the connection. */
function abortHandshake(socket, code, message, headers) {
  message = message || STATUS_CODES[code]
  headers = { Connection: 'close', 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(message), ...headers }
  socket.once('finish', () => socket.destroy())
  socket.end(`HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\n${Object.keys(headers).map((name) => `${name}: ${headers[name]}`).join('\r\n')}\r\n\r\n${message}`)
}

/** A malformed handshake: the application's 'wsClientError' listener answers it, or a 4xx does. */
function abortHandshakeOrEmitwsClientError(server, req, socket, code, message, headers) {
  if (server.listenerCount('wsClientError')) server.emit('wsClientError', new Error(message), socket, req)
  else abortHandshake(socket, code, message, headers)
}
