/**
 * The frame codec of the `ws` shim (./ws.js): RFC 6455 framing, written once
 * for clients and servers.
 *
 * `Receiver` turns the bytes a socket delivers into messages, pings, pongs
 * and the close frame, and reports what `ws` reports for a peer that breaks
 * the protocol (the same messages, `code` such as `WS_ERR_INVALID_OPCODE`,
 * and the status code the connection is closed with). `Sender` writes frames
 * to the socket: masked for clients, fragmented when asked (`fin: false`),
 * in the order of the calls even when a Blob has to be read first.
 *
 * There is no permessage-deflate: RSV1 is always a protocol error here,
 * because the extension is never negotiated.
 */
import { Buffer, isUtf8 } from '../node/buffer.js'
import { randomFillSync } from '../node/crypto.js'

export const EMPTY_BUFFER = Buffer.alloc(0)
export const BINARY_TYPES = ['nodebuffer', 'arraybuffer', 'fragments']
if (typeof Blob !== 'undefined') BINARY_TYPES.push('blob')

/** The status code a Receiver error closes the connection with (as in ws, not a public property). */
export const kStatusCode = Symbol('status-code')

const OP_CONTINUATION = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

/** Close codes an endpoint may send (RFC 6455 section 7.4, and the registered 1012 to 1014). */
export function isValidStatusCode(code) {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999)
}

export function isBlob(value) {
  return (
    typeof Blob !== 'undefined' && value !== null && typeof value === 'object' && typeof value.arrayBuffer === 'function' &&
    typeof value.type === 'string' && typeof value.stream === 'function' &&
    (value[Symbol.toStringTag] === 'Blob' || value[Symbol.toStringTag] === 'File')
  )
}

/** What `send()` accepts besides strings and Blobs, as a Buffer over the same memory where there is one. */
export function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return Buffer.from(data)
}

function concat(list, totalLength) {
  if (list.length === 0) return EMPTY_BUFFER
  if (list.length === 1) return list[0]
  return Buffer.concat(list, totalLength)
}

function toArrayBuffer(buffer) {
  if (buffer.length === buffer.buffer.byteLength) return buffer.buffer
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length)
}

const STATE_HEAD = 0
const STATE_LENGTH_16 = 1
const STATE_LENGTH_64 = 2
const STATE_MASK = 3
const STATE_PAYLOAD = 4

/**
 * Parses the frames of one connection. `write(chunk)` runs the handlers
 * (`onMessage(data, isBinary)`, `onPing(data)`, `onPong(data)`,
 * `onConclude(code, reason)`, `onError(error)`) synchronously, in the order
 * of the frames. After the close frame or an error nothing more is parsed.
 */
export class Receiver {
  /**
   * @param {object} options
   * @param {boolean} options.isServer servers require masked frames, clients unmasked ones
   * @param {string} [options.binaryType] what a binary message is delivered as
   * @param {number} [options.maxPayload] largest message in bytes (0: no limit)
   * @param {number} [options.maxFragments] most frames of one message (0: no limit)
   * @param {number} [options.maxBufferedChunks] most socket chunks kept for an incomplete frame (0: no limit)
   * @param {boolean} [options.skipUTF8Validation]
   * @param {object} handlers
   */
  constructor(options, handlers) {
    this._binaryType = options.binaryType || BINARY_TYPES[0]
    this._isServer = Boolean(options.isServer)
    this._maxPayload = options.maxPayload | 0
    this._maxFragments = options.maxFragments | 0
    this._maxBufferedChunks = options.maxBufferedChunks | 0
    this._skipUTF8Validation = Boolean(options.skipUTF8Validation)
    this._handlers = handlers

    this._chunks = []
    this._buffered = 0
    this._state = STATE_HEAD
    this._parsing = false

    this._fin = false
    this._opcode = 0
    this._masked = false
    this._mask = null
    this._payloadLength = 0

    // The message being assembled: its opcode (0: none), frames and size.
    this._fragmented = 0
    this._fragments = []
    this._fragmentCount = 0
    this._messageLength = 0

    /** A protocol error was reported: the connection is being failed. */
    this.errored = false
    /** The close frame arrived, an error was reported, or `end()` was called. */
    this.finished = false
  }

