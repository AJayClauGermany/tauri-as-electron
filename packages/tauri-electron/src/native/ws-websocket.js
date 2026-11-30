/**
 * The `WebSocket` class of the `ws` shim (./ws.js), for both ends of a
 * connection: clients connect in ./ws-client.js, servers hand over the
 * upgraded socket in ./ws-server.js, and from `setSocket()` on both are the
 * same thing: frames (./ws-frames.js) on a duplex socket.
 *
 * The behaviour follows ws 8: the same events in the same order, the same
 * state changes around the closing handshake, the same error messages.
 */
import { EventEmitter } from '../internal/emitter.js'
import { Buffer } from '../node/buffer.js'
import { Duplex } from '../node/stream.js'
import { setImmediate } from '../node/timers.js'
import { BINARY_TYPES, EMPTY_BUFFER, Receiver, Sender, isBlob, kStatusCode, toBuffer } from './ws-frames.js'
import { abortHandshake, initAsClient, kShim } from './ws-client.js'

const READY_STATES = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']
const CONNECTING = 0
const OPEN = 1
const CLOSING = 2
const CLOSED = 3

/** The WebSocket a socket belongs to, until the socket closes. */
export const kWebSocket = Symbol('websocket')
const kForOnEventAttribute = Symbol('kIsForOnEventAttribute')
const kListener = Symbol('kListener')

const NOOP = () => {}
const CLOSED_EARLY = 'WebSocket was closed before the connection was established'

/** ws's WebSocket: a client (`new WebSocket(address)`) or a connection a WebSocketServer accepted. */
export class WebSocket extends EventEmitter {
  /**
   * @param {string|URL|null} address the URL to connect to (`null`: the server side, used by WebSocketServer)
   * @param {string|string[]} [protocols] the subprotocols to offer
   * @param {object} [options]
   */
  constructor(address, protocols, options) {
    super()
    this._binaryType = BINARY_TYPES[0]
    this._bufferedAmount = 0
    this._closeCode = 1006
    this._closeFrameReceived = false
    this._closeFrameSent = false
    this._closeMessage = EMPTY_BUFFER
    this._closeTimer = null
    this._errorEmitted = false
    this._extensions = {}
    this._paused = false
    this._protocol = ''
    this._readyState = CONNECTING
    this._receiver = null
    this._sender = null
    this._socket = null
    /** The webview's WebSocket carrying this connection, where there are no sockets (./ws-client.js). */
    this._browser = null
    this._head = null
    this._req = null

    if (address !== null) {
      this._isServer = false
      this._redirects = 0
      if (protocols === undefined) {
        protocols = options?.protocols === undefined ? [] : [options.protocols].flat()
      } else if (!Array.isArray(protocols)) {
        if (typeof protocols === 'object' && protocols !== null) {
          // new WebSocket(address, options)
          options = protocols
          protocols = options.protocols === undefined ? [] : [options.protocols].flat()
        } else {
          protocols = [protocols]
        }
      }
      options = initAsClient(this, address, protocols, options)
    } else {
      this._isServer = true
      options = options ?? {}
    }

    this._autoPong = Boolean(options.autoPong)
    this._pendingAutoPongs = 0
    this._maxPendingAutoPongs = options.maxPendingAutoPongs | 0
    this._closeTimeout = options.closeTimeout
  }

  /** What binary messages arrive as: 'nodebuffer' (the default), 'arraybuffer', 'fragments' or 'blob'. */
  get binaryType() {
    return this._binaryType
  }

  set binaryType(type) {
    if (!BINARY_TYPES.includes(type)) return
    this._binaryType = type
    if (this._receiver) this._receiver._binaryType = type
  }

  /** Bytes accepted by `send()` that the socket has not written yet. */
  get bufferedAmount() {
    if (this._browser) return this._browser.bufferedAmount
    if (!this._socket) return this._bufferedAmount
    return (this._socket.writableLength ?? 0) + this._sender.bufferedBytes
  }

  get extensions() {
    if (this._browser) return this._browser.extensions
    return Object.keys(this._extensions).join()
  }

  get isPaused() {
    return this._paused
  }

  get protocol() {
    return this._protocol
  }

  get readyState() {
    return this._readyState
  }

  get url() {
    return this._url
  }

