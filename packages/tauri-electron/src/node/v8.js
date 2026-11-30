/**
 * Node's `v8`, as far as a webview has one: there is no V8 to ask (WebKit
 * runs JavaScriptCore), so this covers what code calls at start-up or to
 * copy values.
 *
 * - `serialize` / `deserialize` and the `Serializer` / `Deserializer` classes
 *   round-trip what the structured clone algorithm copies (primitives,
 *   objects and arrays with cycles and shared references, Date, RegExp, Map,
 *   Set, Error, boxed primitives, ArrayBuffer, typed arrays, DataView and
 *   Buffer). The bytes are tauri-electron's own format, NOT V8's: data
 *   written by Node cannot be read here, nor the reverse (both sides say
 *   "invalid or unsupported version").
 * - `getHeapStatistics()` reports `performance.memory` where the webview has
 *   it (Chromium / WebView2) and zeros elsewhere; the other statistics are
 *   zeros or empty.
 * - `setFlagsFromString`, coverage, `promiseHooks` (hooks never run) and
 *   `GCProfiler` are inert; heap snapshots and `queryObjects` throw
 *   NotImplementedError; `startupSnapshot` reports that no snapshot is built.
 */
import { Buffer } from './buffer.js'
import { NotImplementedError } from '../internal/runtime.js'

function typeError(code, message) {
  const error = new TypeError(message)
  error.code = code
  return error
}

function describe(value) {
  if (value === null || value === undefined) return String(value)
  if (typeof value === 'function') return `function ${value.name}`
  if (typeof value === 'object') return value.constructor?.name ? `an instance of ${value.constructor.name}` : String(value)
  return `type ${typeof value} (${typeof value === 'string' ? `'${value}'` : String(value)})`
}