  /** Feed bytes from the socket. */
  write(chunk) {
    if (this.finished || chunk.length === 0) return
    if (this._maxBufferedChunks > 0 && this._chunks.length >= this._maxBufferedChunks) {
      this._fail(RangeError, 'Too many buffered chunks', false, 1008, 'WS_ERR_TOO_MANY_BUFFERED_PARTS')
      return
    }
    this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    this._buffered += chunk.length
    // A handler that feeds more bytes (it should not) only queues them.
    if (this._parsing) return
    this._parsing = true
    try {
      while (!this.finished && this._step());
    } finally {
      this._parsing = false
    }
  }

  /** The socket is gone: drop what is buffered. */
  end() {
    this.finished = true
    this._chunks = []
    this._buffered = 0
    this._fragments = []
  }

  /** Remove `n` buffered bytes and return them (a view where they are in one chunk). */
  _take(n) {
    this._buffered -= n
    const first = this._chunks[0]
    if (n === first.length) return this._chunks.shift()
    if (n < first.length) {
      this._chunks[0] = first.subarray(n)
      return first.subarray(0, n)
    }
    const out = Buffer.allocUnsafe(n)
    let offset = 0
    while (offset < n) {
      const chunk = this._chunks[0]
      const take = Math.min(chunk.length, n - offset)
      if (take === chunk.length) {
        out.set(chunk, offset)
        this._chunks.shift()
      } else {
        out.set(chunk.subarray(0, take), offset)
        this._chunks[0] = chunk.subarray(take)
      }
      offset += take
    }
    return out
  }

  /** One parsing step; false when more bytes are needed (or parsing stopped). */
  _step() {
    switch (this._state) {
      case STATE_HEAD:
        if (this._buffered < 2) return false
        return this._head(this._take(2))
      case STATE_LENGTH_16:
        if (this._buffered < 2) return false
        this._payloadLength = this._take(2).readUInt16BE(0)
        return this._haveLength()
      case STATE_LENGTH_64: {
        if (this._buffered < 8) return false
        const bytes = this._take(8)
        const high = bytes.readUInt32BE(0)
        // Lengths are kept as JavaScript numbers: nothing above 2^53 - 1.
        if (high > 2 ** (53 - 32) - 1) {
          return this._fail(RangeError, 'Unsupported WebSocket frame: payload length > 2^53 - 1', false, 1009, 'WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH')
        }
        this._payloadLength = high * 2 ** 32 + bytes.readUInt32BE(4)
        return this._haveLength()
      }
      case STATE_MASK:
        if (this._buffered < 4) return false
        this._mask = this._take(4)
        this._state = STATE_PAYLOAD
        return true
      default:
        return this._payload()
    }
  }

