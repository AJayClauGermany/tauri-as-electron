/**
 * `nodeIntegrationInWorker` (docs/ROADMAP.md E20): in such a window,
 * `new Worker(url)` starts tauri-electron's worker runtime (the one
 * worker_threads uses) and runs `url` in it, with `require()`, `process`,
 * `Buffer` and the Node built-ins, as Electron gives a Web Worker. It is
 * still a Web Worker to the page: `postMessage` / `onmessage`,
 * `terminate()`, `onerror`, and `self.postMessage` / `onmessage` /
 * `importScripts` / `close()` inside.
 *
 * Native calls go through the window, which tauri-plugin-electron grants the
 * `node-*` permissions for (the worker's requests count as the window's).
 */
import { Worker as ThreadWorker, WEB_WORKER } from '../node/worker-threads.js'

const HANDLERS = ['message', 'messageerror', 'error']

/**
 * The page's `Worker` for such a window. `native` is the browser's: the
 * worker registry's `create()` calls the global `Worker`, which is this class
 * once installed.
 */
export function createNodeWorkerClass(base = globalThis.location?.href, native = null) {
  class Worker extends EventTarget {
    constructor(url, options = {}) {
      super()
      if (url === undefined) throw new TypeError("Failed to construct 'Worker': 1 argument required, but only 0 present.")
      const href = new URL(String(url), base).href
      const type = options?.type === 'module' ? 'module' : 'classic'
      const replaced = globalThis.Worker
      if (native) globalThis.Worker = native
      let inner
      try {
        inner = new ThreadWorker(href, { [WEB_WORKER]: { url: href, type }, name: options?.name })
      } finally {
        globalThis.Worker = replaced
      }
      Object.defineProperty(this, '_inner', { value: inner })
      const handlers = {}
      Object.defineProperty(this, '_handlers', { value: handlers })
      inner.on('web-message', (data, ports) => this.dispatchEvent(new MessageEvent('message', { data, ports: [...(ports ?? [])] })))
      inner.on('messageerror', () => this.dispatchEvent(new MessageEvent('messageerror')))
      inner.on('error', (error) => {
        const message = `Uncaught ${error?.name ?? 'Error'}: ${error?.message ?? error}`
        const event = typeof ErrorEvent === 'function' ? new ErrorEvent('error', { error, message, cancelable: true }) : Object.assign(new Event('error', { cancelable: true }), { error, message })
        this.dispatchEvent(event)
        if (!event.defaultPrevented) console.error(error)
      })
    }

    postMessage(message, transfer) {
      const list = Array.isArray(transfer) ? transfer : transfer?.transfer ?? []
      this._inner.postMessage(message, list)
    }

    terminate() {
      this._inner.terminate()
    }
  }
  for (const name of HANDLERS) {
    Object.defineProperty(Worker.prototype, `on${name}`, {
      configurable: true,
      enumerable: true,
      get() {
        return this._handlers[name] ?? null
      },
      set(fn) {
        const previous = this._handlers[name]
        if (previous) this.removeEventListener(name, previous.listener)
        if (typeof fn !== 'function') {
          delete this._handlers[name]
          return
        }
        const listener = (event) => {
          const result = fn.call(this, event)
          if (name === 'error' && result === true) event.preventDefault()
        }
        this._handlers[name] = Object.assign(fn, { listener })
        this.addEventListener(name, listener)
      },
    })
  }
  return Worker
}

/** Replaces the page's `Worker` (the native one stays reachable as `Worker.native`). */
export function installNodeWorkers() {
  const native = globalThis.Worker
  if (!native || native.__tauriElectronNode) return
  const Worker = createNodeWorkerClass(globalThis.location?.href, native)
  Object.defineProperty(Worker, '__tauriElectronNode', { value: true })
  Object.defineProperty(Worker, 'native', { value: native })
  globalThis.Worker = Worker
}