  /**
   * Take over a connected socket whose opening handshake is done.
   *
   * @param {import('stream').Duplex} socket
   * @param {Buffer} head bytes that arrived behind the handshake
   * @param {object} options `maxPayload`, `skipUTF8Validation`, `maxFragments`, `maxBufferedChunks`, `generateMask`
   */
  setSocket(socket, head, options) {
    const websocket = this
    this._receiver = new Receiver(
      {
        binaryType: this.binaryType,
        isServer: this._isServer,
        maxBufferedChunks: options.maxBufferedChunks,
        maxFragments: options.maxFragments,
        maxPayload: options.maxPayload,
        skipUTF8Validation: options.skipUTF8Validation,
      },
      {
        onMessage: (data, isBinary) => websocket.emit('message', data, isBinary),
        onPing: (data) => receiverOnPing(websocket, data),
        onPong: (data) => websocket.emit('pong', data),
        onConclude: (code, reason) => receiverOnConclude(websocket, code, reason),
        onError: (error) => receiverOnError(websocket, error),
      },
    )
    this._sender = new Sender(socket, options.generateMask)
    this._sender.onerror = (error) => senderOnError(websocket, error)
    this._socket = socket
    socket[kWebSocket] = this

    // Not there when `socket` is just a Duplex.
    if (socket.setTimeout) socket.setTimeout(0)
    if (socket.setNoDelay) socket.setNoDelay()

    socket.on('close', socketOnClose)
    socket.on('data', socketOnData)
    socket.on('end', socketOnEnd)
    socket.on('error', socketOnError)

    this._readyState = OPEN
    if (head && head.length > 0) {
      // Frames that came with the handshake are parsed in the next turn of
      // the event loop, when the 'open' (or 'connection') listeners, also
      // those behind an `await`, had the chance to listen for messages.
      this._head = head
      setImmediate(() => flushHead(websocket))
    }
    this.emit('open')
  }

  /** Emit 'close' with the code and reason of the peer's close frame (1006 without one). */
  emitClose() {
    this._readyState = CLOSED
    this.emit('close', this._closeCode, this._closeMessage)
  }

  /**
   * Start the closing handshake: send a close frame and wait for the peer's;
   * the socket is destroyed if that takes longer than `closeTimeout`.
   *
   * @param {number} [code] status code
   * @param {string|Buffer} [data] the reason, at most 123 bytes
   */
  close(code, data) {
    if (this.readyState === CLOSED) return
    if (this.readyState === CONNECTING) return abortHandshake(this, CLOSED_EARLY)
    if (this._browser) return this._browser.close(code, data)
    if (this.readyState === CLOSING) {
      if (this._closeFrameSent && (this._closeFrameReceived || this._receiver.errored)) this._socket.end()
      return
    }
    this._sender.close(code, data, !this._isServer, (error) => {
      // A failed write is handled by the socket's 'error' listener.
      if (error) return
      this._closeFrameSent = true
      if (this._closeFrameReceived || this._receiver.errored) this._socket.end()
    })
    this._readyState = CLOSING
    setCloseTimer(this)
  }

  /** Stop reading from the socket (and with that, the 'message' events). */
  pause() {
    if (this.readyState === CONNECTING || this.readyState === CLOSED) return
    this._paused = true
    if (this._browser) this._browser.pause()
    else this._socket.pause()
  }

  resume() {
    if (this.readyState === CONNECTING || this.readyState === CLOSED) return
    this._paused = false
    if (this._browser) this._browser.resume()
    else this._socket.resume()
  }

  /**
   * Send a ping.
   *
   * @param {*} [data] at most 125 bytes
   * @param {boolean} [mask] defaults to what the role requires (clients mask)
   * @param {(error?: Error) => void} [cb] called when the frame was written
   */
  ping(data, mask, cb) {
    this._sendControl('ping', data, mask, cb)
  }

  /** Send an unsolicited pong (pings are answered automatically unless `autoPong` is false). */
  pong(data, mask, cb) {
    this._sendControl('pong', data, mask, cb)
  }

  _sendControl(kind, data, mask, cb) {
    if (this.readyState === CONNECTING) throw new Error('WebSocket is not open: readyState 0 (CONNECTING)')
    if (typeof data === 'function') {
      cb = data
      data = mask = undefined
    } else if (typeof mask === 'function') {
      cb = mask
      mask = undefined
    }
    if (typeof data === 'number') data = data.toString()
    if (this.readyState !== OPEN) return sendAfterClose(this, data, cb)
    if (this._browser) return this._browser.ping(cb)
    if (mask === undefined) mask = !this._isServer
    this._sender[kind](data || EMPTY_BUFFER, mask, cb)
  }