function checkType(value, type, name) {
  if (typeof value !== type) throw typeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type ${type}. Received ${describe(value)}`)
}

const unsupported = (api, hint) => new NotImplementedError(api, { reason: 'unsupported', hint })

// --- statistics ---------------------------------------------------------------------------------

/** Node's `v8.getHeapStatistics()`: the same keys; numbers from `performance.memory`, or zeros. */
export function getHeapStatistics() {
  const memory = globalThis.performance?.memory
  const [total, used, limit] = [memory?.totalJSHeapSize, memory?.usedJSHeapSize, memory?.jsHeapSizeLimit].map((n) => (Number.isFinite(n) ? n : 0))
  return {
    total_heap_size: total,
    total_heap_size_executable: 0,
    total_physical_size: total,
    total_available_size: Math.max(0, limit - used),
    used_heap_size: used,
    heap_size_limit: limit,
    malloced_memory: 0,
    peak_malloced_memory: 0,
    does_zap_garbage: 0,
    number_of_native_contexts: 1,
    number_of_detached_contexts: 0,
    total_global_handles_size: 0,
    used_global_handles_size: 0,
    external_memory: 0,
  }
}

/** No heap spaces to list. */
export function getHeapSpaceStatistics() {
  return []
}

export function getHeapCodeStatistics() {
  return { code_and_metadata_size: 0, bytecode_and_metadata_size: 0, external_script_source_size: 0, cpu_profiler_metadata_size: 0 }
}

export function getCppHeapStatistics(type = 'detailed') {
  checkType(type, 'string', 'type')
  return { committed_size_bytes: 0, resident_size_bytes: 0, used_size_bytes: 0, space_statistics: [], type_names: [], detail_level: type }
}

/** Nothing to tag: there is no code cache (see vm.Script#createCachedData). */
export function cachedDataVersionTag() {
  return 0
}

/** Accepted and ignored: the webview's engine takes no flags at run time. */
export function setFlagsFromString(flags) {
  checkType(flags, 'string', 'flags')
}

export function setHeapSnapshotNearHeapLimit(limit) {
  checkType(limit, 'number', 'limit')
}

export function getHeapSnapshot() {
  throw unsupported('v8.getHeapSnapshot', "Take heap snapshots in the webview's developer tools (Memory).")
}

export function writeHeapSnapshot() {
  throw unsupported('v8.writeHeapSnapshot', "Take heap snapshots in the webview's developer tools (Memory).")
}

export function queryObjects() {
  throw unsupported('v8.queryObjects', 'A webview cannot list the objects on its heap.')
}

/** No-ops, as in Node when NODE_V8_COVERAGE is not set. */
export function takeCoverage() {}
export function stopCoverage() {}

export function isStringOneByteRepresentation(content) {
  checkType(content, 'string', 'content')
  // eslint-disable-next-line no-control-regex
  return !/[^\u0000-ÿ]/.test(content)
}

/** Node's `v8.GCProfiler`: starts and stops, with no collections to report. */
export class GCProfiler {
  start() {
    this._startTime ??= Date.now()
  }

  stop() {
    if (this._startTime === undefined) return undefined
    const profile = { version: 1, startTime: this._startTime, statistics: [], endTime: Date.now() }
    this._startTime = undefined
    return profile
  }
}

function hook(name) {
  return (callback) => {
    checkType(callback, 'function', name)
    return () => {}
  }
}

/** Node's `v8.promiseHooks`: the hooks are accepted and never run (a webview has no promise hooks). */
export const promiseHooks = {
  onInit: hook('initHook'),
  onBefore: hook('beforeHook'),
  onAfter: hook('afterHook'),
  onSettled: hook('settledHook'),
  createHook({ init, before, after, settled } = {}) {
    for (const [name, callback] of Object.entries({ init, before, after, settled })) {
      if (callback !== undefined) checkType(callback, 'function', `${name}Hook`)
    }
    return () => {}
  },
}

function notBuildingSnapshot() {
  const error = new Error('Operation cannot be invoked when not building startup snapshot')
  error.code = 'ERR_NOT_BUILDING_SNAPSHOT'
  throw error
}

/** Node's `v8.startupSnapshot`, as in a Node that is not building a snapshot. */
export const startupSnapshot = {
  addSerializeCallback: notBuildingSnapshot,
  addDeserializeCallback: notBuildingSnapshot,
  setDeserializeMainFunction: notBuildingSnapshot,
  isBuildingSnapshot: () => false,
}

// --- serialization ------------------------------------------------------------------------------
//
// A byte stream of tagged values. Objects are numbered as they are written,
// so a value met again is a reference to the first (cycles, shared objects).

/** 'T', 'E', then the version the reader reports (V8's current one, which code compares against). */
const HEADER = [0x54, 0x45, 15]

const TAG = {
  undefined: 0, null: 1, true: 2, false: 3, number: 4, bigint: 5, string: 6, string16: 7, reference: 8, object: 9, array: 10, hole: 11,
  date: 12, regexp: 13, map: 14, set: 15, error: 16, arrayBuffer: 17, view: 18, buffer: 19, boxed: 20, transferred: 21,
}

const VIEWS = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array,
  BigInt64Array, BigUint64Array, DataView, globalThis.Float16Array,
]

const ERRORS = { EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError }

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const tagOf = (value) => Object.prototype.toString.call(value).slice(8, -1)

function cloneError(value) {
  let shown
  if (typeof value === 'function') shown = Function.prototype.toString.call(value)
  else if (typeof value === 'symbol') shown = value.toString()
  else shown = `#<${tagOf(value)}>`
  return new Error(`${shown} could not be cloned.`)
}

function versionError() {
  return new Error('Unable to deserialize cloned data due to invalid or unsupported version.')
}

function dataError() {
  return new Error('Unable to deserialize cloned data.')
}

/** Node's `v8.Serializer`. */
export class Serializer {
  constructor() {
    this._bytes = new Uint8Array(256)
    this._length = 0
    this._ids = new Map()
    this._transferred = new Map()
  }

  _reserve(count) {
    if (this._length + count > this._bytes.length) {
      const grown = new Uint8Array(Math.max(this._bytes.length * 2, this._length + count))
      grown.set(this._bytes.subarray(0, this._length))
      this._bytes = grown
    }
    this._length += count
    return this._length - count
  }

