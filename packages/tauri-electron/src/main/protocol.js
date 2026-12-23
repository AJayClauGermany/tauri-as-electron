/**
 * protocol, on top of tauri-plugin-electron's custom URI schemes.
 *
 * Tauri registers URI schemes when the app is built, so each scheme passed
 * to `protocol.handle()` must also be declared in Rust:
 *
 *   tauri_plugin_electron::Builder::new().protocol("app").build()
 *
 * Requests for those schemes are forwarded to the main process and answered
 * by the handler registered here, which returns a `Response` like in
 * Electron. On Windows and Android, Tauri serves a scheme as
 * `http://<scheme>.localhost/<path>`; handlers still see `<scheme>://...`.
 *
 * The deprecated `register{File,Buffer,String,Http}Protocol` callback forms
 * are adapters onto `handle()`; files are read with `net.fetch('file://…')`.
 */
import { NotImplementedError, warnOnce } from '../internal/runtime.js'
import { onBridgeRequest, startBridgeListener } from '../internal/native.js'
import { base64ToBytes, bytesToBase64 } from '../internal/serialize.js'
import { platform } from '../process.js'
import { pathToFileURL } from '../url.js'
import { protocolWithWebRequest } from './web-request.js'
import { allowRuntimeInCsp, allowRuntimeInPolicy, injectRendererScript } from '../internal/page-html.js'

const BUILTIN = new Set(['http', 'https', 'file', 'about', 'data', 'blob', 'ws', 'wss'])
const handlers = new Map()
const privileged = new Map()

/** True for URLs whose scheme is a custom one (not http/https/file/...). */
export function isCustomScheme(url) {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(String(url))
  return Boolean(match) && !BUILTIN.has(match[1].toLowerCase()) && match[1].toLowerCase() !== 'tauri'
}

/**
 * The host the app last loaded a page of each scheme from. Windows and Android have no
 * room for it (`http://<scheme>.localhost`), and handlers check it (`host === 'bundle'`,
 * as in Electron's security guide). Apps use one host per scheme.
 */
const hosts = new Map()

/** `scheme://host/path` -> the URL Tauri serves it at on this platform. */
export function toNativeSchemeUrl(url, onPlatform = platform) {
  if (!isCustomScheme(url)) return String(url)
  if (onPlatform !== 'win32' && onPlatform !== 'android') return String(url)
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(String(url))
  if (!match) return String(url)
  const [, scheme, host, rest] = match
  if (host) hosts.set(scheme.toLowerCase(), host)
  return `http://${scheme.toLowerCase()}.localhost${rest.startsWith('/') ? rest : `/${rest}`}`
}

/** The URL Tauri reports -> the `scheme://` URL Electron handlers expect. */
export function fromNativeSchemeUrl(url, scheme, onPlatform = platform) {
  if (onPlatform !== 'win32' && onPlatform !== 'android') return String(url)
  // Rust passes `<scheme>://localhost/…`, which the webview layer made of the http form.
  const name = scheme.toLowerCase()
  const prefix = [`http://${name}.localhost`, `${name}://localhost`].find((start) => String(url).toLowerCase().startsWith(start))
  if (!prefix) return String(url)
  const rest = String(url).slice(prefix.length)
  return `${scheme}://${hosts.get(name) ?? 'localhost'}${rest.startsWith('/') ? rest : `/${rest}`}`
}

