/**
 * The main process's global `fetch` and `XMLHttpRequest`, without CORS.
 *
 * Electron's main process is Node: its `fetch` (and the HTTP adapter axios,
 * got or node-fetch pick there) talks to any server. Here the main process
 * is a page of the webview, whose `fetch` and `XMLHttpRequest` apply the
 * same-origin policy, and bundlers give HTTP libraries their browser builds
 * (axios then uses `XMLHttpRequest`). So in the main process, requests to
 * http(s) servers other than the app's own origin go through
 * `@tauri-apps/plugin-http` (Rust's reqwest), like `net.fetch`, and everything
 * else (the app's own files, Tauri's IPC, custom schemes, `data:` / `blob:`,
 * synchronous requests) stays with the webview.
 *
 * Unlike `net.fetch` this is Node's fetch: `session.webRequest` listeners and
 * the session's proxy do not apply. Renderer windows keep the webview's
 * `fetch`, with CORS, as in Electron.
 */
import { fetch as httpFetch } from '@tauri-apps/plugin-http'
import { inTauri, isMainProcess } from '../internal/runtime.js'
import { hasFeature, hasNativePlugin } from '../internal/native.js'

/** The absolute URL a request is for, or null when it cannot be told. */
export function requestUrl(input, base = globalThis.location?.href) {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    return raw === undefined || raw === null ? null : new URL(String(raw), base)
  } catch {
    return null
  }
}

/**
 * Whether a request leaves the webview's network stack: http(s), and neither
 * the app's own origin (the dev server, or `http://tauri.localhost` on
 * Windows) nor one of Tauri's schemes, which Windows serves as
 * `http://<scheme>.localhost`.
 */
export function leavesWebview(url, origin = globalThis.location?.origin) {
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false
  if (origin && url.origin === origin) return false
  if (url.hostname.endsWith('.localhost') && !url.port) return false
  return true
}

/** `fetch()` init for plugin-http: Node's `redirect: 'manual'` / `'error'` do not follow redirects. */
function httpInit(init) {
  if (!init || (init.redirect !== 'manual' && init.redirect !== 'error') || init.maxRedirections !== undefined) return init
  return { ...init, maxRedirections: 0 }
}

/** Wrap a `fetch`: http(s) requests to other origins go to `direct`. */
export function nodeFetch(webviewFetch, direct = httpFetch, available = () => true) {
  return function fetch(input, init) {
    if (!available() || !leavesWebview(requestUrl(input))) return webviewFetch(input, init)
    return direct(input, httpInit(init))
  }
}

// --- XMLHttpRequest ---------------------------------------------------------------------------------

const EVENTS = ['readystatechange', 'loadstart', 'progress', 'load', 'error', 'abort', 'timeout', 'loadend']

class Target extends EventTarget {
  constructor() {
    super()
    for (const type of EVENTS) this[`on${type}`] = null
  }

  _fire(type, detail) {
    const event = type === 'readystatechange' || typeof ProgressEvent !== 'function' ? new Event(type) : new ProgressEvent(type, detail)
    const handler = this[`on${type}`]
    if (typeof handler === 'function') {
      try {
        handler.call(this, event)
      } catch (error) {
        queueMicrotask(() => {
          throw error
        })
      }
    }
    this.dispatchEvent(event)
  }
}

const invalidState = (message) => (typeof DOMException === 'function' ? new DOMException(message, 'InvalidStateError') : new Error(message))

/**
 * An XMLHttpRequest answered by `fetch`: asynchronous requests only, the
 * whole body buffered (`progress` events as chunks arrive), response types
 * `''` / `'text'` / `'json'` / `'arraybuffer'` / `'blob'`. Upload progress is
 * not reported; `withCredentials` has no meaning (there are no webview cookies).
 */
export class FetchXMLHttpRequest extends Target {
  constructor(direct = httpFetch) {
    super()
    this._direct = direct
    this._request = null
    this._headers = new Headers()
    this._response = null
    this._chunks = []
    this._received = 0
    this._controller = null
    this._timer = null
    this._sent = false
    this._settled = false
    this.readyState = 0
    this.status = 0
    this.statusText = ''
    this.responseURL = ''
    this.responseType = ''
    this.timeout = 0
    this.withCredentials = false
    this.upload = new Target()
  }