  _head(bytes) {
    if ((bytes[0] & 0x30) !== 0) return this._fail(RangeError, 'RSV2 and RSV3 must be clear', true, 1002, 'WS_ERR_UNEXPECTED_RSV_2_3')
    // RSV1 marks a compressed message; permessage-deflate is never negotiated here.
    if ((bytes[0] & 0x40) !== 0) return this._fail(RangeError, 'RSV1 must be clear', true, 1002, 'WS_ERR_UNEXPECTED_RSV_1')

    this._fin = (bytes[0] & 0x80) !== 0
    this._opcode = bytes[0] & 0x0f
    this._payloadLength = bytes[1] & 0x7f

    if (this._opcode === OP_CONTINUATION) {
      if (!this._fragmented) return this._fail(RangeError, 'invalid opcode 0', true, 1002, 'WS_ERR_INVALID_OPCODE')
    } else if (this._opcode === OP_TEXT || this._opcode === OP_BINARY) {
      if (this._fragmented) return this._fail(RangeError, `invalid opcode ${this._opcode}`, true, 1002, 'WS_ERR_INVALID_OPCODE')
      // Remembered for the continuation frames (also when this frame is the whole message).
      this._fragmented = this._opcode
    } else if (this._opcode >= OP_CLOSE && this._opcode <= OP_PONG) {
      if (!this._fin) return this._fail(RangeError, 'FIN must be set', true, 1002, 'WS_ERR_EXPECTED_FIN')
      if (this._payloadLength > 125 || (this._opcode === OP_CLOSE && this._payloadLength === 1)) {
        return this._fail(RangeError, `invalid payload length ${this._payloadLength}`, true, 1002, 'WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH')
      }
    } else {
      return this._fail(RangeError, `invalid opcode ${this._opcode}`, true, 1002, 'WS_ERR_INVALID_OPCODE')
    }

    this._masked = (bytes[1] & 0x80) !== 0
    if (this._isServer && !this._masked) return this._fail(RangeError, 'MASK must be set', true, 1002, 'WS_ERR_EXPECTED_MASK')
    if (!this._isServer && this._masked) return this._fail(RangeError, 'MASK must be clear', true, 1002, 'WS_ERR_UNEXPECTED_MASK')

    if (this._payloadLength === 126) this._state = STATE_LENGTH_16
    else if (this._payloadLength === 127) this._state = STATE_LENGTH_64
    else return this._haveLength()
    return true
  }