async function serializeResponse(response) {
  if (!(response instanceof Response)) {
    // Deprecated callback APIs (and lazy handlers) may return plain objects.
    response = toResponse(response)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  return {
    status: response.status,
    headers: [...response.headers.entries()],
    body: bytesToBase64(bytes),
    base64: true,
  }
}

/** Accepts what the deprecated register*Protocol callbacks accept. */
function toResponse(value) {
  if (value instanceof Response) return value
  if (value == null) return new Response(null, { status: 404 })
  if (typeof value === 'string' || value instanceof Uint8Array || value instanceof ArrayBuffer) return new Response(value)
  const headers = new Headers(value.headers ?? {})
  if (value.mimeType && !headers.has('content-type')) {
    headers.set('content-type', value.charset ? `${value.mimeType}; charset=${value.charset}` : value.mimeType)
  }
  if (value.error !== undefined && value.error !== 0) return new Response(null, { status: 500 })
  return new Response(value.data ?? null, { status: value.statusCode ?? 200, headers })
}

/** Answer a request Rust forwarded for a custom scheme (exported for tests). */
export async function onRequest(payload) {
  const handler = handlers.get(payload.scheme)
  if (!handler) return { status: 404, body: `No handler registered for '${payload.scheme}'` }
  const method = payload.method ?? 'GET'
  const init = { method, headers: payload.headers ?? [] }
  if (method !== 'GET' && method !== 'HEAD' && payload.body) init.body = base64ToBytes(payload.body)
  const url = fromNativeSchemeUrl(payload.url, payload.scheme)
  const own = await ownResource(url, payload)
  if (own) return serializeResponse(own)
  const request = new Request(url, init)
  // session.webRequest of the requesting page's session applies around the handler.
  const serve = async (req) => toResponse(await handler(req))
  return serializeResponse(await withRendererScript(await protocolWithWebRequest(request, payload.from, serve, serveOther), init.headers))
}

const appConfig = () => globalThis.__TAURI_ELECTRON_APP__ ?? {}

/**
 * Pages of the app's own scheme (`app://bundle/index.html`, what Electron's security
 * guide recommends over file://) are windows' pages like any other: the preload and IPC
 * work in them. The renderer script is added to the HTML the handler returns, and served
 * from the same origin, which is what a `script-src 'self'` policy allows.
 */
async function ownResource(url, payload) {
  const { rendererScript, log } = appConfig()
  if (!rendererScript) return null
  const pathname = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(url)?.[1]
  if (pathname === rendererScript) return fetch(new URL(rendererScript, globalThis.location.origin))
  if (log && pathname === log) {
    fetch(new URL(log, globalThis.location.origin), { method: 'POST', body: base64ToBytes(payload.body ?? '') }).catch(() => {})
    return new Response(null, { status: 204 })
  }
  return null
}

async function withRendererScript(response, requestHeaders) {
  const { rendererScript } = appConfig()
  response = toResponse(response)
  if (!rendererScript || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) return response
  // A page, not HTML some script fetches (`Accept: */*`).
  const accept = new Headers(requestHeaders).get('accept')
  if (accept && !/text\/html/i.test(accept)) return response
  const html = await response.text()
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  const policy = headers.get('content-security-policy')
  if (policy) headers.set('content-security-policy', allowRuntimeInPolicy(policy, { ownScript: true }))
  return new Response(injectRendererScript(allowRuntimeInCsp(html, { ownScript: true }), rendererScript), { status: response.status, headers })
}

/** Whether `url` is on a scheme the app handles, whose pages get the renderer script (see withRendererScript). */
export function isHandledPage(url) {
  if (!appConfig().rendererScript) return false
  const text = String(url)
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1].toLowerCase()
  if (scheme && handlers.has(scheme)) return true
  const host = /^https?:\/\/([a-z][a-z0-9+.-]*)\.localhost(?:\/|$)/i.exec(text)?.[1].toLowerCase()
  return Boolean(host) && handlers.has(host)
}

/** A webRequest redirect to another URL: its scheme's handler, or net.fetch. */
async function serveOther(request) {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(request.url)?.[1]?.toLowerCase()
  if (scheme && handlers.has(scheme)) return toResponse(await handlers.get(scheme)(request))
  const { fetchDirect } = await import('./net.js')
  return fetchDirect(request.url, { method: request.method, headers: [...request.headers.entries()] })
}

let listening = false
function listen() {
  if (listening) return
  listening = true
  onBridgeRequest('protocol', onRequest)
  startBridgeListener()
}

function adaptCallbackProtocol(scheme, legacyHandler, transform) {
  protocol.handle(scheme, (request) => new Promise((resolve) => {
    const legacyRequest = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), referrer: request.referrer }
    legacyHandler(legacyRequest, (result) => resolve(transform(result)))
  }))
  return true
}

