/** webFrame: zoom via Tauri's webview zoom, CSS/JS injection in-page. */
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { report } from '../internal/runtime.js'

let zoomFactor = 1
let cssKey = 1

export const webFrame = {
  setZoomFactor(factor) {
    zoomFactor = factor
    getCurrentWebview().setZoom(factor).catch(report('webFrame.setZoomFactor'))
  },
  getZoomFactor: () => zoomFactor,
  setZoomLevel(level) {
    webFrame.setZoomFactor(Math.pow(1.2, level))
  },
  getZoomLevel: () => Math.log(zoomFactor) / Math.log(1.2),
  setVisualZoomLevelLimits() {},
  insertCSS(css) {
    const style = document.createElement('style')
    style.id = `tauri-electron-webframe-css-${cssKey++}`
    style.textContent = css
    document.head.appendChild(style)
    return style.id
  },
  removeInsertedCSS(key) {
    document.getElementById(key)?.remove()
  },
  executeJavaScript(code) {
    return Promise.resolve().then(() => (0, eval)(code))
  },
  /** There is a single world: the scripts run in the page, the last one's value is the result. */
  executeJavaScriptInIsolatedWorld(_worldId, scripts = []) {
    return Promise.resolve().then(() => {
      let result
      for (const script of scripts) result = (0, eval)(script.code)
      return result
    })
  },
  setIsolatedWorldInfo() {},
  /** Types `text` at the caret of the focused element. */
  insertText(text) {
    document.execCommand('insertText', false, String(text))
  },
  getResourceUsage() {
    const none = () => ({ count: 0, size: 0, liveSize: 0 })
    return { images: none(), scripts: none(), cssStyleSheets: none(), xslStyleSheets: none(), fonts: none(), other: none() }
  },
  clearCache() {},
  setSpellCheckProvider() {},
  // No spell checker is reachable from the page.
  isWordMisspelled: () => false,
  getWordSuggestions: () => [],
  // One frame per page: subframes are not modelled.
  findFrameByName: () => null,
  findFrameByRoutingId: (routingId) => (routingId === 0 ? webFrame : null),
  findFrameByToken: (token) => (token === webFrame.frameToken ? webFrame : null),
  getFrameForSelector: () => null,
  get top() {
    return webFrame
  },
  parent: null,
  opener: null,
  firstChild: null,
  nextSibling: null,
  frameToken: 'main',
  get routingId() {
    return 0
  },
}
