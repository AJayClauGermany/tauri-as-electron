/**
 * Node's `zlib` for gzip, zlib (deflate) and raw deflate, from fflate:
 * `*Sync` functions, callback forms, and `createGzip()` & co. as Transform
 * streams. Formats are standard, so data round-trips with real Node and
 * other tools. Errors carry Node's codes (`Z_DATA_ERROR`, `Z_BUF_ERROR`).
 *
 * Brotli is done by tauri-plugin-electron (the `brotli` crate) over the
 * synchronous bridge, so it needs the Tauri runtime and a window with Node
 * built-ins; its streams compress or decompress when the input has ended.
 *
 * Not available: dictionaries and Zstandard. The callback forms compress on
 * the main thread (deferred to a macrotask), not on a thread pool.
 */
import * as fflate from 'fflate'
import { nodeCallSync } from '../internal/node-bridge.js'
import { Buffer } from './buffer.js'
import { Transform } from './stream.js'

export const constants = Object.freeze({
  Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5,
  Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4,
  Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
  Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
  Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0, ZLIB_VERNUM: 4865,
  DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7,
  Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15, Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity,
  Z_DEFAULT_CHUNK: 16384, Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8, Z_MIN_LEVEL: -1,
  Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
  BROTLI_DECODE: 8, BROTLI_ENCODE: 9,
  BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_OPERATION_EMIT_METADATA: 3,
  BROTLI_PARAM_MODE: 0, BROTLI_MODE_GENERIC: 0, BROTLI_MODE_TEXT: 1, BROTLI_MODE_FONT: 2, BROTLI_DEFAULT_MODE: 0,
  BROTLI_PARAM_QUALITY: 1, BROTLI_MIN_QUALITY: 0, BROTLI_MAX_QUALITY: 11, BROTLI_DEFAULT_QUALITY: 11,
  BROTLI_PARAM_LGWIN: 2, BROTLI_MIN_WINDOW_BITS: 10, BROTLI_MAX_WINDOW_BITS: 24, BROTLI_LARGE_MAX_WINDOW_BITS: 30,
  BROTLI_DEFAULT_WINDOW: 22, BROTLI_PARAM_LGBLOCK: 3, BROTLI_MIN_INPUT_BLOCK_BITS: 16, BROTLI_MAX_INPUT_BLOCK_BITS: 24,
  BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4, BROTLI_PARAM_SIZE_HINT: 5, BROTLI_PARAM_LARGE_WINDOW: 6,
  BROTLI_PARAM_NPOSTFIX: 7, BROTLI_PARAM_NDIRECT: 8,
  BROTLI_DECODER_RESULT_ERROR: 0, BROTLI_DECODER_RESULT_SUCCESS: 1, BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT: 2,
  BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT: 3, BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0,
  BROTLI_DECODER_PARAM_LARGE_WINDOW: 1, BROTLI_DECODER_NO_ERROR: 0, BROTLI_DECODER_SUCCESS: 1,
  BROTLI_DECODER_NEEDS_MORE_INPUT: 2, BROTLI_DECODER_NEEDS_MORE_OUTPUT: 3,
})

const looksLikeGzip = (bytes) => bytes?.[0] === 0x1f && bytes?.[1] === 0x8b && bytes?.[2] === 8

/**
 * fflate's error → Node's zlib error. fflate reports truncated gzip data as
 * a bad header; with the gzip magic intact it is a truncation, as Node says.
 */
function zlibError(error, bytes) {
  if (typeof error?.code !== 'number') return error
  const truncated = error.code === 0 || (error.code === 6 && looksLikeGzip(bytes))
  const [message, code, errno] =
    truncated ? ['unexpected end of file', 'Z_BUF_ERROR', -5]
      : error.code === 6 ? ['incorrect header check', 'Z_DATA_ERROR', -3]
        : [error.message, 'Z_DATA_ERROR', -3]
  return Object.assign(new Error(message), { code, errno })
}