/**
 * There is no intercepting built-in schemes. For `file:` an app can go on without it: its
 * pages are not files here but on the app's own origin, where the root-absolute URLs
 * (`/_next/…`, `/static/…`) such interceptors exist for resolve by themselves.
 */
function intercept(api, scheme) {
  if (String(scheme).toLowerCase() !== 'file') throw new NotImplementedError(`protocol.${api}`, { reason: 'unsupported', hint: 'Tauri cannot intercept built-in schemes.' })
  warnOnce(`protocol.${api}`, `protocol.${api}('file'): the handler is not called; the app's pages and their files are served from the app's own origin.`)
  return true
}

export const protocol = {
  registerSchemesAsPrivileged(schemes) {
    for (const entry of schemes ?? []) privileged.set(entry.scheme, entry.privileges ?? {})
  },

  /** Privileges recorded by registerSchemesAsPrivileged (informational). */
  _privileges: privileged,

  handle(scheme, handler) {
    if (handlers.has(scheme)) throw new Error(`Failed to register protocol: ${scheme}`)
    handlers.set(scheme, handler)
    listen()
  },

  unhandle(scheme) {
    handlers.delete(scheme)
  },

  isProtocolHandled(scheme) {
    return Promise.resolve(handlers.has(scheme) || BUILTIN.has(String(scheme).toLowerCase()))
  },

  // --- deprecated callback APIs ---------------------------------------------
  registerStringProtocol(scheme, handler) {
    return adaptCallbackProtocol(scheme, handler, (result) => toResponse(typeof result === 'string' ? { data: result, mimeType: 'text/plain' } : result))
  },

  registerBufferProtocol(scheme, handler) {
    return adaptCallbackProtocol(scheme, handler, (result) => toResponse(result))
  },

  registerHttpProtocol(scheme, handler) {
    return adaptCallbackProtocol(scheme, handler, async (result) => {
      const { fetchDirect } = await import('./net.js')
      return fetchDirect(result.url, { method: result.method ?? 'GET', headers: result.headers, body: result.uploadData?.data })
    })
  },

  /** The callback gets a path or `{ path, headers, statusCode }` (or `{ error }`, or nothing: 404). */
  registerFileProtocol(scheme, handler) {
    return adaptCallbackProtocol(scheme, handler, async (result) => {
      const path = typeof result === 'string' ? result : result?.path
      if (!path || (result?.error !== undefined && result.error !== 0)) return new Response(null, { status: 404 })
      const { fetchDirect } = await import('./net.js')
      let file
      try {
        file = await fetchDirect(pathToFileURL(path))
      } catch (error) {
        if (error?.name === 'NotImplementedError') throw error
        return new Response(null, { status: error?.message === 'net::ERR_ACCESS_DENIED' ? 403 : 404 })
      }
      const headers = new Headers(file.headers)
      for (const [name, value] of Object.entries(result?.headers ?? {})) headers.set(name, value)
      if (result?.mimeType) headers.set('content-type', result.charset ? `${result.mimeType}; charset=${result.charset}` : result.mimeType)
      const status = result?.statusCode ?? 200
      // Statuses that cannot carry a body (Response() throws otherwise).
      return new Response([101, 204, 205, 304].includes(status) ? null : file.body, { status, headers })
    })
  },

  registerStreamProtocol() {
    throw new NotImplementedError('protocol.registerStreamProtocol', { reason: 'unsupported', hint: 'Use protocol.handle() and return a Response.' })
  },

  unregisterProtocol(scheme) {
    return handlers.delete(scheme)
  },

  isProtocolRegistered(scheme) {
    return handlers.has(scheme)
  },

  interceptFileProtocol: (scheme) => intercept('interceptFileProtocol', scheme),
  interceptStringProtocol: (scheme) => intercept('interceptStringProtocol', scheme),
  interceptBufferProtocol: (scheme) => intercept('interceptBufferProtocol', scheme),
  interceptHttpProtocol: (scheme) => intercept('interceptHttpProtocol', scheme),
  interceptStreamProtocol: (scheme) => intercept('interceptStreamProtocol', scheme),
  uninterceptProtocol() {
    return false
  },
  isProtocolIntercepted() {
    return false
  },
}

