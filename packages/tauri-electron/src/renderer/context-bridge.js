/**
 * contextBridge. tauri-electron runs the preload script in the page itself
 * (there is no isolated world), so exposing an API simply assigns it to
 * `window`. Keep the Electron habit of exposing narrow, purpose-built APIs.
 */
export const contextBridge = {
  exposeInMainWorld(key, api) {
    Object.defineProperty(window, key, { value: Object.freeze(api), configurable: false, enumerable: true })
  },
  exposeInIsolatedWorld(_worldId, key, api) {
    contextBridge.exposeInMainWorld(key, api)
  },
  /**
   * Run `func(...args)` in the page's world: the only world there is here,
   * so it is simply called (values are not cloned across a boundary).
   */
  executeInMainWorld({ func, args = [] } = {}) {
    if (typeof func !== 'function') throw new TypeError('executeInMainWorld: func must be a function')
    return func(...args)
  },
}