  /**
   * Send a message.
   *
   * @param {*} data a string (text), or a Buffer, typed array, ArrayBuffer or Blob (binary)
   * @param {{binary?: boolean, fin?: boolean, mask?: boolean, compress?: boolean}} [options] `compress` is accepted and ignored
   * @param {(error?: Error) => void} [cb] called when the data was written
   */
  send(data, options, cb) {
    if (this.readyState === CONNECTING) throw new Error('WebSocket is not open: readyState 0 (CONNECTING)')
    if (typeof options === 'function') {
      cb = options
      options = {}
    }
    if (typeof data === 'number') data = data.toString()
    if (this.readyState !== OPEN) return sendAfterClose(this, data, cb)
    const opts = { binary: typeof data !== 'string', mask: !this._isServer, fin: true, ...options }
    if (this._browser) return this._browser.send(data || EMPTY_BUFFER, opts, cb)
    this._sender.send(data || EMPTY_BUFFER, opts, cb)
  }

  /** Drop the connection without a closing handshake. */
  terminate() {
    if (this.readyState === CLOSED) return
    if (this.readyState === CONNECTING) return abortHandshake(this, CLOSED_EARLY)
    if (this._browser) return this._browser.terminate()
    if (this._socket) {
      this._readyState = CLOSING
      this._socket.destroy()
    }
  }
}

Object.defineProperty(WebSocket, kShim, { value: true })
READY_STATES.forEach((name, value) => {
  Object.defineProperty(WebSocket, name, { enumerable: true, value })
  Object.defineProperty(WebSocket.prototype, name, { enumerable: true, value })
})
for (const property of ['binaryType', 'bufferedAmount', 'extensions', 'isPaused', 'protocol', 'readyState', 'url']) {
  Object.defineProperty(WebSocket.prototype, property, { enumerable: true })
}

// --- the DOM-style interface (onopen, addEventListener) -------------------------------------------

const kTarget = Symbol('kTarget')
const kType = Symbol('kType')

/** The events `addEventListener` listeners and the `on…` attributes receive. */
export class Event {
  constructor(type) {
    this[kTarget] = null
    this[kType] = type
  }

  get target() {
    return this[kTarget]
  }

  get type() {
    return this[kType]
  }
}

export class CloseEvent extends Event {
  constructor(type, options = {}) {
    super(type)
    this.code = options.code ?? 0
    this.reason = options.reason ?? ''
    this.wasClean = options.wasClean ?? false
  }
}

export class ErrorEvent extends Event {
  constructor(type, options = {}) {
    super(type)
    this.error = options.error ?? null
    this.message = options.message ?? ''
  }
}

export class MessageEvent extends Event {
  constructor(type, options = {}) {
    super(type)
    this.data = options.data ?? null
  }
}
Object.defineProperty(Event.prototype, 'target', { enumerable: true })
Object.defineProperty(Event.prototype, 'type', { enumerable: true })

function callListener(listener, thisArg, event) {
  event[kTarget] = thisArg
  if (typeof listener === 'object' && listener.handleEvent) listener.handleEvent.call(listener, event)
  else listener.call(thisArg, event)
}

/**
 * `addEventListener('open' | 'message' | 'close' | 'error', listener, [{ once }])`:
 * the listener gets an event object (text messages as strings), as in browsers.
 */
WebSocket.prototype.addEventListener = function addEventListener(type, handler, options = {}) {
  for (const listener of this.listeners(type)) {
    if (!options[kForOnEventAttribute] && listener[kListener] === handler && !listener[kForOnEventAttribute]) return
  }
  let wrapper
  if (type === 'message') {
    wrapper = function onMessage(data, isBinary) {
      callListener(handler, this, new MessageEvent('message', { data: isBinary ? data : data.toString() }))
    }
  } else if (type === 'close') {
    wrapper = function onClose(code, message) {
      callListener(handler, this, new CloseEvent('close', { code, reason: message.toString(), wasClean: this._closeFrameReceived && this._closeFrameSent }))
    }
  } else if (type === 'error') {
    wrapper = function onError(error) {
      callListener(handler, this, new ErrorEvent('error', { error, message: error.message }))
    }
  } else if (type === 'open') {
    wrapper = function onOpen() {
      callListener(handler, this, new Event('open'))
    }
  } else {
    return
  }
  wrapper[kForOnEventAttribute] = Boolean(options[kForOnEventAttribute])
  wrapper[kListener] = handler
  if (options.once) this.once(type, wrapper)
  else this.on(type, wrapper)
}