function input(data) {
  if (typeof data === 'string') return Buffer.from(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  const error = new TypeError('The "buffer" argument must be of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer.')
  error.code = 'ERR_INVALID_ARG_TYPE'
  throw error
}

function compressOptions(options = {}) {
  const out = {}
  if (options.level !== undefined && options.level !== -1) out.level = options.level
  if (options.memLevel !== undefined) out.mem = options.memLevel
  return out
}

const toBuffer = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** Raw deflate, zlib and gzip data alike, as Node's unzip handles gzip and zlib. */
function decompressAny(bytes) {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return fflate.gunzipSync(bytes)
  return fflate.unzlibSync(bytes)
}

const SYNC = {
  gzip: (bytes, options) => fflate.gzipSync(bytes, compressOptions(options)),
  gunzip: (bytes) => fflate.gunzipSync(bytes),
  deflate: (bytes, options) => fflate.zlibSync(bytes, compressOptions(options)),
  inflate: (bytes) => fflate.unzlibSync(bytes),
  deflateRaw: (bytes, options) => fflate.deflateSync(bytes, compressOptions(options)),
  inflateRaw: (bytes) => fflate.inflateSync(bytes),
  unzip: (bytes) => decompressAny(bytes),
}

function runSync(name, data, options) {
  const bytes = input(data)
  try {
    return toBuffer(SYNC[name](bytes, options))
  } catch (error) {
    throw zlibError(error, bytes)
  }
}

export const gzipSync = (data, options) => runSync('gzip', data, options)
export const gunzipSync = (data, options) => runSync('gunzip', data, options)
export const deflateSync = (data, options) => runSync('deflate', data, options)
export const inflateSync = (data, options) => runSync('inflate', data, options)
export const deflateRawSync = (data, options) => runSync('deflateRaw', data, options)
export const inflateRawSync = (data, options) => runSync('inflateRaw', data, options)
export const unzipSync = (data, options) => runSync('unzip', data, options)

function callbackForm(name) {
  return (data, options, callback) => {
    if (typeof options === 'function') [callback, options] = [options, {}]
    if (typeof callback !== 'function') {
      const error = new TypeError('The "callback" argument must be of type function')
      error.code = 'ERR_INVALID_ARG_TYPE'
      throw error
    }
    setTimeout(() => {
      let result
      try {
        result = runSync(name, data, options)
      } catch (error) {
        return callback(error)
      }
      callback(null, result)
    }, 0)
  }
}

export const gzip = callbackForm('gzip')
export const gunzip = callbackForm('gunzip')
export const deflate = callbackForm('deflate')
export const inflate = callbackForm('inflate')
export const deflateRaw = callbackForm('deflateRaw')
export const inflateRaw = callbackForm('inflateRaw')
export const unzip = callbackForm('unzip')

// util.promisify(zlib.gzip) and friends work through the plain callback signature.

// --- streams -------------------------------------------------------------------------------------

const STREAMS = {
  Gzip: (options, ondata) => new fflate.Gzip(compressOptions(options), ondata),
  Gunzip: (_options, ondata) => new fflate.Gunzip(ondata),
  Deflate: (options, ondata) => new fflate.Zlib(compressOptions(options), ondata),
  Inflate: (_options, ondata) => new fflate.Unzlib(ondata),
  DeflateRaw: (options, ondata) => new fflate.Deflate(compressOptions(options), ondata),
  InflateRaw: (_options, ondata) => new fflate.Inflate(ondata),
  Unzip: (_options, ondata) => new fflate.Decompress(ondata),
}

function streamClass(name) {
  const Stream = class extends Transform {
    constructor(options = {}) {
      super(options)
      this.bytesWritten = 0
      this._engine = STREAMS[name](options, (chunk) => {
        if (chunk.length) this.push(toBuffer(chunk))
      })
    }

    _transform(chunk, encoding, callback) {
      const bytes = input(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)
      this.bytesWritten += bytes.length
      try {
        this._engine.push(bytes, false)
      } catch (error) {
        return callback(zlibError(error))
      }
      callback()
    }

    _flush(callback) {
      try {
        this._engine.push(new Uint8Array(0), true)
      } catch (error) {
        return callback(zlibError(error))
      }
      callback()
    }

    /** fflate flushes on its own block boundaries; an explicit flush is a no-op. */
    flush(kind, callback) {
      if (typeof kind === 'function') callback = kind
      if (callback) queueMicrotask(callback)
    }

    params(level, strategy, callback) {
      if (callback) queueMicrotask(callback)
    }

    close(callback) {
      if (callback) this.once('close', callback)
      this.destroy()
    }
  }
  Object.defineProperty(Stream, 'name', { value: name })
  return Stream
}

export const Gzip = streamClass('Gzip')
export const Gunzip = streamClass('Gunzip')
export const Deflate = streamClass('Deflate')
export const Inflate = streamClass('Inflate')
export const DeflateRaw = streamClass('DeflateRaw')
export const InflateRaw = streamClass('InflateRaw')
export const Unzip = streamClass('Unzip')

export const createGzip = (options) => new Gzip(options)
export const createGunzip = (options) => new Gunzip(options)
export const createDeflate = (options) => new Deflate(options)
export const createInflate = (options) => new Inflate(options)
export const createDeflateRaw = (options) => new DeflateRaw(options)
export const createInflateRaw = (options) => new InflateRaw(options)
export const createUnzip = (options) => new Unzip(options)

// --- crc32 and Brotli ------------------------------------------------------------------------------

let crcTable = null

/** Node's `zlib.crc32(data, [value])`. */
export function crc32(data, value = 0) {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  const bytes = input(data)
  let crc = (value ^ 0xffffffff) >>> 0
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** `{ params: { [BROTLI_PARAM_QUALITY]: 5, … } }` → what the native encoder takes. */
function brotliParams(options = {}) {
  const params = options.params ?? {}
  const args = {}
  const take = (key, name) => {
    if (params[key] !== undefined) args[name] = Number(params[key])
  }
  take(constants.BROTLI_PARAM_QUALITY, 'quality')
  take(constants.BROTLI_PARAM_LGWIN, 'lgwin')
  take(constants.BROTLI_PARAM_MODE, 'mode')
  take(constants.BROTLI_PARAM_SIZE_HINT, 'sizeHint')
  return args
}

function brotliError(compress) {
  return (body) => Object.assign(new Error(compress ? 'Compression failed' : 'Decompression failed'), { code: 'ERR_BROTLI_FAILED', errno: -1, detail: body?.message })
}

function brotliSync(op, data, options) {
  const api = `zlib.${op}Sync`
  const compress = op === 'brotliCompress'
  const bytes = nodeCallSync({
    api,
    module: 'zlib',
    feature: 'node-fs',
    op,
    args: compress ? brotliParams(options) : {},
    body: input(data),
    toError: brotliError(compress),
  })
  return toBuffer(bytes)
}

export const brotliCompressSync = (data, options) => brotliSync('brotliCompress', data, options)
export const brotliDecompressSync = (data, options) => brotliSync('brotliDecompress', data, options)

function brotliCallback(run) {
  return (data, options, callback) => {
    if (typeof options === 'function') [callback, options] = [options, {}]
    if (typeof callback !== 'function') {
      const error = new TypeError('The "callback" argument must be of type function')
      error.code = 'ERR_INVALID_ARG_TYPE'
      throw error
    }
    setTimeout(() => {
      let result
      try {
        result = run(data, options)
      } catch (error) {
        return callback(error)
      }
      callback(null, result)
    }, 0)
  }
}

export const brotliCompress = brotliCallback(brotliCompressSync)
export const brotliDecompress = brotliCallback(brotliDecompressSync)

/**
 * `createBrotliCompress()` / `createBrotliDecompress()`: the native codec
 * works on whole buffers, so the stream collects its input and produces its
 * output when the input ends (`flush()` does not force output earlier).
 */
function brotliStream(name, run) {
  const Stream = class extends Transform {
    constructor(options = {}) {
      super(options)
      this.bytesWritten = 0
      this._options = options
      this._chunks = []
    }

    _transform(chunk, encoding, callback) {
      const bytes = input(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)
      this.bytesWritten += bytes.length
      this._chunks.push(bytes)
      callback()
    }

    _flush(callback) {
      try {
        this.push(run(Buffer.concat(this._chunks), this._options))
      } catch (error) {
        return callback(error)
      }
      this._chunks = []
      callback()
    }

    flush(kind, callback) {
      if (typeof kind === 'function') callback = kind
      if (callback) queueMicrotask(callback)
    }

    close(callback) {
      if (callback) this.once('close', callback)
      this.destroy()
    }
  }
  Object.defineProperty(Stream, 'name', { value: name })
  return Stream
}

export const BrotliCompress = brotliStream('BrotliCompress', brotliCompressSync)
export const BrotliDecompress = brotliStream('BrotliDecompress', brotliDecompressSync)
export const createBrotliCompress = (options) => new BrotliCompress(options)
export const createBrotliDecompress = (options) => new BrotliDecompress(options)

/** Node's `zlib.codes`: names ⇄ numbers of the zlib return codes. */
export const codes = Object.freeze({
  Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
  0: 'Z_OK', 1: 'Z_STREAM_END', 2: 'Z_NEED_DICT', '-1': 'Z_ERRNO', '-2': 'Z_STREAM_ERROR', '-3': 'Z_DATA_ERROR', '-4': 'Z_MEM_ERROR', '-5': 'Z_BUF_ERROR', '-6': 'Z_VERSION_ERROR',
})

const zlib = {
  constants, gzipSync, gunzipSync, deflateSync, inflateSync, deflateRawSync, inflateRawSync, unzipSync,
  gzip, gunzip, deflate, inflate, deflateRaw, inflateRaw, unzip, Gzip, Gunzip, Deflate, Inflate, DeflateRaw,
  InflateRaw, Unzip, createGzip, createGunzip, createDeflate, createInflate, createDeflateRaw, createInflateRaw,
  createUnzip, crc32, brotliCompress, brotliCompressSync, brotliDecompress, brotliDecompressSync,
  BrotliCompress, BrotliDecompress, createBrotliCompress, createBrotliDecompress, codes,
}

export default zlib
