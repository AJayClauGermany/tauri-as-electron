// Gaps found by running Electron's own tutorials and fiddles (docs/ROADMAP.md, wave E).
import { describe, it, expect, vi, onTestFinished } from 'vitest'
import { installWebNotification } from '../src/renderer/web-notification.js'
import { WEB_NOTIFICATION_CHANNEL, WEB_NOTIFICATION_EVENT } from '../src/internal/channels.js'

function fakeIpc() {
  const listeners = new Map()
  return {
    invoke: vi.fn(async (channel, request) => (request.op === 'show' ? 7 : null)),
    on: (channel, fn) => listeners.set(channel, fn),
    emit: (channel, payload) => listeners.get(channel)?.({}, payload),
  }
}

describe('web Notification in renderer pages', () => {
  it('is granted, asks the main process to show it and reports click / close', async () => {
    const ipc = fakeIpc()
    const target = {}
    const Notification = installWebNotification(ipc, target)
    expect(target.Notification).toBe(Notification)
    expect(Notification.permission).toBe('granted')
    await expect(Notification.requestPermission()).resolves.toBe('granted')

    const n = new Notification('Title', { body: 'Body', silent: true })
    const clicks = []
    n.onclick = (event) => clicks.push(['onclick', event.type])
    n.addEventListener('click', () => clicks.push(['listener']))
    await Promise.resolve()
    await Promise.resolve()
    expect(ipc.invoke).toHaveBeenCalledWith(WEB_NOTIFICATION_CHANNEL, { op: 'show', title: 'Title', body: 'Body', icon: '', silent: true, tag: '' })

    ipc.emit(WEB_NOTIFICATION_EVENT, { id: 7, type: 'click' })
    expect(clicks).toEqual([['listener'], ['onclick', 'click']])
    n.close()
    expect(ipc.invoke).toHaveBeenLastCalledWith(WEB_NOTIFICATION_CHANNEL, { op: 'close', id: 7 })
    const closed = vi.fn()
    n.onclose = closed
    ipc.emit(WEB_NOTIFICATION_EVENT, { id: 7, type: 'close' })
    expect(closed).toHaveBeenCalledOnce()
    // Forgotten after close.
    ipc.emit(WEB_NOTIFICATION_EVENT, { id: 7, type: 'click' })
    expect(clicks).toHaveLength(2)
  })

  it('reports a failure to show as an error event', async () => {
    const ipc = fakeIpc()
    ipc.invoke.mockRejectedValueOnce(new Error('denied'))
    const Notification = installWebNotification(ipc, {})
    const n = new Notification('x')
    const error = await new Promise((resolve) => (n.onerror = resolve))
    expect(error.type).toBe('error')
  })
})

describe('Default application menu', () => {
  it('is installed unless the app chose a menu (or null), with Electron’s File / Edit / View / Window / Help', async () => {
    vi.resetModules()
    vi.doMock('@tauri-apps/api/menu', () => {
      const kind = (name) => ({ new: async (options) => ({ kind: name, options, setAsAppMenu: async () => {} }) })
      return { Menu: kind('Menu'), MenuItem: kind('MenuItem'), Submenu: kind('Submenu'), PredefinedMenuItem: kind('PredefinedMenuItem'), CheckMenuItem: kind('CheckMenuItem'), IconMenuItem: kind('IconMenuItem') }
    })
    const { Menu } = await import('../src/main/menu.js')
    const opened = []
    Menu._installDefault({ isPackaged: false, openExternal: (url) => opened.push(url) })
    const menu = Menu.getApplicationMenu()
    const labels = menu.items.map((item) => item.label)
    expect(labels).toEqual(process.platform === 'darwin' ? [expect.any(String), 'File', 'Edit', 'View', 'Window', 'Help'] : ['File', 'Edit', 'View', 'Window', 'Help'])
    const view = menu.items.find((item) => item.label === 'View').submenu.items.map((item) => item.role)
    expect(view).toEqual(expect.arrayContaining(['reload', 'toggleDevTools', 'zoomIn', 'zoomOut', 'resetZoom']))
    menu.items.at(-1).submenu.items[0].click()
    expect(opened).toEqual(['https://electronjs.org'])

    // Packaged: no Help links.
    Menu._installDefault({ isPackaged: true })
    expect(Menu.getApplicationMenu().items.map((item) => item.label)).not.toContain('Help')

    // An app that removed the menu keeps it removed.
    Menu.setApplicationMenu(null)
    Menu._installDefault({ isPackaged: false })
    expect(Menu.getApplicationMenu()).toBeNull()
    vi.doUnmock('@tauri-apps/api/menu')
  })
})

