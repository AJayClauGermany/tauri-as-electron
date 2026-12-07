// Roadmap wave E, second part: remote pages in a BrowserWindow (E6), the
// title-bar safe area (E7), windowStatePersistence (E8), cancelling a close
// from the page (E9), --inspect (E10), render-process-gone (E18).
// tauri-plugin-electron is a scripted fake.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ commands: [], created: [], posted: [], onCommand: null, windows: [], displays: [] }))

vi.mock('@tauri-apps/api/event', () => ({
  emitTo: vi.fn(async (label, event, payload) => state.posted.push({ label, event, payload })),
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {}),
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: class {
    constructor(label, options) {
      this.label = label
      this.options = options
      this.listeners = {}
      state.created.push({ label, options })
      state.windows.push(this)
    }
    once(event, handler) { (this.listeners[event] ??= []).push(handler) }
    listen() { return Promise.resolve(() => {}) }
    emit(event, payload) { for (const handler of this.listeners[event] ?? []) handler({ event, payload }) }
    onResized() { return Promise.resolve(() => {}) }
    onMoved() { return Promise.resolve(() => {}) }
    onScaleChanged() { return Promise.resolve(() => {}) }
    onFocusChanged() { return Promise.resolve(() => {}) }
    onCloseRequested(handler) { this.closeHandler = handler; return Promise.resolve(() => {}) }
    destroy() { return Promise.resolve() }
    close() { return Promise.resolve() }
    scaleFactor() { return Promise.resolve(1) }
    outerPosition() { return Promise.resolve({ x: 0, y: 0 }) }
    outerSize() { return Promise.resolve({ width: 420, height: 320 }) }
    innerSize() { return Promise.resolve({ width: 420, height: 320 }) }
    isMaximized() { return Promise.resolve(false) }
    isMinimized() { return Promise.resolve(false) }
    isFullscreen() { return Promise.resolve(false) }
    isVisible() { return Promise.resolve(false) }
  },
  getCurrentWebviewWindow: () => ({ listen: () => Promise.resolve(() => {}) }),
}))
vi.mock('../src/internal/native.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    hasNativePlugin: () => true,
    processInfo: () => ({ execPath: '/x', pid: 1, env: {}, features: [], trustedOrigins: [] }),
    async native(command, args) {
      state.commands.push({ command, args })
      return state.onCommand ? state.onCommand(command, args) : true
    },
  }
})
vi.mock('../src/main/screen.js', () => ({
  screen: {
    getAllDisplays: () => state.displays,
    getDisplayMatching: () => state.displays[0],
  },
}))

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

async function freshWindow(options = {}) {
  vi.resetModules()
  const { BrowserWindow, onRenderProcess, onNativeNewWindow } = await import('../src/main/browser-window.js')
  const win = new BrowserWindow({ show: false, ...options })
  return { BrowserWindow, onRenderProcess, onNativeNewWindow, win }
}

/** A window whose native side exists and shows `url` (a page without the bootstrap). */
async function remoteWindow(url = 'https://example.com/', options = {}) {
  const fresh = await freshWindow(options)
  fresh.win.loadURL(url)
  await flush()
  await flush()
  state.windows.at(-1).emit('tauri://created')
  await flush()
  fresh.win.webContents._onPageLoad('started', url)
  fresh.win.webContents._onPageLoad('finished', url)
  state.commands = []
  return fresh
}

class MemoryStorage {
  constructor() { this.map = new Map() }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null }
  setItem(key, value) { this.map.set(key, String(value)) }
  removeItem(key) { this.map.delete(key) }
}

