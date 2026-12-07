/**
 * `window.open()` returns a WindowProxy-like object, and the opened page has
 * `window.opener` (docs/ROADMAP.md E21). Each window is a separate webview, as
 * a cross-origin window is in Electron, so these offer what a cross-origin
 * WindowProxy offers: `postMessage()`, `close()`, `closed`, `focus()`,
 * `blur()` and setting `location`. Messages travel through the main process
 * (structured-clone-like encoding) and arrive as `message` events whose
 * `source` is the other side's proxy and whose `origin` is the sender's.
 */
import { encode, decode } from '../internal/serialize.js'

/** A WindowProxy for the window opened with id `id`; `send(action, data)` reaches the main process. */
export function createOpenedWindowProxy(id, url, send) {
  const state = { closed: false, href: url }
  const proxy = {
    get closed() {
      return state.closed
    },
    get opener() {
      return globalThis.window ?? null
    },
    close() {
      if (!state.closed) send('close', { id })
    },
    focus() {
      send('focus', { id })
    },
    blur() {},
    postMessage(message, targetOrigin = '*', transfer) {
      if (state.closed) return
      const origin = typeof targetOrigin === 'object' && targetOrigin ? targetOrigin.targetOrigin ?? '*' : targetOrigin
      void transfer
      send('post', { id, message: encode([message]), targetOrigin: String(origin) })
    },
    get location() {
      const navigate = (href) => {
        state.href = String(href)
        send('navigate', { id, url: state.href })
      }
      return {
        get href() { return state.href },
        set href(href) { navigate(href) },
        assign: navigate,
        replace: navigate,
        toString: () => state.href,
      }
    },
    set location(href) {
      state.href = String(href)
      send('navigate', { id, url: state.href })
    },
    get window() { return proxy },
    get self() { return proxy },
  }
  return { proxy, state }
}

/** `window.opener` of an opened page: messages go back to the page that opened it. */
export function createOpenerProxy(send) {
  return {
    closed: false,
    postMessage(message, targetOrigin = '*') {
      const origin = typeof targetOrigin === 'object' && targetOrigin ? targetOrigin.targetOrigin ?? '*' : targetOrigin
      send('opener-post', { message: encode([message]), targetOrigin: String(origin) })
    },
    focus() {
      send('opener-focus', {})
    },
    blur() {},
    close() {},
  }
}

/** The origin of a URL, also for custom schemes (`tauri://localhost`), which URL#origin calls 'null'. */
export function originOf(href) {
  try {
    const url = new URL(href)
    return url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin
  } catch {
    return ''
  }
}

/** Whether a message posted for `targetOrigin` may be delivered to a page of `origin`. */
export function originMatches(targetOrigin, origin, senderOrigin) {
  if (!targetOrigin || targetOrigin === '*') return true
  // '/': the sender's own origin.
  if (targetOrigin === '/') return Boolean(senderOrigin) && senderOrigin === origin
  try {
    return originOf(targetOrigin) === origin
  } catch {
    return false
  }
}

/** Delivers a message from the main process as a `message` event on `target` (the window). */
export function deliverWindowMessage(target, { message, origin, targetOrigin }, source) {
  if (!originMatches(targetOrigin, originOf(target.location?.href), origin)) return false
  const [data] = decode(message)
  const event = new MessageEvent('message', { data, origin: origin ?? '' })
  // MessageEventInit only takes real windows and ports as `source`.
  if (source) Object.defineProperty(event, 'source', { value: source })
  target.dispatchEvent(event)
  return true
}