  _byte(value) {
    const at = this._reserve(1) // first: it may replace this._bytes
    this._bytes[at] = value
  }

  _varint(value) {
    for (; value >= 0x80; value = Math.floor(value / 0x80)) this._byte((value % 0x80) | 0x80)
    this._byte(value)
  }

  _raw(bytes) {
    const at = this._reserve(bytes.length)
    this._bytes.set(bytes, at)
  }

  _text(text) {
    const bytes = encoder.encode(text)
    this._varint(bytes.length)
    this._raw(bytes)
  }

  _string(text) {
    // UTF-8 cannot carry a lone surrogate: such strings go as their code units.
    if (text.isWellFormed?.() ?? !/[\ud800-\udfff]/.test(text)) {
      this._byte(TAG.string)
      this._text(text)
      return
    }
    this._byte(TAG.string16)
    this._varint(text.length)
    const at = this._reserve(text.length * 2)
    const view = new DataView(this._bytes.buffer)
    for (let i = 0; i < text.length; i++) view.setUint16(at + i * 2, text.charCodeAt(i), true)
  }

  writeHeader() {
    this._raw(HEADER)
  }

  writeUint32(value) {
    this._varint(value >>> 0)
  }

  writeUint64(hi, lo) {
    this._varint((hi >>> 0) * 0x100000000 + (lo >>> 0))
  }

  writeDouble(value) {
    const at = this._reserve(8)
    new DataView(this._bytes.buffer).setFloat64(at, value, true)
  }

  writeRawBytes(buffer) {
    if (!ArrayBuffer.isView(buffer)) throw typeError('ERR_INVALID_ARG_TYPE', 'source must be a TypedArray or a DataView')
    this._raw(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))
  }

  /** The ArrayBuffer is written as `id` only; the reader names its own with Deserializer#transferArrayBuffer. */
  transferArrayBuffer(id, arrayBuffer) {
    this._transferred.set(arrayBuffer, id >>> 0)
  }

  _setTreatArrayBufferViewsAsHostObjects() {}

  /** The bytes written so far, as a Buffer; the serializer is used up. */
  releaseBuffer() {
    const buffer = Buffer.from(this._bytes.buffer, 0, this._length)
    this._bytes = new Uint8Array(0)
    this._length = 0
    return buffer
  }

  writeValue(value) {
    switch (typeof value) {
      case 'undefined':
        this._byte(TAG.undefined)
        return true
      case 'boolean':
        this._byte(value ? TAG.true : TAG.false)
        return true
      case 'number':
        this._byte(TAG.number)
        this.writeDouble(value)
        return true
      case 'bigint':
        this._byte(TAG.bigint)
        this._text(value.toString())
        return true
      case 'string':
        this._string(value)
        return true
      case 'symbol':
      case 'function':
        throw cloneError(value)
    }
    if (value === null) {
      this._byte(TAG.null)
      return true
    }
    if (this._ids.has(value)) {
      this._byte(TAG.reference)
      this._varint(this._ids.get(value))
      return true
    }
    this._ids.set(value, this._ids.size)
    this._object(value)
    return true
  }

  _object(value) {
    const tag = tagOf(value)
    if (Array.isArray(value)) {
      this._byte(TAG.array)
      this._varint(value.length)
      for (let i = 0; i < value.length; i++) {
        if (i in value) this.writeValue(value[i])
        else this._byte(TAG.hole)
      }
    } else if (tag === 'Date') {
      this._byte(TAG.date)
      this.writeDouble(value.getTime())
    } else if (tag === 'RegExp') {
      this._byte(TAG.regexp)
      this._text(value.source)
      this._text(value.flags)
    } else if (tag === 'Map') {
      this._byte(TAG.map)
      this._varint(value.size)
      for (const [key, item] of value) {
        this.writeValue(key)
        this.writeValue(item)
      }
    } else if (tag === 'Set') {
      this._byte(TAG.set)
      this._varint(value.size)
      for (const item of value) this.writeValue(item)
    } else if (tag === 'Error' || value instanceof Error) {
      this._byte(TAG.error)
      this._text(String(value.name))
      this._text(String(value.message))
      this.writeValue(typeof value.stack === 'string' ? value.stack : undefined)
      this._byte('cause' in value ? 1 : 0)
      if ('cause' in value) this.writeValue(value.cause)
    } else if (tag === 'ArrayBuffer') {
      if (this._transferred.has(value)) {
        this._byte(TAG.transferred)
        this._varint(this._transferred.get(value))
      } else {
        this._byte(TAG.arrayBuffer)
        this._varint(value.byteLength)
        this._raw(new Uint8Array(value))
      }
    } else if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      if (Buffer.isBuffer(value)) {
        this._byte(TAG.buffer)
      } else {
        this._byte(TAG.view)
        this._byte(Math.max(0, VIEWS.findIndex((View) => View && value instanceof View)))
      }
      this._varint(bytes.length)
      this._raw(bytes)
    } else if (['Number', 'String', 'Boolean', 'BigInt'].includes(tag)) {
      this._byte(TAG.boxed)
      this.writeValue(value.valueOf())
    } else if (['Promise', 'WeakMap', 'WeakSet', 'WeakRef', 'Symbol', 'SharedArrayBuffer'].includes(tag)) {
      throw cloneError(value)
    } else {
      // Anything else as its own enumerable properties (a class instance arrives as a plain object).
      const keys = Object.keys(value)
      this._byte(TAG.object)
      this._varint(keys.length)
      for (const key of keys) {
        this._text(key)
        this.writeValue(value[key])
      }
    }
  }
}