describe('Electron Forge’s Vite template', () => {
  it('detects @electron-forge/plugin-vite and scaffolds from forge.config (main entry, preload, renderers)', async () => {
    const { execFileSync } = await import('node:child_process')
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/create-app.mjs')
    const { forgeViteEntries } = await import(script)
    // Forge 8's template (forge.config.mts), and Forge 6's (no `target`).
    expect(
      forgeViteEntries(`plugins: [new VitePlugin({
        build: [{ entry: 'src/main.ts', config: 'vite.main.config.mts', target: 'main' }, { entry: 'src/preload.ts', config: 'vite.preload.config.mts', target: 'preload' }],
        // renderer: [{ name: 'commented_out' }],
        renderer: [{ name: 'main_window', config: 'vite.renderer.config.mts' }, { name: 'settings', config: 'x' }],
      })]`),
    ).toEqual({ main: 'src/main.ts', preloads: ['src/preload.ts'], renderers: ['main_window', 'settings'] })
    expect(forgeViteEntries(`build: [{ entry: 'src/main.js', config: 'a' }, { entry: 'src/preload.js', config: 'b' }], renderer: [{ name: 'main_window', config: 'c' }]`)).toEqual({
      main: 'src/main.js',
      preloads: ['src/preload.js'],
      renderers: ['main_window'],
    })

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-vite-'))
    fs.mkdirSync(path.join(dir, 'src'))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'forge-vite', main: '.vite/build/main.cjs', devDependencies: { '@electron-forge/plugin-vite': '^8.0.0', vite: '^8.0.0' } }))
    fs.writeFileSync(path.join(dir, 'forge.config.mts'), `export default { plugins: [new VitePlugin({ build: [{ entry: 'src/main.ts', config: 'vite.main.config.mts', target: 'main' }, { entry: 'src/preload.ts', config: 'vite.preload.config.mts', target: 'preload' }], renderer: [{ name: 'main_window', config: 'vite.renderer.config.mts' }] })] }`)
    execFileSync('node', [script, '--into', dir], { stdio: 'pipe' })
    expect(fs.readFileSync(path.join(dir, 'electron-main.html'), 'utf8')).toContain('src="/src/main.ts"')
    const viteConfig = fs.readFileSync(path.join(dir, 'vite.config.mjs'), 'utf8')
    expect(viteConfig).toContain(`preload: 'src/preload.ts'`)
    expect(viteConfig).toContain(`forge: { renderers: { main_window: '' } }`)
  })

  it('defines MAIN_WINDOW_VITE_* (the app origin in dev, undefined in a build) and maps the packaged page path', async () => {
    const { default: tauriElectron } = await import('../vite.js')
    const options = { rendererNode: false, workers: false, forge: { renderers: { main_window: '', settings: 'pages/settings' } } }
    const dev = tauriElectron(options).config({}, { command: 'serve' }).define
    expect(dev.MAIN_WINDOW_VITE_DEV_SERVER_URL).toBe('(globalThis.location.origin + "")')
    expect(dev.SETTINGS_VITE_DEV_SERVER_URL).toBe('(globalThis.location.origin + "/pages/settings")')
    expect(dev.MAIN_WINDOW_VITE_NAME).toBe('"main_window"')
    expect(dev['process.env.MAIN_WINDOW_VITE_NAME']).toBe('"main_window"')
    const build = tauriElectron(options).config({}, { command: 'build' }).define
    expect(build.MAIN_WINDOW_VITE_DEV_SERVER_URL).toBe('undefined')

    const { fileToUrl } = await import('../src/main/browser-window.js')
    globalThis.__TAURI_ELECTRON_APP__ = { forgeRenderers: { main_window: '', settings: 'pages/settings' } }
    try {
      // path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), with __dirname = /src
      expect(fileToUrl('/renderer/main_window/index.html')).toBe('index.html')
      expect(fileToUrl('/.vite/renderer/settings/index.html')).toBe('pages/settings/index.html')
      expect(fileToUrl('/renderer/other/index.html')).toBe('renderer/other/index.html')
    } finally {
      delete globalThis.__TAURI_ELECTRON_APP__
    }
  })
})