beforeEach(() => {
  Object.assign(state, { commands: [], created: [], posted: [], onCommand: null, windows: [], displays: [] })
  vi.stubGlobal('location', new URL('http://localhost:1420/electron-main.html'))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('E6: remote pages in a BrowserWindow', () => {
  it('frameless windows get the remote-page chrome script; framed windows do not', async () => {
    const { win } = await freshWindow({ frame: false, titleBarStyle: 'hidden', titleBarOverlay: { color: '#123456', height: 40 } })
    win.loadURL('https://example.com/')
    await flush()
    await flush()
    const create = state.commands.find((c) => c.command === 'create_window')
    const script = create.args.extras.remoteChrome
    expect(script).toContain('__TAURI_ELECTRON_REMOTE_CHROME__')
    expect(script).toContain('"color":"#123456"')
    expect(() => new Function(script)).not.toThrow()

    const framed = await freshWindow()
    framed.win.loadURL('https://example.com/')
    await flush()
    await flush()
    expect(state.commands.filter((c) => c.command === 'create_window').at(-1).args.extras.remoteChrome).toBeNull()
  })

  it('executeJavaScript and insertCSS run natively; reload, stop and history go through Rust', async () => {
    const { win } = await remoteWindow()
    state.onCommand = (command, args) => (command === 'view_eval' ? (args.script.includes('__tauriElectronEval') ? JSON.stringify({ ok: true, value: 42 }) : JSON.stringify({ ok: true, value: 42 })) : true)
    await expect(win.webContents.executeJavaScript('6 * 7')).resolves.toBe(42)
    expect(state.commands.map((c) => c.command)).toContain('view_eval')
    await expect(win.webContents.insertCSS('body { color: red }')).resolves.toMatch(/^tauri-electron-css-/)

    state.commands = []
    win.webContents.reload()
    expect(state.commands).toEqual([{ command: 'view_navigate', args: { label: win.webContents._label, reload: true } }])

    state.commands = []
    win.webContents.stop()
    await flush()
    await flush()
    expect(state.commands[0]).toMatchObject({ command: 'view_eval' })
    expect(state.commands[0].args.script).toContain('window.stop()')
  })

  it('navigates in place instead of replacing the window', async () => {
    const { win } = await remoteWindow()
    win.loadURL('https://example.org/next')
    await flush()
    await flush()
    expect(state.commands.map((c) => c.command)).toEqual(['view_navigate'])
    expect(state.commands[0].args.url).toBe('https://example.org/next')
  })

  it('waits for a loading remote page before evaluating', async () => {
    const { win } = await remoteWindow()
    state.onCommand = () => JSON.stringify({ ok: true, value: 'done' })
    win.webContents._onPageLoad('started', 'https://example.com/slow')
    const result = win.webContents.executeJavaScript('1')
    await flush()
    expect(state.commands.filter((c) => c.command === 'view_eval')).toEqual([])
    win.webContents._onPageLoad('finished', 'https://example.com/slow')
    await expect(result).resolves.toBe('done')
  })
})

describe('E7: env(titlebar-area-*)', () => {
  it('rewrites the environment variables to the --titlebar-area-* properties', async () => {
    const { rewriteTitlebarEnv, usesTitlebarEnv } = await import('../src/renderer/titlebar-env.js')
    const css = '.bar { left: env(titlebar-area-x, 0); width: env( titlebar-area-width , 100%); height: env(titlebar-area-height, 33px); top: env(safe-area-inset-top) }'
    expect(usesTitlebarEnv(css)).toBe(true)
    expect(usesTitlebarEnv('a { top: env(safe-area-inset-top) }')).toBe(false)
    expect(rewriteTitlebarEnv(css)).toBe('.bar { left: var(--titlebar-area-x, 0); width: var(--titlebar-area-width , 100%); height: var(--titlebar-area-height, 33px); top: env(safe-area-inset-top) }')
  })

  it('rewrites CSSOM declarations, nested rules included', async () => {
    const { rewriteTitlebarRules } = await import('../src/renderer/titlebar-env.js')
    const declarations = (entries) => {
      const style = Object.assign([...Object.keys(entries)], {
        getPropertyValue: (name) => entries[name],
        getPropertyPriority: () => 'important',
        setProperty: (name, value, priority) => (entries[name] = `${value}${priority ? ' !' + priority : ''}`),
      })
      return { style, entries }
    }
    const inner = declarations({ left: 'env(titlebar-area-x, 0px)', color: 'red' })
    const outer = declarations({ height: 'calc(env(titlebar-area-height, 30px) + 2px)' })
    rewriteTitlebarRules([outer, { cssRules: [inner] }])
    expect(outer.entries.height).toBe('calc(var(--titlebar-area-height, 30px) + 2px) !important')
    expect(inner.entries).toEqual({ left: 'var(--titlebar-area-x, 0px) !important', color: 'red' })
  })
})

describe('E8: windowStatePersistence', () => {
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 32, width: 1920, height: 1048 } }

  it('fits saved bounds to the displays there are now', async () => {
    const { fitBounds } = await import('../src/main/window-state.js')
    expect(fitBounds({ x: 100, y: 100, width: 800, height: 600 }, [display])).toEqual({ x: 100, y: 100, width: 800, height: 600 })
    // On a display that is gone: moved onto the nearest one.
    expect(fitBounds({ x: 2500, y: 200, width: 800, height: 600 }, [display])).toEqual({ x: 1120, y: 200, width: 800, height: 600 })
    // Larger than the work area: shrunk.
    expect(fitBounds({ x: -5000, y: -5000, width: 4000, height: 3000 }, [display])).toEqual({ x: 0, y: 32, width: 1920, height: 1048 })
    expect(fitBounds({ x: 0, y: 0, width: 800, height: 600 }, [])).toBeNull()
  })

  it('restores bounds and display mode, saves changes and can be cleared', async () => {
    const storage = new MemoryStorage()
    vi.stubGlobal('localStorage', storage)
    state.displays = [display]
    storage.setItem('tauri-electron:window-state:main', JSON.stringify({ bounds: { x: 10, y: 50, width: 640, height: 480 }, maximized: true }))
    const { win, BrowserWindow } = await freshWindow({ name: 'main', windowStatePersistence: true, width: 300, height: 200 })
    expect(win.getBounds()).toEqual({ x: 10, y: 50, width: 640, height: 480 })
    expect(win.isMaximized()).toBe(true)
    const restored = vi.fn()
    win.on('persisted-state-restored', restored)
    // The native window can take seconds to be created on a busy machine: the event does not wait for it.
    let created
    state.onCommand = (command) => (command === 'create_window' ? new Promise((resolve) => (created = resolve)) : true)
    win.loadURL('index.html')
    await flush()
    await flush()
    expect(restored).toHaveBeenCalledOnce()
    state.onCommand = null
    created(true)
    const options = state.commands.find((c) => c.command === 'create_window').args.options
    expect(options).toMatchObject({ x: 10, y: 50, width: 640, height: 480, center: false, maximized: true })
    state.windows.at(-1).emit('tauri://created')
    await flush()
    await flush()
    expect(restored).toHaveBeenCalledOnce()

    // A second window with the same name is refused while the first exists.
    expect(() => new BrowserWindow({ name: 'main' })).toThrow(/already in use/)

    win._state.maximized = false
    Object.assign(win._state, { x: 20, y: 60, width: 700, height: 500, contentWidth: 700, contentHeight: 500 })
    win.emit('close', {})
    expect(JSON.parse(storage.getItem('tauri-electron:window-state:main'))).toMatchObject({ bounds: { x: 20, y: 60, width: 700, height: 500 }, maximized: false, fullscreen: false })

    BrowserWindow.clearPersistedState('main')
    expect(storage.getItem('tauri-electron:window-state:main')).toBeNull()
  })

  it('does nothing without a name, or with displayMode / bounds turned off', async () => {
    const { persistenceOptions } = await import('../src/main/window-state.js')
    expect(persistenceOptions({ windowStatePersistence: true })).toBeNull()
    expect(persistenceOptions({ name: 'a', windowStatePersistence: false })).toBeNull()
    expect(persistenceOptions({ name: 'a', windowStatePersistence: true })).toEqual({ bounds: true, displayMode: true })
    expect(persistenceOptions({ name: 'a', windowStatePersistence: { displayMode: false } })).toEqual({ bounds: true, displayMode: false })
  })
})

