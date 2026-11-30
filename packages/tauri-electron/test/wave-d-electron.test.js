import { afterEach, describe, expect, it, vi } from 'vitest'
import nodeZlib from 'node:zlib'

// Roadmap wave D: the long tail of the Electron API (window effects and
// accessors, cancellable 'before-input-event', page-sourced webContents
// events, small members across modules) and zlib's Brotli functions, with
// tauri-plugin-electron replaced by a scripted fake.
const state = vi.hoisted(() => ({ commands: [], onCommand: null, sync: [], onSync: null, bridge: [], menuItems: [] }))

vi.mock('@tauri-apps/plugin-global-shortcut', () => ({
  register: vi.fn(async (key, handler) => (state.shortcut = handler)),
  unregister: vi.fn(async () => {}),
  unregisterAll: vi.fn(async () => {}),
}))
vi.mock('@tauri-apps/api/menu', () => {
  const kind = (name) => ({ new: async (options) => (state.menuItems.push({ kind: name, options }), { kind: name, options }) })
  return { Menu: kind('Menu'), MenuItem: kind('MenuItem'), Submenu: kind('Submenu'), PredefinedMenuItem: kind('PredefinedMenuItem'), CheckMenuItem: kind('CheckMenuItem'), IconMenuItem: kind('IconMenuItem') }
})
vi.mock('../src/internal/runtime.js', async (importOriginal) => ({ ...(await importOriginal()), inTauri: true, isMainProcess: true }))
vi.mock('../src/internal/native.js', async (importOriginal) => ({
  ...(await importOriginal()),
  hasNativePlugin: () => true,
  hasFeature: () => true,
  async native(command, args) {
    state.commands.push({ command, args })
    return state.onCommand?.(command, args)
  },
  syncRequest(path, body) {
    state.sync.push({ path, body })
    return state.onSync?.(path, body) ?? { status: 404, text: '' }
  },
}))
vi.mock('../src/internal/node-bridge.js', async (importOriginal) => ({
  ...(await importOriginal()),
  // What node_zlib.rs does, with Node's own Brotli.
  nodeCallSync({ module, op, args, body, toError }) {
    state.bridge.push({ module, op, args })
    if (module !== 'zlib') throw new Error(`unexpected ${module}/${op}`)
    try {
      if (op === 'brotliCompress') {
        const params = {}
        if (args.quality !== undefined) params[nodeZlib.constants.BROTLI_PARAM_QUALITY] = args.quality
        if (args.lgwin !== undefined) params[nodeZlib.constants.BROTLI_PARAM_LGWIN] = args.lgwin
        if (args.mode !== undefined) params[nodeZlib.constants.BROTLI_PARAM_MODE] = args.mode
        return new Uint8Array(nodeZlib.brotliCompressSync(body, { params }))
      }
      return new Uint8Array(nodeZlib.brotliDecompressSync(body))
    } catch (error) {
      throw toError({ code: 'ERR_BROTLI_FAILED', syscall: 'brotli', message: error.message })
    }
  },
}))

const { BrowserWindow, windowEffects } = await import('../src/main/browser-window.js')
const { ipcMain } = await import('../src/main/ipc-main.js')
const { BEFORE_INPUT_CHANNEL } = await import('../src/internal/channels.js')
const { encode, decode } = await import('../src/internal/serialize.js')
const { app } = await import('../src/main/app.js')
const { onLoadFailed } = await import('../src/main/tls-auth.js')
const { net } = await import('../src/main/net.js')
const { session } = await import('../src/main/session.js')
const { globalShortcut } = await import('../src/main/global-shortcut.js')
const { Notification } = await import('../src/main/notification.js')
const { screen } = await import('../src/main/screen.js')
const { nativeImage } = await import('../src/main/native-image.js')
const { nativeTheme } = await import('../src/main/native-theme.js')
const { contextBridge } = await import('../src/renderer/context-bridge.js')
const { webFrame } = await import('../src/renderer/web-frame.js')
const zlib = (await import('../src/node/zlib.js')).default
const { Buffer } = await import('../src/node/buffer.js')
const { pipeline } = await import('../src/node/stream-promises.js')
const { Readable, Writable } = await import('../src/node/stream.js')

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

afterEach(() => {
  state.commands = []
  state.onCommand = null
  state.sync = []
  state.onSync = null
  state.bridge = []
})

