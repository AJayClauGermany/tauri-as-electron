/**
 * experimental/cef: keep Tauri's IPC on the UI thread when the page runs in CEF.
 *
 * Tauri sends commands with a `fetch()` to its `ipc` scheme and falls back to
 * `window.ipc.postMessage` when that fails. On the system webviews the scheme
 * handler runs on the main thread. On CEF (Tauri's `tauri-cef-v3.0.0-alpha.27`)
 * it runs on Chromium's IO thread, holding Tauri's plugin lock while a
 * synchronous command waits for the main thread (creating a menu item does),
 * and the main thread wants that lock for its next event: the app hangs.
 * postMessage arrives on the UI thread, which is the main thread, so there
 * commands run as they do on wry. Refusing the first `ipc` fetch makes Tauri
 * switch to postMessage for the rest of the page's life.
 *
 * Binary command payloads then travel as JSON instead of a raw body, which
 * is slower for large buffers.
 */

/** A Chromium page that is neither WebView2 (Windows) nor Android's WebView: CEF. */
export function isCefPage(scope = globalThis) {
  const agent = scope.navigator?.userAgent ?? ''
  return /\bChrome\//.test(agent) && !/\bAndroid\b/.test(agent) && !scope.chrome?.webview && Boolean(scope.__TAURI_INTERNALS__)
}

/** Whether `input` (a fetch argument) is a Tauri IPC request: `http://ipc.localhost/<command>`. */
export function isIpcRequest(input) {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input ?? ''))
  return /^https?:\/\/ipc\.localhost\//i.test(url) || /^ipc:\/\//i.test(url)
}

/** Install the refusal once per page; returns whether it is in place. */
export function forcePostMessageIpc(scope = globalThis) {
  if (!isCefPage(scope) || typeof scope.fetch !== 'function') return false
  if (scope.fetch.__tauriElectronCefIpc) return true
  const original = scope.fetch
  const wrapped = function fetch(input, init) {
    if (isIpcRequest(input)) return Promise.reject(new TypeError('tauri-electron: IPC goes through postMessage on CEF'))
    return original.call(this, input, init)
  }
  wrapped.__tauriElectronCefIpc = true
  // Tauri announces its fallback with a warning: once per page, and expected here.
  const warn = scope.console?.warn
  if (warn) {
    scope.console.warn = function (...args) {
      if (typeof args[0] === 'string' && args[0].startsWith('IPC custom protocol failed')) {
        scope.console.warn = warn
        return
      }
      return warn.apply(this, args)
    }
  }
  scope.fetch = wrapped
  return true
}

forcePostMessageIpc()