describe('E9: cancelling a close from the page', () => {
  async function liveWindow() {
    const fresh = await freshWindow()
    fresh.win.loadURL('index.html')
    await flush()
    await flush()
    state.windows.at(-1).emit('tauri://created')
    await flush()
    fresh.win.webContents._onLifecycle('did-finish-load', { url: 'http://localhost:1420/index.html' })
    return { ...fresh, native: state.windows.at(-1) }
  }
  const closeRequest = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true } }
    return event
  }
  const answer = (win, cancelled) => {
    const command = state.posted.findLast((p) => p.payload.name === 'before-unload').payload
    win.webContents._onLifecycle('before-unload-result', { id: command.id, cancelled })
  }

  it('keeps the window open when beforeunload cancels, and emits will-prevent-unload', async () => {
    const { win, native } = await liveWindow()
    const prevented = vi.fn()
    win.webContents.on('will-prevent-unload', prevented)
    const event = closeRequest()
    const handled = native.closeHandler(event)
    await flush()
    answer(win, true)
    await handled
    expect(prevented).toHaveBeenCalledOnce()
    expect(event.prevented).toBe(true)
  })

  it('closes when the page does not cancel, or a will-prevent-unload listener says so', async () => {
    const { win, native } = await liveWindow()
    let event = closeRequest()
    let handled = native.closeHandler(event)
    await flush()
    answer(win, false)
    await handled
    expect(event.prevented).toBe(false)

    win.webContents.on('will-prevent-unload', (e) => e.preventDefault())
    event = closeRequest()
    handled = native.closeHandler(event)
    await flush()
    answer(win, true)
    await handled
    expect(event.prevented).toBe(false)
  })

  it('does not ask the page when a close listener already prevented it', async () => {
    const { win, native } = await liveWindow()
    win.on('close', (e) => e.preventDefault())
    state.posted = []
    const event = closeRequest()
    await native.closeHandler(event)
    expect(event.prevented).toBe(true)
    expect(state.posted.filter((p) => p.payload.name === 'before-unload')).toEqual([])
  })

  it('runBeforeUnload reads returnValue and preventDefault', async () => {
    const { runBeforeUnload } = await import('../src/renderer/before-unload.js')
    const handlers = []
    vi.stubGlobal('document', { createEvent: () => { throw new Error('no') } })
    vi.stubGlobal('window', { dispatchEvent: (event) => handlers.forEach((h) => h(event)) })
    expect(runBeforeUnload()).toBe(false)
    handlers.push((e) => (e.returnValue = false))
    expect(runBeforeUnload()).toBe(true)
  })
})