WebSocket.prototype.removeEventListener = function removeEventListener(type, handler) {
  for (const listener of this.listeners(type)) {
    if (listener[kListener] === handler && !listener[kForOnEventAttribute]) {
      this.removeListener(type, listener)
      break
    }
  }
}

for (const type of ['open', 'error', 'close', 'message']) {
  Object.defineProperty(WebSocket.prototype, `on${type}`, {
    enumerable: true,
    get() {
      for (const listener of this.listeners(type)) if (listener[kForOnEventAttribute]) return listener[kListener]
      return null
    },
    set(handler) {
      for (const listener of this.listeners(type)) {
        if (listener[kForOnEventAttribute]) {
          this.removeListener(type, listener)
          break
        }
      }
      if (typeof handler !== 'function') return
      this.addEventListener(type, handler, { [kForOnEventAttribute]: true })
    },
  })
}

// --- the connection ---------------------------------------------------------------------------------

/** `send()`, `ping()` or `pong()` on a socket that is closing or closed: only the callback hears of it. */
function sendAfterClose(websocket, data, cb) {
  if (data) {
    const length = isBlob(data) ? data.size : typeof data === 'string' ? Buffer.byteLength(data) : toBuffer(data).length
    // Counted, as browsers do, although the bytes are never sent.
    if (websocket._sender) websocket._sender.bufferedBytes += length
    else websocket._bufferedAmount += length
  }
  if (cb) {
    const error = new Error(`WebSocket is not open: readyState ${websocket.readyState} (${READY_STATES[websocket.readyState]})`)
    queueMicrotask(() => cb(error))
  }
}

/** Destroy the socket if the peer does not finish the closing handshake in time. */
function setCloseTimer(websocket) {
  const socket = websocket._socket
  websocket._closeTimer = setTimeout(() => socket.destroy(), websocket._closeTimeout)
}

function flushHead(websocket) {
  const head = websocket._head
  websocket._head = null
  if (head && websocket._socket?.[kWebSocket] === websocket) websocket._receiver.write(head)
}

/** The peer's close frame: remember what it says and answer it (or, if this side began, finish). */
function receiverOnConclude(websocket, code, reason) {
  websocket._closeFrameReceived = true
  websocket._closeCode = code
  // A copy: `reason` is a view of the chunk the socket delivered.
  websocket._closeMessage = reason.length ? Buffer.from(reason) : EMPTY_BUFFER
  const socket = websocket._socket
  if (socket[kWebSocket] === undefined) return
  // Nothing after a close frame is data, but the socket must keep flowing to see its end.
  socket.removeListener('data', socketOnData)
  queueMicrotask(() => socket.resume())
  if (code === 1005) websocket.close()
  else websocket.close(code, reason)
}

/** The peer broke the protocol: close with the matching status code and report the error once. */
function receiverOnError(websocket, error) {
  const socket = websocket._socket
  if (socket[kWebSocket] !== undefined) {
    socket.removeListener('data', socketOnData)
    queueMicrotask(() => socket.resume())
    websocket.close(error[kStatusCode])
  }
  if (!websocket._errorEmitted) {
    websocket._errorEmitted = true
    websocket.emit('error', error)
  }
}

function receiverOnPing(websocket, data) {
  if (websocket._autoPong && websocket.readyState === OPEN) {
    // A peer that pings faster than its pongs can be written is not served forever.
    if (websocket._maxPendingAutoPongs > 0 && websocket._pendingAutoPongs >= websocket._maxPendingAutoPongs) {
      websocket.terminate()
    } else {
      websocket._pendingAutoPongs++
      websocket.pong(data, !websocket._isServer, () => websocket._pendingAutoPongs--)
    }
  }
  websocket.emit('ping', data)
}

/** A Blob could not be read: nothing sensible can follow on this connection. */
function senderOnError(websocket, error) {
  if (websocket.readyState === CLOSED) return
  if (websocket.readyState === OPEN) {
    websocket._readyState = CLOSING
    setCloseTimer(websocket)
  }
  // end(), not destroy(): the peer may still be sending.
  websocket._socket.end()
  if (!websocket._errorEmitted) {
    websocket._errorEmitted = true
    websocket.emit('error', error)
  }
}