  /** The frame's length is known: refuse a message over `maxPayload` before buffering it. */
  _haveLength() {
    if (this._payloadLength && this._opcode < OP_CLOSE) {
      this._messageLength += this._payloadLength
      if (this._maxPayload > 0 && this._messageLength > this._maxPayload) {
        return this._fail(RangeError, 'Max payload size exceeded', false, 1009, 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')
      }
    }
    this._state = this._masked ? STATE_MASK : STATE_PAYLOAD
    return true
  }

  _payload() {
    let data = EMPTY_BUFFER
    if (this._payloadLength) {
      if (this._buffered < this._payloadLength) return false
      data = this._take(this._payloadLength)
      if (this._masked) applyMask(data, this._mask, data, 0)
    }
    this._mask = null
    this._state = STATE_HEAD
    if (this._opcode >= OP_CLOSE) return this._control(data)

    if (this._maxFragments > 0 && ++this._fragmentCount > this._maxFragments) {
      return this._fail(RangeError, 'Too many message fragments', false, 1008, 'WS_ERR_TOO_MANY_BUFFERED_PARTS')
    }
    if (data.length) this._fragments.push(data)
    if (!this._fin) return true

    const { _fragments: fragments, _messageLength: length, _fragmented: opcode } = this
    this._fragments = []
    this._fragmentCount = 0
    this._messageLength = 0
    this._fragmented = 0

    if (opcode === OP_BINARY) {
      let message
      if (this._binaryType === 'nodebuffer') message = concat(fragments, length)
      else if (this._binaryType === 'arraybuffer') message = toArrayBuffer(concat(fragments, length))
      else if (this._binaryType === 'blob') message = new Blob(fragments)
      else message = fragments
      this._handlers.onMessage(message, true)
    } else {
      const text = concat(fragments, length)
      if (!this._skipUTF8Validation && !isUtf8(text)) return this._fail(Error, 'invalid UTF-8 sequence', true, 1007, 'WS_ERR_INVALID_UTF8')
      this._handlers.onMessage(text, false)
    }
    return true
  }

  _control(data) {
    if (this._opcode === OP_PING) this._handlers.onPing(data)
    else if (this._opcode === OP_PONG) this._handlers.onPong(data)
    else {
      let code = 1005
      let reason = EMPTY_BUFFER
      if (data.length) {
        code = data.readUInt16BE(0)
        if (!isValidStatusCode(code)) return this._fail(RangeError, `invalid status code ${code}`, true, 1002, 'WS_ERR_INVALID_CLOSE_CODE')
        reason = data.subarray(2)
        if (!this._skipUTF8Validation && !isUtf8(reason)) return this._fail(Error, 'invalid UTF-8 sequence', true, 1007, 'WS_ERR_INVALID_UTF8')
      }
      // Nothing after the close frame is data (RFC 6455 section 5.5.1).
      this.end()
      this._handlers.onConclude(code, reason)
      return false
    }
    return true
  }

  /** Stop parsing and report the error ws reports for this violation. */
  _fail(ErrorClass, message, prefix, statusCode, errorCode) {
    this.errored = true
    this.end()
    const error = new ErrorClass(prefix ? `Invalid WebSocket frame: ${message}` : message)
    error.code = errorCode
    error[kStatusCode] = statusCode
    this._handlers.onError(error)
    return false
  }
}

// --- sending ----------------------------------------------------------------------------------------

/** XOR `source` with the 4-byte `mask` into `target` at `offset` (the same operation masks and unmasks). */
export function applyMask(source, mask, target, offset) {
  const length = source.length
  for (let i = 0; i < length; i++) target[offset + i] = source[i] ^ mask[i & 3]
}

// Masking keys must be unpredictable (RFC 6455 section 10.3); drawn from a pool so not every frame asks for random bytes.
const RANDOM_POOL_SIZE = 8 * 1024
let randomPool = null
let randomPoolOffset = RANDOM_POOL_SIZE

function randomMask(mask) {
  if (randomPoolOffset === RANDOM_POOL_SIZE) {
    randomPool ??= Buffer.alloc(RANDOM_POOL_SIZE)
    randomFillSync(randomPool, 0, RANDOM_POOL_SIZE)
    randomPoolOffset = 0
  }
  for (let i = 0; i < 4; i++) mask[i] = randomPool[randomPoolOffset++]
}

/**
 * One frame as a single Buffer (header and payload together: a socket write
 * is a call to Rust, so one per frame). `data` is not modified.
 *
 * @param {Buffer} data the payload
 * @param {{opcode: number, fin: boolean, mask: boolean, generateMask?: (mask: Buffer) => void}} options
 */
export function encodeFrame(data, { opcode, fin, mask, generateMask }) {
  const length = data.length
  let offset = mask ? 6 : 2
  let lengthByte = length
  if (length >= 65536) {
    offset += 8
    lengthByte = 127
  } else if (length > 125) {
    offset += 2
    lengthByte = 126
  }
  const frame = Buffer.allocUnsafe(offset + length)
  frame[0] = fin ? opcode | 0x80 : opcode
  frame[1] = lengthByte
  if (lengthByte === 126) frame.writeUInt16BE(length, 2)
  else if (lengthByte === 127) {
    frame.writeUInt32BE(Math.floor(length / 2 ** 32), 2)
    frame.writeUInt32BE(length >>> 0, 6)
  }
  if (!mask) {
    frame.set(data, offset)
    return frame
  }
  frame[1] |= 0x80
  const key = frame.subarray(offset - 4, offset)
  if (generateMask) generateMask(key)
  else randomMask(key)
  applyMask(data, key, frame, offset)
  return frame
}

/**
 * Writes frames to a socket. Calls are sent in order; while a Blob is being
 * read, the frames behind it wait (their sizes count as `bufferedBytes`).
 */
export class Sender {
  /**
   * @param {import('stream').Duplex} socket
   * @param {(mask: Buffer) => void} [generateMask] fills in the masking key instead of random bytes
   */
  constructor(socket, generateMask) {
    this._socket = socket
    this._generateMask = generateMask
    this._firstFragment = true
    this._queue = []
    this._reading = false
    /** Bytes accepted but not yet handed to the socket. */
    this.bufferedBytes = 0
    /** Called with the error when a Blob cannot be read. */
    this.onerror = () => {}
  }