describe('electron-vite projects', () => {
  it('scaffolds from src/main, src/preload and src/renderer/index.html, with the renderer section of electron.vite.config', async () => {
    const { execFileSync } = await import('node:child_process')
    const fs = await import('node:fs')
    const path = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/create-app.mjs')
    // Inside the repository, so the generated vite.config.mjs resolves vite and tauri-electron.
    const dir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.electron-vite-'))
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }))
    for (const d of ['src/main', 'src/preload', 'src/renderer']) fs.mkdirSync(path.join(dir, d), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ev', main: './out/main/index.js', devDependencies: { 'electron-vite': '^6.0.0' } }))
    fs.writeFileSync(path.join(dir, 'electron.vite.config.mjs'), `export default { main: {}, preload: {}, renderer: { resolve: { alias: { '@renderer': '/src/renderer/src' } } } }`)
    fs.writeFileSync(path.join(dir, 'src/main/index.js'), '')
    fs.writeFileSync(path.join(dir, 'src/preload/index.js'), '')
    fs.writeFileSync(path.join(dir, 'src/renderer/index.html'), '<html></html>')
    const out = execFileSync('node', [script, '--into', dir], { encoding: 'utf8' })
    expect(out).toContain('Main process: src/main/index.js')
    expect(fs.readFileSync(path.join(dir, 'electron-main.html'), 'utf8')).toContain('src="/src/main/index.js"')
    const config = fs.readFileSync(path.join(dir, 'vite.config.mjs'), 'utf8')
    expect(config).toContain(`import electronVite from './electron.vite.config.mjs'`)
    expect(config).toContain(`preload: 'src/preload/index.js'`)
    expect(config).toContain(`index: 'src/renderer/index.html'`)
    // The generated config loads (electron-vite's renderer section merged in).
    const { default: factory } = await import(path.join(dir, 'vite.config.mjs'))
    const resolved = await factory({ command: 'build', mode: 'production' })
    expect(resolved.resolve.alias['@renderer']).toBe('/src/renderer/src')
    expect(resolved.build.rollupOptions.input).toEqual({ 'electron-main': 'electron-main.html', index: 'src/renderer/index.html' })
    expect(resolved.plugins[0].name).toBe('tauri-electron')
  })

  it('resolves `?asset` imports to the file’s URL in the app', async () => {
    const { default: tauriElectron } = await import('../vite.js')
    const plugin = tauriElectron({ rendererNode: false, workers: false })
    const calls = []
    const context = { resolve: async (id, importer, options) => (calls.push([id, importer, options.skipSelf]), { id: `/abs/${id}` }) }
    await expect(plugin.resolveId.call(context, '../../resources/icon.png?asset', '/p/src/main/index.js', {})).resolves.toEqual({ id: '/abs/../../resources/icon.png?url' })
    await plugin.resolveId.call(context, './x.png?asset&asarUnpack', '/p/a.js', {})
    expect(calls.map((c) => c[0])).toEqual(['../../resources/icon.png?url', './x.png?url'])
    expect(calls.every((c) => c[2] === true)).toBe(true)
  })
})

describe("Electron's recommended Content-Security-Policy", () => {
  it('lets the IPC and bridge schemes through connect-src', async () => {
    const { allowRuntimeInCsp, allowRuntimeInPolicy } = await import('../bundler/shared.cjs')
    const runtime = 'ipc: http://ipc.localhost tauri-electron: http://tauri-electron.localhost'
    // The tutorial's policy: connect-src falls back to default-src.
    expect(allowRuntimeInPolicy("default-src 'self'; script-src 'self'")).toBe(`default-src 'self'; script-src 'self'; connect-src 'self' ${runtime}`)
    expect(allowRuntimeInPolicy("default-src 'none'")).toBe(`default-src 'none'; connect-src ${runtime}`)
    expect(allowRuntimeInPolicy("connect-src 'self' https://api.example.com; img-src *")).toBe(`connect-src 'self' https://api.example.com ${runtime}; img-src *`)
    expect(allowRuntimeInPolicy(`connect-src 'self' ${runtime}`)).toBe(`connect-src 'self' ${runtime}`)
    expect(allowRuntimeInPolicy("script-src 'self'")).toBe("script-src 'self'")

    const page = `<head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'"><meta name="x" content="default-src"></head>`
    expect(allowRuntimeInCsp(page)).toBe(`<head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'self' ${runtime}"><meta name="x" content="default-src"></head>`)
    expect(allowRuntimeInCsp(`<META CONTENT='default-src self' HTTP-EQUIV='content-security-policy'>`)).toBe(`<META CONTENT='default-src self; connect-src self ${runtime}' HTTP-EQUIV='content-security-policy'>`)
  })
})