  open(method, url, async = true, user, password) {
    if (async === false) throw invalidState('Synchronous requests go through the webview: open them on a native XMLHttpRequest.')
    this._abortTransfer()
    this._request = { method: String(method).toUpperCase(), url: String(url) }
    this._headers = new Headers()
    if (user !== undefined && user !== null) this._headers.set('authorization', `Basic ${btoa(`${user}:${password ?? ''}`)}`)
    this._reset()
    this.readyState = 1
    this._fire('readystatechange')
  }

  _reset() {
    this._response = null
    this._chunks = []
    this._received = 0
    this._sent = false
    this._settled = false
    this.status = 0
    this.statusText = ''
    this.responseURL = ''
  }

  setRequestHeader(name, value) {
    if (this.readyState !== 1 || this._sent) throw invalidState("Failed to execute 'setRequestHeader' on 'XMLHttpRequest': The object's state must be OPENED.")
    this._headers.append(name, value)
  }

  overrideMimeType(mime) {
    this._mime = mime
  }

  getResponseHeader(name) {
    return this._response?.headers.get(name) ?? null
  }

  getAllResponseHeaders() {
    if (!this._response) return ''
    return [...this._response.headers].map(([name, value]) => `${name}: ${value}\r\n`).join('')
  }

  send(body = null) {
    if (this.readyState !== 1 || this._sent) throw invalidState("Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED.")
    this._sent = true
    const { method, url } = this._request
    const controller = (this._controller = new AbortController())
    const bodyless = method === 'GET' || method === 'HEAD'
    this._fire('loadstart', { loaded: 0, total: 0 })
    if (this.timeout > 0) {
      this._timer = setTimeout(() => {
        if (this._settled) return
        this._finish('timeout')
        controller.abort()
      }, this.timeout)
    }
    Promise.resolve()
      .then(() => this._direct(url, { method, headers: this._headers, body: bodyless || body === null ? undefined : body, signal: controller.signal }))
      .then((response) => this._receive(response, controller))
      .catch(() => {
        if (this._controller === controller && !this._settled) this._finish('error')
      })
  }

  async _receive(response, controller) {
    if (this._controller !== controller || this._settled) return
    this._response = response
    this.status = response.status
    this.statusText = response.statusText
    this.responseURL = response.url || this._request.url
    this.readyState = 2
    this._fire('readystatechange')
    const length = Number(response.headers.get('content-length'))
    const total = Number.isFinite(length) && length > 0 ? length : 0
    const progress = () => ({ lengthComputable: total > 0, loaded: this._received, total })
    const reader = response.body?.getReader?.()
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read()
        if (this._controller !== controller || this._settled) return
        if (done) break
        this._chunks.push(value)
        this._received += value.byteLength
        this.readyState = 3
        this._fire('readystatechange')
        this._fire('progress', progress())
      }
    } else {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (this._controller !== controller || this._settled) return
      this._chunks.push(bytes)
      this._received = bytes.byteLength
    }
    this._finish('load', progress())
  }

  /** DONE: `'load'`, or `'error'` / `'timeout'` / `'abort'` with nothing received. */
  _finish(type, detail = { loaded: 0, total: 0 }) {
    this._settled = true
    clearTimeout(this._timer)
    if (type !== 'load') {
      this._response = null
      this._chunks = []
      this._received = 0
      this.status = 0
      this.statusText = ''
    }
    this.readyState = 4
    this._fire('readystatechange')
    this._fire(type, detail)
    this._fire('loadend', detail)
  }

  _abortTransfer() {
    clearTimeout(this._timer)
    const controller = this._controller
    this._controller = null
    controller?.abort()
  }

  abort() {
    const active = this._sent && !this._settled
    if (active) this._finish('abort')
    this._abortTransfer()
    this.readyState = 0
  }

  _bytes() {
    if (this._chunks.length !== 1) {
      const all = new Uint8Array(this._received)
      let at = 0
      for (const chunk of this._chunks) {
        all.set(chunk, at)
        at += chunk.byteLength
      }
      this._chunks = [all]
    }
    return this._chunks[0] ?? new Uint8Array(0)
  }

  get responseText() {
    if (this.responseType !== '' && this.responseType !== 'text') {
      throw invalidState("Failed to read the 'responseText' property from 'XMLHttpRequest': The value is only accessible if the object's 'responseType' is '' or 'text'.")
    }
    if (this.readyState < 3) return ''
    const charset = /charset=([^;]+)/i.exec(this._mime ?? this.getResponseHeader('content-type') ?? '')?.[1]?.trim()
    let decoder
    try {
      decoder = new TextDecoder(charset || 'utf-8')
    } catch {
      decoder = new TextDecoder()
    }
    return decoder.decode(this._bytes())
  }

  get response() {
    if (this.responseType === '' || this.responseType === 'text') return this.responseText
    if (this.readyState !== 4 || !this._response) return null
    const bytes = this._bytes()
    switch (this.responseType) {
      case 'json':
        try {
          return JSON.parse(new TextDecoder().decode(bytes))
        } catch {
          return null
        }
      case 'arraybuffer':
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      case 'blob':
        return new Blob([bytes], { type: this._mime ?? this.getResponseHeader('content-type') ?? '' })
      default:
        return null
    }
  }

  get responseXML() {
    return null
  }
}

