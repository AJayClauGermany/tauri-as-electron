// Checks for roadmap wave E, second part: remote pages in a BrowserWindow
// (E6), env(titlebar-area-*) (E7), windowStatePersistence (E8), cancelling a
// close from the page (E9) and render-process-gone (E18). Same shape as
// checks.js; runs unchanged on Electron and on Tauri.
import { BrowserWindow } from 'electron'
import http from 'node:http'
import path from 'node:path'

const dirname = import.meta.dirname
const isTauri = Boolean(process.versions['tauri-electron'])

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function once(emitter, event, ms = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for '${event}'`)), ms)
    emitter.once(event, (...args) => {
      clearTimeout(timer)
      resolve(args)
    })
  })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Pages the app does not serve (on `localhost`, which the kitchen sink does not trust). */
async function withServer(fn) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    const title = req.url === '/second' ? 'Second remote page' : 'Remote kitchen page'
    res.end(`<!doctype html><title>${title}</title><style>header { height: 30px; -webkit-app-region: drag; padding-left: env(titlebar-area-height, 3px) }</style><header id="bar">drag me</header><p>${req.url}</p>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(`http://localhost:${server.address().port}`)
  } finally {
    server.close()
  }
}

async function withWindow(options, fn) {
  const win = new BrowserWindow({ show: false, width: 480, height: 320, ...options })
  try {
    return await fn(win)
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

export const waveEWindowChecks = [
  {
    id: 'Remote page in a BrowserWindow: executeJavaScript, insertCSS, reload, history',
    run: () =>
      withServer((origin) =>
        withWindow({}, async (win) => {
          await win.loadURL(`${origin}/first`)
          const title = await win.webContents.executeJavaScript('document.title')
          assert(title === 'Remote kitchen page', `title: ${title}`)
          await win.webContents.insertCSS('p { margin-left: 17px }')
          const margin = await win.webContents.executeJavaScript(`getComputedStyle(document.querySelector('p')).marginLeft`)
          assert(margin === '17px', `insertCSS: ${margin}`)
          const reloaded = once(win.webContents, 'did-finish-load')
          win.webContents.reload()
          await reloaded
          await win.loadURL(`${origin}/second`)
          assert(win.webContents.navigationHistory.canGoBack(), 'no history to go back to')
          const back = once(win.webContents, 'did-finish-load')
          win.webContents.navigationHistory.goBack()
          await back
          const url = await win.webContents.executeJavaScript('location.pathname')
          assert(url === '/first', `after goBack: ${url}`)
          return `${title}, reload + goBack`
        }),
      ),
  },
  {
    id: 'Remote page in a frameless window: window controls and drag regions',
    run: () =>
      withServer((origin) =>
        withWindow({ titleBarStyle: 'hidden', titleBarOverlay: process.platform === 'darwin' ? undefined : { color: '#2f3241', symbolColor: '#ffffff', height: 36 } }, async (win) => {
          await win.loadURL(`${origin}/frameless`)
          if (!isTauri || process.platform === 'darwin') return 'native title bar overlay'
          // Give the initialization script a moment after the load.
          await delay(100)
          const result = await win.webContents.executeJavaScript(`(async () => {
            const controls = Boolean(document.querySelector('[data-tauri-electron="window-controls"]'))
            const width = getComputedStyle(document.documentElement).getPropertyValue('--titlebar-area-width')
            const padding = getComputedStyle(document.getElementById('bar')).paddingLeft
            let allowed
            try {
              const internals = window.__TAURI_INTERNALS__
              await internals.invoke('plugin:window|is_maximized', { label: internals.metadata.currentWindow.label })
              allowed = true
            } catch (error) {
              allowed = String(error)
            }
            return { controls, width, padding, allowed }
          })()`)
          assert(result.controls, 'no window controls drawn')
          assert(/px$/.test(result.width.trim()), `--titlebar-area-width: ${result.width}`)
          assert(result.padding === '36px', `env(titlebar-area-height): ${result.padding}`)
          assert(result.allowed === true, `window commands: ${result.allowed}`)
          return `controls, ${result.width.trim()} title-bar area`
        }),
      ),
  },
  {
    id: 'env(titlebar-area-*) in an app page',
    run: () =>
      withWindow({ titleBarStyle: 'hidden', titleBarOverlay: process.platform === 'darwin' ? undefined : { height: 40 } }, async (win) => {
        await win.loadFile(path.join(dirname, '..', 'child.html'))
        if (process.platform === 'darwin') return 'macOS: traffic lights'
        const padding = await win.webContents.executeJavaScript(`new Promise((resolve) => {
          const style = document.createElement('style')
          style.textContent = '#e7-probe { padding-left: env(titlebar-area-height, 1px) }'
          document.head.appendChild(style)
          const probe = document.createElement('div')
          probe.id = 'e7-probe'
          document.body.appendChild(probe)
          setTimeout(() => { resolve(getComputedStyle(probe).paddingLeft); probe.remove() }, 50)
        })`)
        assert(padding === '40px', `padding-left: ${padding}`)
        return padding
      }),
  },
  {
    id: 'windowStatePersistence restores the bounds of a named window',
    run: async () => {
      const name = `kitchen-state-${Date.now()}`
      BrowserWindow.clearPersistedState?.(name)
      const options = { name, windowStatePersistence: true, width: 400, height: 300 }
      let saved
      let closing
      await withWindow(options, async (win) => {
        await win.loadFile(path.join(dirname, '..', 'child.html'))
        win.setContentSize(520, 340)
        await delay(800)
        saved = win.getContentSize()
        closing = { bounds: win.getBounds(), normal: win.getNormalBounds(), content: win.getContentSize() }
        const closed = once(win, 'closed')
        win.close()
        await closed
      })
      return withWindow(options, async (win) => {
        const restored = once(win, 'persisted-state-restored', 5000).then(() => true, () => false)
        await win.loadFile(path.join(dirname, '..', 'child.html'))
        await delay(500)
        const [width, height] = win.getContentSize()
        const emitted = await restored
        BrowserWindow.clearPersistedState?.(name)
        const stored = isTauri ? globalThis.localStorage?.getItem(`tauri-electron:window-state:${name}`) : ''
        assert(Math.abs(width - saved[0]) <= 2 && Math.abs(height - saved[1]) <= 2, `size ${width}x${height}, saved ${saved.join('x')}, bounds ${JSON.stringify(win.getBounds())}, stored ${stored}, before close ${JSON.stringify(closing)}`)
        assert(emitted, "no 'persisted-state-restored'")
        return `${width}x${height}`
      })
    },
  },
  {
    id: 'beforeunload keeps a window open (will-prevent-unload)',
    run: () =>
      withWindow({}, async (win) => {
        await win.loadFile(path.join(dirname, '..', 'child.html'))
        await win.webContents.executeJavaScript(`window.onbeforeunload = (e) => { e.returnValue = false; return false }; true`)
        const prevented = once(win.webContents, 'will-prevent-unload', 5000)
        win.close()
        await prevented
        await delay(300)
        assert(!win.isDestroyed(), 'the window closed')
        // A listener that calls preventDefault() lets it close after all.
        win.webContents.once('will-prevent-unload', (event) => event.preventDefault())
        const closed = once(win, 'closed', 5000)
        win.close()
        await closed
        return 'stayed open, then closed'
      }),
  },
  {
    id: 'render-process-gone after forcefullyCrashRenderer, then reload',
    run: () =>
      withWindow({}, async (win) => {
        await win.loadFile(path.join(dirname, '..', 'child.html'))
        if (isTauri && process.platform !== 'linux') return `not on ${process.platform}`
        const gone = once(win.webContents, 'render-process-gone', 5000)
        win.webContents.forcefullyCrashRenderer()
        const [, details] = await gone
        assert(win.webContents.isCrashed(), 'isCrashed() is false')
        const loaded = once(win.webContents, 'did-finish-load')
        win.webContents.reload()
        await loaded
        const alive = await win.webContents.executeJavaScript('1 + 1')
        assert(alive === 2, `after reload: ${alive}`)
        return `${details.reason}, reloaded`
      }),
  },
]
