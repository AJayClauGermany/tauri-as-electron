/**
 * `node:events` for Electron code: `const { EventEmitter } = require('events')`
 * is common in main-process code. The EventEmitter tauri-electron's own
 * objects (app, BrowserWindow, ipcMain, …) are built on.
 */
import './internal/symbols.js'
import { EventEmitter } from './internal/emitter.js'
import { AsyncResource } from './node/async-hooks.js'

function abortError(signal) {
  const error = new Error('The operation was aborted', { cause: signal?.reason })
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

/**
 * Node's `events.once(emitter, name[, { signal }])`: resolves with the event
 * arguments; rejects on 'error', or when the signal aborts. `emitter` may be
 * an EventTarget too (the promise then resolves with `[event]`).
 */
export function once(emitter, name, options) {
  const signal = options?.signal
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    const target = typeof emitter.once !== 'function' && typeof emitter.addEventListener === 'function'
    const onAbort = () => {
      if (target) emitter.removeEventListener(name, onEvent)
      else emitter.off?.(name, onEvent)
      if (!target && name !== 'error') emitter.off?.('error', onError)
      reject(abortError(signal))
    }
    const onError = (error) => {
      emitter.off?.(name, onEvent)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    }
    const onEvent = (...args) => {
      if (!target && name !== 'error') emitter.off?.('error', onError)
      signal?.removeEventListener('abort', onAbort)
      resolve(args)
    }
    if (target) emitter.addEventListener(name, onEvent, { once: true })
    else emitter.once(name, onEvent)
    if (!target && name !== 'error') emitter.once?.('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Node's `events.on(emitter, name)`: an async iterator over the event's arguments. */
export function on(emitter, name, { signal } = {}) {
  const queue = []
  const waiting = []
  let failure = null
  let done = false
  const push = (item) => (waiting.length ? waiting.shift().resolve(item) : queue.push(item))
  const onEvent = (...args) => push({ value: args, done: false })
  const onError = (error) => {
    failure = error
    if (waiting.length) waiting.shift().reject(error)
  }
  const stop = () => {
    done = true
    emitter.off(name, onEvent)
    if (name !== 'error') emitter.off('error', onError)
    while (waiting.length) waiting.shift().resolve({ value: undefined, done: true })
  }
  emitter.on(name, onEvent)
  if (name !== 'error') emitter.on('error', onError)
  signal?.addEventListener('abort', () => onError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })), { once: true })
  return {
    next() {
      if (queue.length) return Promise.resolve(queue.shift())
      if (failure) {
        const error = failure
        failure = null
        stop()
        return Promise.reject(error)
      }
      if (done) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }))
    },
    return() {
      stop()
      return Promise.resolve({ value: undefined, done: true })
    },
    throw(error) {
      stop()
      return Promise.reject(error)
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }
}

export const captureRejectionSymbol = Symbol.for('nodejs.rejection')
export const errorMonitor = Symbol('events.errorMonitor')
export const defaultMaxListeners = 10

export function listenerCount(emitter, name) {
  return emitter.listenerCount(name)
}

export function getEventListeners(emitter, name) {
  if (typeof emitter.listeners === 'function') return emitter.listeners(name)
  return [] // EventTarget listeners cannot be listed
}

export function setMaxListeners() {}

/**
 * Node's `events.getMaxListeners(emitterOrTarget)`. tauri-electron's
 * emitters have no limit (Infinity: they never warn about leaks); an
 * EventTarget reports Node's default.
 */
export function getMaxListeners(emitterOrTarget) {
  if (typeof emitterOrTarget?.getMaxListeners === 'function') return emitterOrTarget.getMaxListeners()
  if (typeof EventTarget !== 'undefined' && emitterOrTarget instanceof EventTarget) return defaultMaxListeners
  const error = new TypeError('The "emitter" argument must be an instance of EventEmitter or EventTarget.')
  error.code = 'ERR_INVALID_ARG_TYPE'
  throw error
}

/** Whether the deprecated `domain` module took over emitters: never here. */
export const usingDomains = false

const kAsyncResource = Symbol('kAsyncResource')

/**
 * Node's `events.EventEmitterAsyncResource`: an emitter whose listeners run
 * in its AsyncResource's scope (which, like all of async_hooks here, tracks
 * nothing beyond the synchronous call).
 */
export class EventEmitterAsyncResource extends EventEmitter {
  constructor(options = undefined) {
    let name
    if (typeof options === 'string') {
      name = options
      options = undefined
    } else {
      if (new.target === EventEmitterAsyncResource && typeof options?.name !== 'string') {
        const error = new TypeError(`The "options.name" property must be of type string. Received ${options?.name === null ? 'null' : typeof options?.name}`)
        error.code = 'ERR_INVALID_ARG_TYPE'
        throw error
      }
      name = options?.name || new.target.name
    }
    super()
    const resource = new AsyncResource(name, options)
    Object.defineProperty(resource, 'eventEmitter', { get: () => this, enumerable: false })
    this[kAsyncResource] = resource
  }

  emit(event, ...args) {
    return this.asyncResource.runInAsyncScope(super.emit, this, event, ...args)
  }

  emitDestroy() {
    this.asyncResource.emitDestroy()
  }

  get asyncId() {
    return this.asyncResource.asyncId()
  }

  get triggerAsyncId() {
    return this.asyncResource.triggerAsyncId()
  }

  get asyncResource() {
    return this[kAsyncResource]
  }
}

/** Node's `events.addAbortListener(signal, listener)`: returns a disposable. */
export function addAbortListener(signal, listener) {
  if (signal.aborted) queueMicrotask(() => listener())
  else signal.addEventListener('abort', listener, { once: true })
  return { [Symbol.dispose ?? Symbol.for('nodejs.dispose')]: () => signal.removeEventListener('abort', listener) }
}

Object.assign(EventEmitter, {
  EventEmitter,
  once,
  on,
  captureRejectionSymbol,
  errorMonitor,
  defaultMaxListeners,
  listenerCount,
  getEventListeners,
  setMaxListeners,
  getMaxListeners,
  addAbortListener,
  usingDomains,
  EventEmitterAsyncResource,
  captureRejections: false,
  init() {
    EventEmitter.call(this)
  },
})

export { EventEmitter }
export default EventEmitter