for (const [name, value] of Object.entries({ UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 })) {
  Object.defineProperty(FetchXMLHttpRequest, name, { value, enumerable: true })
  Object.defineProperty(FetchXMLHttpRequest.prototype, name, { value, enumerable: true })
}

/** What an app may set before `open()`, carried over to the request that answers it. */
const CARRIED = ['responseType', 'timeout', 'withCredentials', ...EVENTS.map((type) => `on${type}`)]

/**
 * An `XMLHttpRequest` constructor whose objects are native until `open()`
 * names an http(s) URL of another origin (asynchronously): from then on a
 * FetchXMLHttpRequest answers. `instanceof XMLHttpRequest` holds either way.
 */
export function nodeXMLHttpRequest(Native, direct = httpFetch, available = () => true) {
  function XMLHttpRequest() {
    let current = new Native()
    const listeners = []
    const bound = new Map()
    const open = (method, url, async = true, ...rest) => {
      const wanted = async !== false && available() && leavesWebview(requestUrl(url))
      if (wanted !== current instanceof FetchXMLHttpRequest) {
        const next = wanted ? new FetchXMLHttpRequest(direct) : new Native()
        for (const key of CARRIED) {
          const value = current[key]
          if (value !== undefined && value !== null && value !== '' && value !== 0 && value !== false) next[key] = value
        }
        for (const args of listeners) next.addEventListener(...args)
        current = next
        bound.clear()
      }
      return current.open(method, url, async, ...rest)
    }
    return new Proxy(this, {
      get(_, key) {
        if (key === 'open') return open
        const value = Reflect.get(current, key, current)
        if (typeof value !== 'function') return value
        if (!bound.has(key)) {
          bound.set(
            key,
            key === 'addEventListener'
              ? (...args) => {
                  listeners.push(args)
                  return current.addEventListener(...args)
                }
              : value.bind(current),
          )
        }
        return bound.get(key)
      },
      set: (_, key, value) => Reflect.set(current, key, value, current),
      has: (_, key) => key in current,
      getPrototypeOf: () => Native.prototype,
    })
  }
  XMLHttpRequest.prototype = Native.prototype
  for (const name of ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE']) {
    Object.defineProperty(XMLHttpRequest, name, { value: Native[name], enumerable: true })
  }
  return XMLHttpRequest
}

let installed = false

/**
 * Replace the main process's `fetch` and `XMLHttpRequest` (see the top of
 * this file). Needs the `net` feature of tauri-plugin-electron (plugin-http);
 * without it, or outside the main process, nothing changes.
 */
export function installMainNetworking() {
  if (installed || !inTauri || !isMainProcess) return
  installed = true
  // Known only once the plugin has answered (before `ready`); until then the webview's.
  const available = () => hasNativePlugin() && hasFeature('net')
  if (typeof globalThis.fetch === 'function') globalThis.fetch = nodeFetch(globalThis.fetch.bind(globalThis), httpFetch, available)
  if (typeof globalThis.XMLHttpRequest === 'function') globalThis.XMLHttpRequest = nodeXMLHttpRequest(globalThis.XMLHttpRequest, httpFetch, available)
}