/** Node's `v8.Deserializer`. */
export class Deserializer {
  constructor(buffer) {
    if (!ArrayBuffer.isView(buffer)) throw typeError('ERR_INVALID_ARG_TYPE', 'buffer must be a TypedArray or a DataView')
    this.buffer = buffer
    this._bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    this._at = 0
    this._objects = []
    this._transferred = new Map()
    this._version = 0
  }

  _take(count) {
    if (count < 0 || this._at + count > this._bytes.length) throw dataError()
    this._at += count
    return this._at - count
  }

  _byte() {
    return this._bytes[this._take(1)]
  }

  _varint() {
    let value = 0
    let scale = 1
    for (;;) {
      const byte = this._byte()
      value += (byte & 0x7f) * scale
      if (byte < 0x80) return value
      scale *= 0x80
    }
  }

  _text() {
    const length = this._varint()
    const at = this._take(length)
    return decoder.decode(this._bytes.subarray(at, at + length))
  }

  readHeader() {
    const at = this._bytes.length >= HEADER.length ? this._take(HEADER.length) : -1
    if (at < 0 || this._bytes[at] !== HEADER[0] || this._bytes[at + 1] !== HEADER[1]) throw versionError()
    this._version = this._bytes[at + 2]
    return true
  }

  getWireFormatVersion() {
    return this._version
  }

  readUint32() {
    return this._varint() >>> 0
  }

  readUint64() {
    const value = this._varint()
    return [Math.floor(value / 0x100000000) >>> 0, value >>> 0]
  }

  readDouble() {
    const at = this._take(8)
    return new DataView(this._bytes.buffer, this._bytes.byteOffset).getFloat64(at, true)
  }

  /** The offset of the next `length` bytes in `this.buffer`. */
  _readRawBytes(length) {
    return this._take(length)
  }

  readRawBytes(length) {
    const at = this._take(length)
    return Buffer.from(this._bytes.buffer, this._bytes.byteOffset + at, length)
  }

  transferArrayBuffer(id, arrayBuffer) {
    this._transferred.set(id >>> 0, arrayBuffer)
  }

  _copy() {
    const length = this._varint()
    const at = this._take(length)
    return this._bytes.slice(at, at + length)
  }

