// Checks for roadmap wave E: what Electron's own tutorials and fiddles rely
// on (docs/ELECTRON-DOCS.md). Same shape as checks.js and, like it, runs
// unchanged on Electron and on Tauri.
import { app, BrowserWindow, Menu } from 'electron'
import path from 'node:path'

const dirname = import.meta.dirname

// At the top of the main script, before 'ready' (electron-store's constructor does this).
let earlyUserData
try {
  earlyUserData = app.getPath('userData')
} catch (error) {
  earlyUserData = error
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

/** Opens `page` in a hidden window, runs `fn`, always closes it. */
async function withWindow(page, options, fn) {
  const win = new BrowserWindow({ show: false, width: 420, height: 260, ...options })
  try {
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out loading the window')), 10000)
      win.webContents.once('did-finish-load', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    win.loadFile(path.join(dirname, '..', page))
    await loaded
    return await fn(win)
  } finally {
    win.destroy()
  }
}

export const waveEChecks = [
  {
    id: 'process.versions.electron / chrome (main process and a page)',
    run: () =>
      withWindow('child.html', { webPreferences: { preload: path.join(dirname, 'preload.mjs'), sandbox: false } }, async (win) => {
        const main = process.versions
        assert(/^\d+\.\d+\.\d+/.test(main.electron ?? ''), `main electron: ${main.electron}`)
        assert(main.chrome, 'main: no chrome version')
        const page = await win.webContents.executeJavaScript('({ electron: process.versions.electron, chrome: process.versions.chrome })').catch(() => null)
        // On Electron the page world has no `process` (context isolation); here it does.
        if (page) assert(page.electron === main.electron && page.chrome === main.chrome, `page: ${JSON.stringify(page)}`)
        return `electron ${main.electron}, chrome ${main.chrome}${main.tauri ? `, tauri ${main.tauri}` : ''}`
      }),
  },
  {
    id: 'app.getPath before ready (top of the main script)',
    run: () => {
      assert(!(earlyUserData instanceof Error), `threw: ${earlyUserData?.message}`)
      assert(earlyUserData === app.getPath('userData'), `${earlyUserData} vs ${app.getPath('userData')}`)
      return earlyUserData
    },
  },
  {
    id: 'Menu: an application menu exists',
    run: () => {
      const menu = Menu.getApplicationMenu()
      assert(menu && menu.items.length > 0, 'no application menu')
      return menu.items.map((item) => item.label).join(', ')
    },
  },
  {
    id: "Page with Electron's CSP keeps sendSync, executeJavaScript and window controls",
    run: () =>
      withWindow('csp.html', { titleBarStyle: 'hidden', titleBarOverlay: process.platform !== 'darwin', webPreferences: { preload: path.join(dirname, 'preload.mjs'), sandbox: false } }, async (win) => {
        const sync = await win.webContents.executeJavaScript(`(() => { try { return window.kitchen.sendSync('kitchen:sync') } catch (e) { return 'threw: ' + e.message } })()`)
        assert(sync === 'sync-ok', `sendSync: ${sync}`)
        // executeJavaScript is not subject to the page's CSP (which has no 'unsafe-eval').
        const statements = await win.webContents.executeJavaScript('var kitchenCsp = 2; kitchenCsp * 3')
        assert(statements === 6, `statements: ${statements}`)
        const awaited = await win.webContents.executeJavaScript('Promise.resolve({ ok: true })')
        assert(awaited?.ok === true, `promise: ${JSON.stringify(awaited)}`)
        if (process.platform === 'darwin') return sync
        const overlay = await win.webContents.executeJavaScript('Boolean(navigator.windowControlsOverlay && navigator.windowControlsOverlay.visible)')
        assert(overlay === true, 'navigator.windowControlsOverlay is not visible')
        return `${sync}, windowControlsOverlay visible`
      }),
  },
  {
    id: 'new Notification() in a page is granted',
    run: () =>
      withWindow('child.html', { webPreferences: { preload: path.join(dirname, 'preload.mjs'), sandbox: false } }, async (win) => {
        const permission = await win.webContents.executeJavaScript(`typeof Notification === 'function' ? Notification.permission : 'missing'`)
        assert(permission === 'granted', `Notification.permission is ${permission}`)
        return permission
      }),
  },
]