describe('BrowserWindow: effects, accessors and events', () => {
  it('maps vibrancy and backgroundMaterial to window effects', () => {
    expect(windowEffects('sidebar')).toEqual({ effects: ['sidebar'] })
    expect(windowEffects('under-window', null, 'active')).toEqual({ effects: ['underWindowBackground'], state: 'active' })
    expect(windowEffects('fullscreen-ui', null, 'followWindow')).toEqual({ effects: ['fullScreenUI'], state: 'followsWindowActiveState' })
    expect(windowEffects(null, 'mica')).toEqual({ effects: ['mica'] })
    expect(windowEffects(null, 'acrylic')).toEqual({ effects: ['acrylic'] })
    expect(windowEffects(null, 'none')).toBe(null)
    expect(windowEffects(null, 'auto')).toBe(null)
    expect(windowEffects(undefined, undefined)).toBe(null)
    expect(windowEffects('no-such-material')).toBe(null)
  })

  it('has the property forms of its flags', () => {
    const win = new BrowserWindow({ show: false, tabbingIdentifier: 'group' })
    win.closable = false
    win.minimizable = false
    win.maximizable = false
    win.movable = false
    win.focusable = false
    win.kiosk = false
    win.fullScreenable = false
    win.shadow = false
    win.visibleOnAllWorkspaces = true
    win.representedFilename = '/tmp/doc.txt'
    win.accessibleTitle = 'Accessible'
    expect([win.isClosable(), win.isMinimizable(), win.isMaximizable(), win.isMovable(), win.isFocusable()]).toEqual([false, false, false, false, false])
    expect([win.closable, win.minimizable, win.maximizable, win.movable, win.focusable, win.kiosk, win.shadow]).toEqual([false, false, false, false, false, false, false])
    expect(win.visibleOnAllWorkspaces).toBe(true)
    expect(win.representedFilename).toBe('/tmp/doc.txt')
    expect(win.accessibleTitle).toBe('Accessible')
    expect(win.tabbingIdentifier).toBe('group')
    expect([win.isSnapped(), win.isTabletMode(), win.isWindowMessageHooked(1), win.isHiddenInMissionControl()]).toEqual([false, false, false, false])
    expect(typeof win.menuBarVisible).toBe('boolean')
    win.hookWindowMessage(1, () => {})
    win.unhookAllWindowMessages()
    win.destroy()
  })

  it("emits 'always-on-top-changed' when it changes", () => {
    const win = new BrowserWindow({ show: false })
    const seen = []
    win.on('always-on-top-changed', (event, flag) => seen.push(flag))
    win.setAlwaysOnTop(true)
    win.setAlwaysOnTop(true)
    win.setAlwaysOnTop(false)
    expect(seen).toEqual([true, false])
    win.destroy()
  })

  it('reports opacity as Electron does per platform', () => {
    const win = new BrowserWindow({ show: false })
    win.setOpacity(0.5)
    // Linux has no window opacity in Electron either; elsewhere the value is kept (and clamped).
    if (process.platform === 'linux') {
      expect(win.getOpacity()).toBe(1)
    } else {
      expect(win.getOpacity()).toBe(0.5)
      win.opacity = 7
      expect(win.opacity).toBe(1)
    }
    win.destroy()
  })
})