describe('E10: --inspect-brk', () => {
  it('pauses until the debugger stops the statement, or gives up', async () => {
    const { breakWhenAttached } = await import('../src/main/inspect.js')
    let calls = 0
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const waits = []
    const stopped = breakWhenAttached(() => {
      calls++
      if (calls === 3) now += 5000 // the developer resumed after 5 s
    }, (ms) => {
      waits.push(ms)
      now += ms
    })
    expect(stopped).toBe(true)
    expect(waits).toEqual([250, 250])
    expect(breakWhenAttached(() => {}, (ms) => (now += ms), 1000)).toBe(false)
    vi.restoreAllMocks()
  })
})

describe('E18: render-process-gone', () => {
  it('reports the crash, fails pending scripts, and reload() starts a new page', async () => {
    const { win, onRenderProcess } = await freshWindow()
    win.loadURL('index.html')
    await flush()
    await flush()
    state.windows.at(-1).emit('tauri://created')
    await flush()
    win.webContents._onLifecycle('did-finish-load', { url: 'http://localhost:1420/index.html' })
    const pending = win.webContents.executeJavaScript('1')
    const gone = vi.fn()
    win.webContents.on('render-process-gone', gone)
    onRenderProcess({ label: win.webContents._label, event: 'gone', reason: 'oom', exitCode: -1 })
    expect(gone).toHaveBeenCalledWith(expect.anything(), { reason: 'oom', exitCode: -1 })
    expect(win.webContents.isCrashed()).toBe(true)
    await expect(pending).rejects.toThrow(/unloaded/)
    state.commands = []
    win.webContents.reload()
    expect(state.commands).toEqual([{ command: 'view_navigate', args: { label: win.webContents._label, reload: true } }])
    win.webContents._onPageLoad('started', 'http://localhost:1420/index.html')
    expect(win.webContents.isCrashed()).toBe(false)

    const unresponsive = vi.fn()
    win.on('unresponsive', unresponsive)
    onRenderProcess({ label: win.webContents._label, event: 'unresponsive' })
    expect(unresponsive).toHaveBeenCalledOnce()
  })

  it('forcefullyCrashRenderer asks tauri-plugin-electron', async () => {
    const { win } = await remoteWindow()
    win.webContents.forcefullyCrashRenderer()
    await flush()
    expect(state.commands).toContainEqual({ command: 'crash_renderer', args: { label: win.webContents._label } })
  })
})

