/**
 * Node's `stream`, from readable-stream (Node's own streams, packaged for
 * browsers). Like `require('stream')` in Node, the default export is the
 * legacy `Stream` constructor carrying `Readable`, `Writable`, … so that
 * `util.inherits(MyStream, require('stream'))` keeps working.
 *
 * readable-stream's own `require('events')` / `require('buffer')` resolve to
 * tauri-electron's `events` and `buffer`, so its streams are the same
 * EventEmitters and emit the same Buffers as the rest of the app.
 */
import '../internal/symbols.js'
import Stream from 'readable-stream/lib/stream.js'

export const {
  Readable, Writable, Duplex, Transform, PassThrough, pipeline, finished, addAbortSignal, compose, destroy,
  isDestroyed, isDisturbed, isErrored, isReadable, isWritable, setDefaultHighWaterMark, getDefaultHighWaterMark,
} = Stream
export const promises = Stream.promises

const kOtherSide = Symbol('otherSide')
const kPending = Symbol('pending')

/** One end of a duplexPair: what is written to it is read from the other end. */
class DuplexSide extends Duplex {
  constructor(options) {
    super(options)
    this[kPending] = null
    this[kOtherSide] = null
  }

  _read() {
    const callback = this[kPending]
    if (callback) {
      this[kPending] = null
      callback()
    }
  }

  _write(chunk, encoding, callback) {
    if (chunk.length === 0) {
      queueMicrotask(callback)
    } else {
      this[kOtherSide].push(chunk)
      this[kOtherSide][kPending] = callback
    }
  }

  _final(callback) {
    this[kOtherSide].on('end', callback)
    this[kOtherSide].push(null)
  }
}

/** Node's `stream.duplexPair([options])`: two Duplex streams connected to each other (missing from readable-stream). */
export function duplexPair(options) {
  const sides = [new DuplexSide(options), new DuplexSide(options)]
  sides[0][kOtherSide] = sides[1]
  sides[1][kOtherSide] = sides[0]
  return sides
}
Stream.duplexPair ??= duplexPair

export { Stream }

export default Stream