function socketOnClose() {
  const websocket = this[kWebSocket]
  this.removeListener('close', socketOnClose)
  this.removeListener('data', socketOnData)
  this.removeListener('end', socketOnEnd)
  websocket._readyState = CLOSING

  // A paused socket may still hold frames (the close frame among them) that were never read.
  flushHead(websocket)
  const state = this._readableState
  if (state && !state.endEmitted && !websocket._closeFrameReceived && !websocket._receiver.errored && state.length !== 0) {
    const chunk = this.read(state.length)
    if (chunk) websocket._receiver.write(chunk)
  }
  websocket._receiver.end()
  this[kWebSocket] = undefined
  clearTimeout(websocket._closeTimer)
  websocket.emitClose()
}

function socketOnData(chunk) {
  const websocket = this[kWebSocket]
  if (websocket._head) flushHead(websocket)
  websocket._receiver.write(chunk)
}

function socketOnEnd() {
  const websocket = this[kWebSocket]
  flushHead(websocket)
  websocket._readyState = CLOSING
  websocket._receiver.end()
  this.end()
}

/** Socket errors (a reset, say) are not 'error' events of the WebSocket, as in ws: 'close' with 1006 follows. */
function socketOnError() {
  const websocket = this[kWebSocket]
  this.removeListener('error', socketOnError)
  this.on('error', NOOP)
  if (websocket) {
    websocket._readyState = CLOSING
    this.destroy()
  }
}

// --- createWebSocketStream --------------------------------------------------------------------------

/**
 * A Duplex stream over a WebSocket: what is written is sent as messages,
 * messages are what is read. Destroying the stream terminates the socket.
 *
 * @param {WebSocket} ws
 * @param {object} [options] Duplex options (`encoding`, `readableObjectMode`, high-water marks, …)
 */
export function createWebSocketStream(ws, options) {
  let terminateOnDestroy = true
  const duplex = new Duplex({ ...options, autoDestroy: false, emitClose: false, objectMode: false, writableObjectMode: false })

  ws.on('message', (message, isBinary) => {
    const data = !isBinary && duplex.readableObjectMode ? message.toString() : message
    if (!duplex.push(data)) ws.pause()
  })
  ws.once('error', (error) => {
    if (duplex.destroyed) return
    // The socket is closing by itself.
    terminateOnDestroy = false
    duplex.destroy(error)
  })
  ws.once('close', () => {
    if (duplex.destroyed) return
    duplex.push(null)
  })

  duplex._destroy = (error, callback) => {
    if (ws.readyState === ws.CLOSED) {
      callback(error)
      queueMicrotask(() => duplex.emit('close'))
      return
    }
    let called = false
    ws.once('error', (failure) => {
      called = true
      callback(failure)
    })
    ws.once('close', () => {
      if (!called) callback(error)
      queueMicrotask(() => duplex.emit('close'))
    })
    if (terminateOnDestroy) ws.terminate()
  }

  duplex._final = (callback) => {
    if (ws.readyState === ws.CONNECTING) {
      ws.once('open', () => duplex._final(callback))
      return
    }
    const socket = ws._socket
    if (socket === null) {
      // No socket: the handshake failed, or the webview's WebSocket carries the connection.
      if (ws.readyState === ws.CLOSED) return callback()
      ws.once('close', () => callback())
      ws.close()
    } else if (socket.writableFinished) {
      callback()
      if (duplex.readableEnded) duplex.destroy()
    } else {
      socket.once('finish', () => callback())
      ws.close()
    }
  }

  duplex._read = () => {
    if (ws.isPaused) ws.resume()
  }

  duplex._write = (chunk, encoding, callback) => {
    if (ws.readyState === ws.CONNECTING) {
      ws.once('open', () => duplex._write(chunk, encoding, callback))
      return
    }
    ws.send(chunk, callback)
  }

  duplex.on('end', () => {
    if (!duplex.destroyed && duplex.writableFinished) duplex.destroy()
  })
  duplex.on('error', function onError(error) {
    duplex.removeListener('error', onError)
    duplex.destroy()
    if (duplex.listenerCount('error') === 0) duplex.emit('error', error)
  })
  return duplex
}