describe('E21: window.open() WindowProxy and window.opener', () => {
  it('routes postMessage both ways, reports closing and denial', async () => {
    const { win, BrowserWindow } = await freshWindow()
    win.loadURL('index.html')
    await flush()
    await flush()
    state.windows.at(-1).emit('tauri://created')
    await flush()
    win.webContents._onLifecycle('did-finish-load', { url: 'http://localhost:1420/index.html' })
    win.webContents._onLifecycle('window-open', { url: 'http://localhost:1420/child.html', frameName: '', features: '', disposition: 'foreground-tab', proxyId: 1 })
    const child = BrowserWindow.getAllWindows().find((w) => w !== win)
    expect(child._rendererConfig().opener).toBe(true)
    await flush()
    await flush()
    state.windows.at(-1).emit('tauri://created')
    await flush()
    child.webContents._onLifecycle('did-finish-load', { url: 'http://localhost:1420/child.html' })
    state.posted = []

    win.webContents._onLifecycle('opened-window', { action: 'post', id: 1, message: [{ hi: 1 }], targetOrigin: '*' })
    expect(state.posted.at(-1)).toMatchObject({ label: child.webContents._label, payload: { name: 'window-message', fromOpener: true, origin: 'http://localhost:1420', message: [{ hi: 1 }] } })
    child.webContents._onLifecycle('opened-window', { action: 'opener-post', message: ['back'], targetOrigin: '/' })
    expect(state.posted.at(-1)).toMatchObject({ label: win.webContents._label, payload: { name: 'window-message', fromId: 1, targetOrigin: '/' } })

    // Denied by setWindowOpenHandler: the proxy is closed at once.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents._onLifecycle('window-open', { url: 'https://example.com/', proxyId: 2 })
    expect(state.posted.at(-1).payload).toMatchObject({ name: 'opened-window-state', id: 2, closed: true })
  })

  it('checks targetOrigin and gives the message event its source', async () => {
    const { originMatches, originOf, createOpenedWindowProxy } = await import('../src/renderer/window-proxy.js')
    expect(originOf('tauri://localhost/index.html')).toBe('tauri://localhost')
    expect(originMatches('*', 'https://a.example')).toBe(true)
    expect(originMatches('https://a.example/path', 'https://a.example')).toBe(true)
    expect(originMatches('https://b.example', 'https://a.example')).toBe(false)
    expect(originMatches('/', 'https://a.example', 'https://a.example')).toBe(true)
    expect(originMatches('/', 'https://a.example', 'https://b.example')).toBe(false)
    const sent = []
    const { proxy, state: opened } = createOpenedWindowProxy(3, 'https://a.example/', (action, data) => sent.push([action, data]))
    proxy.postMessage({ n: 1 }, 'https://a.example')
    proxy.location = 'https://a.example/next'
    proxy.close()
    expect(sent.map(([action]) => action)).toEqual(['post', 'navigate', 'close'])
    opened.closed = true
    expect(proxy.closed).toBe(true)
  })

  it('remote pages: window.open goes through setWindowOpenHandler', async () => {
    const { win, onNativeNewWindow } = await remoteWindow()
    const asked = []
    win.webContents.setWindowOpenHandler((details) => {
      asked.push(details)
      return { action: 'deny' }
    })
    onNativeNewWindow({ label: win.webContents._label, url: 'https://example.com/popup', width: 300, height: 200, x: null, y: null })
    expect(asked[0]).toMatchObject({ url: 'https://example.com/popup', features: 'width=300,height=200' })
  })
})