  readValue() {
    const tag = this._byte()
    const keep = (object) => {
      this._objects.push(object)
      return object
    }
    switch (tag) {
      case TAG.undefined: return undefined
      case TAG.null: return null
      case TAG.true: return true
      case TAG.false: return false
      case TAG.number: return this.readDouble()
      case TAG.bigint: return BigInt(this._text())
      case TAG.string: return this._text()
      case TAG.string16: {
        const length = this._varint()
        const at = this._take(length * 2)
        const view = new DataView(this._bytes.buffer, this._bytes.byteOffset)
        let text = ''
        for (let i = 0; i < length; i++) text += String.fromCharCode(view.getUint16(at + i * 2, true))
        return text
      }
      case TAG.reference: {
        const id = this._varint()
        if (id >= this._objects.length) throw dataError()
        return this._objects[id]
      }
      case TAG.array: {
        const length = this._varint()
        const array = keep(new Array(length))
        for (let i = 0; i < length; i++) {
          if (this._bytes[this._at] === TAG.hole) this._at++
          else array[i] = this.readValue()
        }
        return array
      }
      case TAG.date: return keep(new Date(this.readDouble()))
      case TAG.regexp: return keep(new RegExp(this._text(), this._text()))
      case TAG.map: {
        const map = keep(new Map())
        for (let count = this._varint(); count > 0; count--) map.set(this.readValue(), this.readValue())
        return map
      }
      case TAG.set: {
        const set = keep(new Set())
        for (let count = this._varint(); count > 0; count--) set.add(this.readValue())
        return set
      }
      case TAG.error: {
        const name = this._text()
        const error = keep(new (ERRORS[name] ?? Error)(this._text()))
        if (error.name !== name) Object.defineProperty(error, 'name', { value: name, writable: true, configurable: true })
        const stack = this.readValue()
        Object.defineProperty(error, 'stack', { value: stack, writable: true, configurable: true })
        if (this._byte()) Object.defineProperty(error, 'cause', { value: this.readValue(), writable: true, configurable: true })
        return error
      }
      case TAG.arrayBuffer: return keep(this._copy().buffer)
      case TAG.transferred: {
        const id = this._varint()
        if (!this._transferred.has(id)) throw dataError()
        return keep(this._transferred.get(id))
      }
      case TAG.view: {
        const View = VIEWS[this._byte()] ?? Uint8Array
        const bytes = this._copy()
        return keep(View === DataView ? new DataView(bytes.buffer) : new View(bytes.buffer, 0, bytes.length / View.BYTES_PER_ELEMENT))
      }
      case TAG.buffer: {
        const bytes = this._copy()
        return keep(Buffer.from(bytes.buffer, 0, bytes.length))
      }
      case TAG.boxed: {
        const index = this._objects.push(null) - 1
        return (this._objects[index] = Object(this.readValue()))
      }
      case TAG.object: {
        const object = keep({})
        for (let count = this._varint(); count > 0; count--) {
          const key = this._text()
          Object.defineProperty(object, key, { value: this.readValue(), writable: true, enumerable: true, configurable: true })
        }
        return object
      }
      default:
        throw dataError()
    }
  }
}

/** The serializer `v8.serialize` uses (in Node it adds typed arrays and Buffers, which Serializer writes here too). */
export class DefaultSerializer extends Serializer {}
export class DefaultDeserializer extends Deserializer {}

/** `v8.serialize(value)`: a Buffer `v8.deserialize` reads back (not V8's wire format). */
export function serialize(value) {
  const serializer = new DefaultSerializer()
  serializer.writeHeader()
  serializer.writeValue(value)
  return serializer.releaseBuffer()
}

/** `v8.deserialize(buffer)`: the value `v8.serialize` wrote. */
export function deserialize(buffer) {
  const deserializer = new DefaultDeserializer(buffer)
  deserializer.readHeader()
  return deserializer.readValue()
}

const v8 = {
  cachedDataVersionTag, getHeapSnapshot, getHeapStatistics, getHeapSpaceStatistics, getHeapCodeStatistics, getCppHeapStatistics,
  setFlagsFromString, Serializer, Deserializer, DefaultSerializer, DefaultDeserializer, deserialize, takeCoverage, stopCoverage,
  serialize, writeHeapSnapshot, promiseHooks, queryObjects, startupSnapshot, setHeapSnapshotNearHeapLimit, GCProfiler,
  isStringOneByteRepresentation,
}

export default v8