describe('webContents: input and page-sourced events', () => {
  const key = { type: 'keyDown', key: 's', code: 'KeyS', control: true, modifiers: ['control'] }

  it("answers the bootstrap's synchronous question with preventDefault()", async () => {
    const win = new BrowserWindow({ show: false })
    const contents = win.webContents
    expect(contents._onBeforeInput(key)).toBe(false)
    const seen = []
    contents.on('before-input-event', (event, input) => {
      seen.push(input.key)
      if (input.control && input.key === 's') event.preventDefault()
    })
    expect(contents._subscriptions.has('before-input-event')).toBe(true)
    expect(contents._onBeforeInput(key)).toBe(true)
    expect(contents._onBeforeInput({ ...key, key: 'a' })).toBe(false)
    // The asynchronous report (no synchronous bridge) still emits it.
    contents._onLifecycle('before-input-event', { ...key, key: 'b' })
    expect(seen).toEqual(['s', 'a', 'b'])
    win.destroy()
  })

  it('emits the events the page reports', () => {
    const win = new BrowserWindow({ show: false })
    const contents = win.webContents
    const seen = []
    contents.on('page-favicon-updated', (event, favicons) => seen.push(['favicon', favicons]))
    contents.on('update-target-url', (event, url) => seen.push(['target', url]))
    contents.on('media-started-playing', () => seen.push(['playing']))
    contents.on('media-paused', () => seen.push(['paused']))
    contents.on('audio-state-changed', (event) => seen.push(['audible', event.audible]))
    contents.on('enter-html-full-screen', () => seen.push(['contents enter']))
    win.on('enter-html-full-screen', () => seen.push(['window enter']))
    win.on('leave-html-full-screen', () => seen.push(['window leave']))
    contents.on('did-frame-finish-load', (event, isMainFrame) => seen.push(['frame-load', isMainFrame]))
    for (const name of ['page-favicon-updated', 'update-target-url', 'media-started-playing', 'media-paused', 'audio-state-changed']) {
      expect(contents._subscriptions.has(name)).toBe(true)
    }
    contents._onLifecycle('page-favicon-updated', { favicons: ['tauri://localhost/icon.png'] })
    contents._onLifecycle('update-target-url', { url: 'https://example.com/' })
    contents._onLifecycle('media-started-playing', {})
    expect(contents.isCurrentlyAudible()).toBe(false)
    contents._onLifecycle('audio-state-changed', { audible: true })
    expect(contents.isCurrentlyAudible()).toBe(true)
    contents._onLifecycle('media-paused', {})
    contents._onLifecycle('html-full-screen', { entered: true })
    contents._onLifecycle('html-full-screen', { entered: false })
    contents._onLifecycle('did-finish-load', { url: 'tauri://localhost/index.html', title: 'x' })
    expect(seen).toEqual([
      ['favicon', ['tauri://localhost/icon.png']],
      ['target', 'https://example.com/'],
      ['playing'],
      ['audible', true],
      ['paused'],
      ['contents enter'],
      ['window enter'],
      ['window leave'],
      ['frame-load', true],
    ])
    win.destroy()
  })

  it('has the small members apps probe', () => {
    const win = new BrowserWindow({ show: false })
    const contents = win.webContents
    expect(contents.focusedFrame).toBe(contents.mainFrame)
    expect(contents.opener).toBe(null)
    expect(contents.devToolsWebContents).toBe(null)
    expect(contents.getZoomMode()).toBe('default')
    contents.zoomMode = 'manual'
    expect(contents.zoomMode).toBe('manual')
    expect(contents.isBeingCaptured()).toBe(false)
    expect(contents.getAllSharedWorkers()).toEqual([])
    contents.caretBrowsingEnabled = true
    expect(contents.isCaretBrowsingEnabled()).toBe(true)
    expect(() => contents.sendInputEvent({})).toThrow(TypeError)
    const sent = vi.spyOn(contents, 'send').mockImplementation(() => {})
    contents.sendToFrame(contents.mainFrame.routingId, 'ping', 1)
    contents.sendToFrame([contents.getProcessId(), contents.mainFrame.routingId], 'ping', 2)
    contents.sendToFrame(987654, 'ping', 3)
    expect(sent.mock.calls).toEqual([['ping', 1], ['ping', 2]])
    const run = vi.spyOn(contents, 'executeJavaScript').mockResolvedValue(undefined)
    contents.sendInputEvent({ type: 'char', keyCode: 'a' })
    expect(run.mock.calls[0][0]).toContain('"type":"char"')
    expect(run.mock.calls[0][0]).toMatch(/^\(function dispatchInputEvent/)
    win.destroy()
  })
})

describe('webContents: failed loads', () => {
  it("emits 'did-fail-load', rejects loadURL() and skips the webview's error page", async () => {
    const win = new BrowserWindow({ show: false })
    const contents = win.webContents
    const events = []
    for (const name of ['did-fail-load', 'did-finish-load', 'did-navigate', 'did-stop-loading', 'did-start-loading']) {
      contents.on(name, (event, ...args) => events.push([name, ...args.slice(0, 3)]))
    }
    const loading = win.loadURL('http://no-such-host.invalid/page')
    const failure = loading.catch((error) => error)
    contents._onPageLoad('started', 'http://no-such-host.invalid/page')
    onLoadFailed({ label: win._label, url: 'http://no-such-host.invalid/page', kind: 'name-not-resolved' })
    const error = await failure
    expect(error).toMatchObject({ code: 'ERR_NAME_NOT_RESOLVED', errno: -105, url: 'http://no-such-host.invalid/page' })
    // The error page the webview shows next.
    contents._onPageLoad('started', 'http://no-such-host.invalid/page')
    contents._onPageLoad('finished', 'http://no-such-host.invalid/page')
    expect(events.map(([name]) => name)).toEqual(['did-start-loading', 'did-fail-load', 'did-start-loading', 'did-stop-loading'])
    expect(events[1]).toEqual(['did-fail-load', -105, 'ERR_NAME_NOT_RESOLVED', 'http://no-such-host.invalid/page'])
    // Another load afterwards is reported as usual.
    events.length = 0
    contents._onPageLoad('started', 'https://example.com/')
    contents._onPageLoad('finished', 'https://example.com/')
    expect(events.map(([name]) => name)).toContain('did-navigate')
    // Unknown kinds are a plain failure; unknown windows are ignored.
    onLoadFailed({ label: win._label, url: 'x://y', kind: 'something-new' })
    expect(events.at(-1)).toEqual(['did-fail-load', -2, 'ERR_FAILED', 'x://y'])
    onLoadFailed({ label: 'no-such-window', url: 'x://y', kind: 'failed' })
    win.destroy()
  })
})

describe('ipcMain: the internal before-input channel is not an app channel', () => {
  it('does not reach ipcMain listeners', () => {
    const listener = vi.fn()
    ipcMain.on(BEFORE_INPUT_CHANNEL, listener)
    expect(decode(encode(true))).toBe(true)
    ipcMain.removeListener(BEFORE_INPUT_CHANNEL, listener)
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('app, net and session additions', () => {
  it('asks the system for file icons', async () => {
    if (process.platform === 'darwin') return
    state.onCommand = (command, args) => (command === 'file_icon' ? (args.path.endsWith('.none') ? null : PNG) : undefined)
    const icon = await app.getFileIcon('/tmp/report.pdf', { size: 'large' })
    expect(state.commands[0]).toEqual({ command: 'file_icon', args: { path: '/tmp/report.pdf', size: 48 } })
    expect(icon.isEmpty()).toBe(false)
    expect(icon.getSize()).toEqual({ width: 1, height: 1 })
    expect((await app.getFileIcon('/tmp/x.none')).isEmpty()).toBe(true)
    expect(state.commands[1].args.size).toBe(32)
  })

  it('names the application that opens a URL scheme', async () => {
    if (process.platform === 'darwin') return
    state.onSync = (path) => (path === 'protocol-application/https' ? { status: 200, text: JSON.stringify({ name: 'Firefox', path: '/usr/bin/firefox', icon: PNG }) } : { status: 200, text: 'null' })
    expect(app.getApplicationNameForProtocol('https://example.com')).toBe('Firefox')
    expect(app.getApplicationNameForProtocol('no-such-scheme://')).toBe('')
    expect(app.getApplicationNameForProtocol('not a url')).toBe('')
    const info = await app.getApplicationInfoForProtocol('HTTPS://x')
    expect(info.name).toBe('Firefox')
    expect(info.path).toBe('/usr/bin/firefox')
    expect(info.icon.isEmpty()).toBe(false)
    await expect(app.getApplicationInfoForProtocol('no-such-scheme://')).rejects.toThrow(/No application/)
  })

  it('keeps recent documents and small flags', () => {
    app.addRecentDocument('/a')
    app.addRecentDocument('/b')
    app.addRecentDocument('/a')
    expect(app.getRecentDocuments()).toEqual(['/a', '/b'])
    app.clearRecentDocuments()
    expect(app.getRecentDocuments()).toEqual([])
    expect(app.isHardwareAccelerationEnabled()).toBe(true)
    app.disableHardwareAcceleration()
    expect(app.isHardwareAccelerationEnabled()).toBe(false)
    expect(app.isActive()).toBe(false)
    expect(app.getAccessibilitySupportFeatures()).toEqual([])
    app.setDesktopName('x.desktop')
    app.setToastActivatorCLSID('{id}')
    expect(app.toastActivatorCLSID).toBe('{id}')
    expect(typeof app.dock.setBadge).toBe('function')
  })

  it('resolves hosts with the system resolver', async () => {
    state.onCommand = (command, { host }) => (host === 'both.test' ? ['192.0.2.1', '2001:db8::1'] : Promise.reject('failed to lookup address information'))
    expect(await net.resolveHost('both.test')).toEqual({ endpoints: [{ address: '192.0.2.1', family: 'ipv4' }, { address: '2001:db8::1', family: 'ipv6' }] })
    expect(await session.defaultSession.resolveHost('both.test', { queryType: 'AAAA' })).toEqual({ endpoints: [{ address: '2001:db8::1', family: 'ipv6' }] })
    await expect(net.resolveHost('missing.test')).rejects.toThrow('net::ERR_NAME_NOT_RESOLVED')
    expect(state.commands[0]).toEqual({ command: 'resolve_host', args: { host: 'both.test' } })
  })

  it('has the session and module stubs', async () => {
    expect(await session.defaultSession.getSharedDictionaryInfo()).toEqual([])
    await session.defaultSession.clearSharedDictionaryCache()
    session.defaultSession.allowNTLMCredentialsForDomains('*example.com')
    expect(await Notification.getHistory()).toEqual([])
    Notification.removeAll()
    expect(screen.screenToDipRect(null, { x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    expect(screen.dipToScreenRect(null, { x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    expect(nativeImage.createMenuSymbol('star').isEmpty()).toBe(true)
    expect(nativeTheme.shouldDifferentiateWithoutColor).toBe(false)
  })

  it('suspends global shortcuts', async () => {
    const pressed = vi.fn()
    expect(globalShortcut.register('CommandOrControl+Shift+K', pressed)).toBe(true)
    await Promise.resolve()
    expect(globalShortcut.isSuspended()).toBe(false)
    state.shortcut({ state: 'Pressed' })
    globalShortcut.setSuspended(true)
    expect(globalShortcut.isSuspended()).toBe(true)
    state.shortcut({ state: 'Pressed' })
    globalShortcut.setSuspended(false)
    state.shortcut({ state: 'Pressed' })
    expect(pressed).toHaveBeenCalledTimes(2)
    globalShortcut.unregisterAll()
  })
})

describe('EventEmitter: once() goes through on(), as in Node', () => {
  it('lets classes that override on() see once() listeners', async () => {
    const { EventEmitter } = await import('../src/internal/emitter.js')
    class Watched extends EventEmitter {
      on(name, listener) {
        ;(this.seen ??= []).push(name)
        return super.on(name, listener)
      }
    }
    const emitter = new Watched()
    const calls = []
    const listener = (value) => calls.push(value)
    emitter.once('data', listener)
    expect(emitter.seen).toEqual(['data'])
    expect(emitter.listeners('data')).toEqual([listener])
    expect(emitter.rawListeners('data')[0].listener).toBe(listener)
    emitter.emit('data', 1)
    emitter.emit('data', 2)
    expect(calls).toEqual([1])
    expect(emitter.listenerCount('data')).toBe(0)
    // Removable by the original function, and announced with it.
    const announced = []
    emitter.on('newListener', (name, added) => announced.push([name, added]))
    emitter.once('x', listener)
    emitter.prependOnceListener('x', listener)
    emitter.off('x', listener)
    emitter.removeListener('x', listener)
    expect(emitter.listenerCount('x')).toBe(0)
    expect(announced).toEqual([['x', listener], ['x', listener]])
    // A listener that emits again while running is still called once.
    const reentrant = []
    emitter.once('again', () => {
      reentrant.push('called')
      emitter.emit('again')
    })
    emitter.emit('again')
    expect(reentrant).toEqual(['called'])
  })

  it("starts a stream flowing on once('data')", async () => {
    // readable-stream on tauri-electron's emitter, as in the webview bundle.
    const { EventEmitter } = await import('../src/internal/emitter.js')
    const flowing = []
    class Source extends EventEmitter {
      on(name, listener) {
        super.on(name, listener)
        if (name === 'data') queueMicrotask(() => this.emit('data', 'chunk'))
        return this
      }
    }
    const got = await new Promise((resolve) => new Source().once('data', resolve))
    flowing.push(got)
    expect(flowing).toEqual(['chunk'])
  })
})

describe('Menu: items with an icon', () => {
  it('builds an icon item from a NativeImage, and a plain one when the image cannot be read', async () => {
    const { Menu } = await import('../src/main/menu.js')
    const icon = nativeImage.createFromDataURL(`data:image/png;base64,${PNG}`)
    const menu = Menu.buildFromTemplate([{ label: 'With icon', icon }, { label: 'Plain' }, { label: 'Checked', type: 'checkbox', icon }, { label: 'Empty', icon: nativeImage.createEmpty() }])
    state.menuItems = []
    await menu._buildItems()
    // Items are built concurrently: compare by label.
    const built = Object.fromEntries(state.menuItems.map((item) => [item.options.text, item]))
    expect(Object.fromEntries(Object.entries(built).map(([text, item]) => [text, item.kind]))).toEqual({ 'With icon': 'IconMenuItem', Plain: 'MenuItem', Checked: 'CheckMenuItem', Empty: 'MenuItem' })
    expect(built['With icon'].options.icon).toBeTruthy()
    expect(typeof built['With icon'].options.action).toBe('function')
  })
})

describe('renderer additions', () => {
  it('runs executeInMainWorld in the one world there is', () => {
    expect(contextBridge.executeInMainWorld({ func: (a, b) => a + b, args: [2, 3] })).toBe(5)
    expect(contextBridge.executeInMainWorld({ func: () => 'no args' })).toBe('no args')
    expect(() => contextBridge.executeInMainWorld({ func: 'nope' })).toThrow(TypeError)
  })

  it('models a single frame in webFrame', async () => {
    expect(webFrame.top).toBe(webFrame)
    expect(webFrame.parent).toBe(null)
    expect(webFrame.findFrameByRoutingId(0)).toBe(webFrame)
    expect(webFrame.findFrameByRoutingId(5)).toBe(null)
    expect(webFrame.findFrameByName('x')).toBe(null)
    expect(webFrame.isWordMisspelled('teh')).toBe(false)
    expect(webFrame.getWordSuggestions('teh')).toEqual([])
    expect(webFrame.getResourceUsage().images).toEqual({ count: 0, size: 0, liveSize: 0 })
    expect(await webFrame.executeJavaScriptInIsolatedWorld(999, [{ code: '1 + 1' }, { code: '20 + 22' }])).toBe(42)
  })
})

describe('zlib: Brotli through tauri-plugin-electron', () => {
  const text = 'Brotli on Tauri. '.repeat(100)

  it('interoperates with Node in both directions', () => {
    const packed = zlib.brotliCompressSync(text)
    expect(Buffer.isBuffer(packed)).toBe(true)
    expect(nodeZlib.brotliDecompressSync(packed).toString()).toBe(text)
    expect(zlib.brotliDecompressSync(nodeZlib.brotliCompressSync(text)).toString()).toBe(text)
    expect(zlib.brotliDecompressSync(new Uint8Array(nodeZlib.brotliCompressSync(''))).length).toBe(0)
  })

  it('passes the params Node code sets', () => {
    zlib.brotliCompressSync(text, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT, [zlib.constants.BROTLI_PARAM_LGWIN]: 20, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: 1700 } })
    expect(state.bridge[0]).toEqual({ module: 'zlib', op: 'brotliCompress', args: { quality: 4, lgwin: 20, mode: 1, sizeHint: 1700 } })
    expect(zlib.constants.BROTLI_PARAM_QUALITY).toBe(nodeZlib.constants.BROTLI_PARAM_QUALITY)
    expect(zlib.constants.BROTLI_MAX_QUALITY).toBe(nodeZlib.constants.BROTLI_MAX_QUALITY)
    expect(zlib.constants.BROTLI_PARAM_SIZE_HINT).toBe(nodeZlib.constants.BROTLI_PARAM_SIZE_HINT)
    expect(zlib.codes.Z_DATA_ERROR).toBe(nodeZlib.codes.Z_DATA_ERROR)
    expect(zlib.codes[-3]).toBe('Z_DATA_ERROR')
  })

  it('fails like Node on bad data, in every form', async () => {
    expect(() => zlib.brotliDecompressSync(Buffer.from('definitely not brotli'))).toThrow('Decompression failed')
    const error = await new Promise((resolve) => zlib.brotliDecompress(Buffer.from('nope nope nope'), (e) => resolve(e)))
    expect(error.message).toBe('Decompression failed')
    expect(() => zlib.brotliCompress('x')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    expect(() => zlib.brotliCompressSync(42)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
  })

  it('has callback and stream forms', async () => {
    const packed = await new Promise((resolve, reject) => zlib.brotliCompress(text, (e, r) => (e ? reject(e) : resolve(r))))
    const unpacked = await new Promise((resolve, reject) => zlib.brotliDecompress(packed, {}, (e, r) => (e ? reject(e) : resolve(r))))
    expect(unpacked.toString()).toBe(text)

    const chunks = []
    await pipeline(
      Readable.from([Buffer.from(text.slice(0, 500)), Buffer.from(text.slice(500))]),
      zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 3 } }),
      zlib.createBrotliDecompress(),
      new Writable({
        write(chunk, encoding, callback) {
          chunks.push(chunk)
          callback()
        },
      }),
    )
    expect(Buffer.concat(chunks).toString()).toBe(text)
    expect(new zlib.BrotliCompress().constructor.name).toBe('BrotliCompress')
  })
})