  /** A data frame; `options.fin: false` starts or continues a fragmented message. */
  send(data, options, callback) {
    let opcode = options.binary ? OP_BINARY : OP_TEXT
    if (this._firstFragment) this._firstFragment = false
    else opcode = OP_CONTINUATION
    if (options.fin) this._firstFragment = true
    this._dispatch(data, { opcode, fin: Boolean(options.fin), mask: Boolean(options.mask) }, callback)
  }

  ping(data, mask, callback) {
    this._control(OP_PING, data, mask, callback)
  }

  pong(data, mask, callback) {
    this._control(OP_PONG, data, mask, callback)
  }

  /** The close frame: an optional status code and reason (at most 123 bytes of UTF-8). */
  close(code, reason, mask, callback) {
    let payload
    if (code === undefined) payload = EMPTY_BUFFER
    else if (typeof code !== 'number' || !isValidStatusCode(code)) throw new TypeError('First argument must be a valid error code number')
    else if (reason === undefined || !reason.length) {
      payload = Buffer.allocUnsafe(2)
      payload.writeUInt16BE(code, 0)
    } else {
      if (typeof reason !== 'string' && !(reason instanceof Uint8Array)) throw new TypeError('Second argument must be a string or a Uint8Array')
      const bytes = typeof reason === 'string' ? Buffer.from(reason) : reason
      if (bytes.length > 123) throw new RangeError('The message must not be greater than 123 bytes')
      payload = Buffer.allocUnsafe(2 + bytes.length)
      payload.writeUInt16BE(code, 0)
      payload.set(bytes, 2)
    }
    this._dispatch(payload, { opcode: OP_CLOSE, fin: true, mask: Boolean(mask) }, callback)
  }

  _control(opcode, data, mask, callback) {
    const size = typeof data === 'string' ? Buffer.byteLength(data) : isBlob(data) ? data.size : (data = toBuffer(data)).length
    if (size > 125) throw new RangeError('The data size must not be greater than 125 bytes')
    this._dispatch(data, { opcode, fin: true, mask: Boolean(mask) }, callback)
  }

  _dispatch(data, frame, callback) {
    if (typeof data === 'string') data = Buffer.from(data)
    else if (!isBlob(data)) data = toBuffer(data)
    if (this._reading) {
      this.bufferedBytes += isBlob(data) ? data.size : data.length
      this._queue.push([data, frame, callback])
    } else if (isBlob(data)) {
      this._readBlob(data, frame, callback)
    } else {
      this._write(data, frame, callback)
    }
  }

  _write(data, frame, callback) {
    this._socket.write(encodeFrame(data, { ...frame, generateMask: this._generateMask }), callback)
  }

  _readBlob(blob, frame, callback) {
    this._reading = true
    this.bufferedBytes += blob.size
    blob.arrayBuffer().then(
      (bytes) => {
        this.bufferedBytes -= blob.size
        if (this._socket.destroyed) return this._abort(new Error('The socket was closed while the blob was being read'), callback)
        this._reading = false
        this._write(Buffer.from(bytes), frame, callback)
        this._drain()
      },
      (error) => {
        this.bufferedBytes -= blob.size
        this._abort(error, callback)
        this.onerror(error)
      },
    )
  }

  /** Send what waited behind a Blob, up to the next Blob. */
  _drain() {
    while (!this._reading && this._queue.length) {
      const [data, frame, callback] = this._queue.shift()
      this.bufferedBytes -= isBlob(data) ? data.size : data.length
      if (isBlob(data)) this._readBlob(data, frame, callback)
      else this._write(data, frame, callback)
    }
  }

  /** Nothing more can be sent: fail the callbacks of this frame and of the queued ones. */
  _abort(error, callback) {
    if (typeof callback === 'function') callback(error)
    for (const [, , queued] of this._queue.splice(0)) if (typeof queued === 'function') queued(error)
  }
}