describe('executeJavaScript on a page whose CSP forbids eval', () => {
  it('evaluates natively: expressions (promises awaited), then plain statements', async () => {
    vi.resetModules()
    const scripts = []
    vi.doMock('../src/internal/native.js', async (importOriginal) => ({
      ...(await importOriginal()),
      hasNativePlugin: () => true,
      // wry's eval_with_callback: the completion value of the script, as JSON ('' when it throws).
      native: async (command, { script }) => {
        scripts.push(script)
        try {
          // eslint-disable-next-line no-eval
          const value = (0, eval)(script)
          return JSON.stringify(value) ?? 'null'
        } catch {
          return ''
        }
      },
    }))
    globalThis.window = globalThis
    try {
      const { evaluateNatively } = await import('../src/main/views.js')
      const contents = { _label: 'electron-window-1', isDestroyed: () => false }
      expect(await evaluateNatively(contents, '1 + 2')).toBe(3)
      expect(await evaluateNatively(contents, 'Promise.resolve({ a: [1] })')).toEqual({ a: [1] })
      // Statements are not an expression: run as a script, its completion value returned.
      expect(await evaluateNatively(contents, 'var x = 4; x * 2;')).toBe(8)
      await expect(evaluateNatively(contents, 'Promise.reject(new TypeError("no"))')).rejects.toThrow('no')
      // The code is part of the script itself: no eval() for the page's CSP to refuse.
      expect(scripts.some((s) => s.includes('(0, eval)'))).toBe(false)
    } finally {
      delete globalThis.window
      delete globalThis.__tauriElectronEval
      vi.doUnmock('../src/internal/native.js')
    }
  })
})

describe('process.versions', () => {
  it('has electron (the version the app targets) and chrome (the webview engine), plus tauri; or not, with electronVersions: false', async () => {
    vi.resetModules()
    const { applyAppVersions, applyProcessInfo, ELECTRON_API_VERSION, processShim } = await import('../src/process.js')
    const saved = globalThis.process
    globalThis.process = processShim
    try {
      applyAppVersions({ electronVersion: '44.1.2' })
      applyProcessInfo({ tauriVersion: '2.12.5', webviewVersion: '2.52.6' })
      expect(processShim.versions).toMatchObject({ electron: '44.1.2', chrome: '2.52.6', tauri: '2.12.5', webview: '2.52.6' })
      applyAppVersions({})
      expect(processShim.versions.electron).toBe(ELECTRON_API_VERSION)
      // A renderer gets what the main process has, through its window config.
      applyProcessInfo({ versions: { electron: '44.1.2', chrome: '131.0.2903.70' } })
      expect(processShim.versions.chrome).toBe('131.0.2903.70')

      vi.resetModules()
      const fresh = await import('../src/process.js')
      globalThis.process = fresh.processShim
      fresh.applyAppVersions({ electronVersions: false })
      fresh.applyProcessInfo({ tauriVersion: '2.12.5', webviewVersion: '2.52.6' })
      expect('electron' in fresh.processShim.versions).toBe(false)
      expect('chrome' in fresh.processShim.versions).toBe(false)
      expect(fresh.processShim.versions.tauri).toBe('2.12.5')
    } finally {
      globalThis.process = saved
    }
  })

  it('reads the Electron version from the installed package or the range in package.json', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { appFilesConfig } = await import('../bundler/shared.cjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'versions-'))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { electron: '^45.2' } }))
    expect(appFilesConfig(dir, { dev: false })).toMatchObject({ electron: 45, electronVersion: '45.2.0' })
    expect(appFilesConfig(dir, { dev: false, electronVersions: false }).electronVersions).toBe(false)
  })
})
