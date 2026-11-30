import { describe, expect, it } from 'vitest'

// experimental/cef: webContents.debugger on the CEF runtime (the Chrome
// DevTools Protocol through tauri-plugin-electron's cef.rs) and the printToPDF
// options only Chromium applies. The native side is a scripted fake.
const { Debugger, webviewRuntime } = await import('../src/main/debugger.js')
const { pdfOptions } = await import('../src/main/capture.js')
const { NotImplementedError } = await import('../src/internal/runtime.js')

function setup(runtime = 'cef') {
  const calls = []
  const contents = { _label: 'electron-window-1', isDestroyed: () => false }
  const io = {
    runtime: () => runtime,
    subscribe: async () => {},
    call: async (command, args) => {
      calls.push({ command, args })
      if (command === 'debugger_send' && args.method === 'Nope.nope') throw "'Nope.nope' wasn't found"
      if (command === 'debugger_send') return { echoed: args.params }
    },
  }
  return { debug: new Debugger(contents, io), calls }
}

describe('webviewRuntime', () => {
  it('is wry unless the native side says cef', () => {
    expect(webviewRuntime(null)).toBe('wry')
    expect(webviewRuntime({})).toBe('wry')
    expect(webviewRuntime({ webviewRuntime: 'cef' })).toBe('cef')
  })
})

describe('webContents.debugger on the system webview', () => {
  it('attach throws and sendCommand rejects, naming the CEF runtime', async () => {
    const { debug, calls } = setup('wry')
    expect(() => debug.attach()).toThrow(NotImplementedError)
    expect(() => debug.attach()).toThrow(/CEF/)
    expect(debug.isAttached()).toBe(false)
    await expect(debug.sendCommand('Page.enable')).rejects.toBeInstanceOf(NotImplementedError)
    expect(calls).toEqual([])
  })
})

describe('webContents.debugger on CEF', () => {
  it('attaches once, sends commands after the native side is ready, and detaches', async () => {
    const { debug, calls } = setup()
    const reasons = []
    debug.on('detach', (_event, reason) => reasons.push(reason))
    debug.attach('1.3')
    expect(debug.isAttached()).toBe(true)
    expect(() => debug.attach()).toThrow('Debugger is already attached to the target')

    const result = await debug.sendCommand('Runtime.evaluate', { expression: '1 + 1' }, 'session-1')
    expect(result).toEqual({ echoed: { expression: '1 + 1' } })
    expect(calls).toEqual([
      { command: 'debugger_attach', args: { label: 'electron-window-1', attached: true } },
      { command: 'debugger_send', args: { label: 'electron-window-1', method: 'Runtime.evaluate', params: { expression: '1 + 1' }, sessionId: 'session-1' } },
    ])

    debug.detach()
    debug.detach()
    expect(debug.isAttached()).toBe(false)
    expect(reasons).toEqual(['detach'])
    expect(calls.at(-1)).toEqual({ command: 'debugger_attach', args: { label: 'electron-window-1', attached: false } })
    await expect(debug.sendCommand('Page.enable')).rejects.toThrow('No target available')
  })

  it('rejects with an Error carrying the protocol message', async () => {
    const { debug } = setup()
    debug.attach()
    await expect(debug.sendCommand('Nope.nope')).rejects.toThrow("'Nope.nope' wasn't found")
    await expect(debug.sendCommand('')).rejects.toThrow(TypeError)
  })

  it("emits 'detach' with 'target closed' when the window goes away", () => {
    const { debug } = setup()
    const reasons = []
    debug.on('detach', (_event, reason) => reasons.push(reason))
    debug.attach()
    debug._detached('target closed')
    debug._detached('target closed')
    expect(reasons).toEqual(['target closed'])
    expect(debug.isAttached()).toBe(false)
  })
})

describe('printToPDF options only Chromium applies', () => {
  it('passes the templates and flags on', () => {
    expect(pdfOptions({ displayHeaderFooter: true, headerTemplate: '<b class="title"></b>', footerTemplate: '', preferCSSPageSize: true, generateTaggedPDF: true })).toMatchObject({
      displayHeaderFooter: true,
      headerTemplate: '<b class="title"></b>',
      footerTemplate: '',
      preferCSSPageSize: true,
      generateTaggedPDF: true,
      generateDocumentOutline: false,
    })
    expect(pdfOptions({})).not.toHaveProperty('headerTemplate')
    expect(() => pdfOptions({ preferCSSPageSize: 'yes' })).toThrow(TypeError)
  })
})

describe('scripts/fetch-cef.mjs', async () => {
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
  const { lockedCefVersion, hostPlatform, findArchive, findLockfile } = await import(path.join(repo, 'scripts/fetch-cef.mjs'))

  it('reads the CEF version the workspace is locked to', () => {
    expect(lockedCefVersion(path.join(repo, 'Cargo.lock'))).toMatch(/^\d+\.\d+\.\d+$/)
    expect(findLockfile(['node', 'x', '--lock', 'a/Cargo.lock'], '/app')).toBe(path.resolve('/app', 'a/Cargo.lock'))
    expect(findLockfile(['node', 'x'], '/nowhere')).toBe(path.join(repo, 'Cargo.lock'))
  })

  it('maps the host to the index platform and the directory cef-dll-sys expects', () => {
    expect(hostPlatform('linux', 'x64')).toEqual(['linux64', 'cef_linux_x86_64'])
    expect(hostPlatform('darwin', 'arm64')).toEqual(['macosarm64', 'cef_macos_aarch64'])
    expect(hostPlatform('win32', 'x64')).toEqual(['windows64', 'cef_windows_x86_64'])
    expect(() => hostPlatform('linux', 'riscv64')).toThrow(/no build/)
  })

  it('picks the minimal distribution of the locked version', () => {
    const index = { linux64: { versions: [
      { cef_version: '151.3.2+gaaa+chromium-151.0.1', files: [{ type: 'minimal', name: 'old.tar.bz2', sha1: '0' }] },
      { cef_version: '151.3.24+gbbb+chromium-151.0.2', files: [{ type: 'standard', name: 's.tar.bz2', sha1: '1' }, { type: 'minimal', name: 'm.tar.bz2', sha1: '2' }] },
    ] } }
    expect(findArchive(index, 'linux64', '151.3.24')).toEqual({ type: 'minimal', name: 'm.tar.bz2', sha1: '2' })
    expect(() => findArchive(index, 'linux64', '151.3')).toThrow(/not in the index/)
    expect(() => findArchive(index, 'macosx64', '151.3.24')).toThrow(/not in the index/)
  })
})

describe('IPC transport on CEF (internal/cef-ipc.js)', async () => {
  const { isCefPage, isIpcRequest, forcePostMessageIpc } = await import('../src/internal/cef-ipc.js')
  const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
  const WEBKIT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'
  const page = (userAgent, extra = {}) => ({ navigator: { userAgent }, __TAURI_INTERNALS__: {}, ...extra })

  it('recognises a CEF page: Chromium that is neither WebView2 nor Android, inside Tauri', () => {
    expect(isCefPage(page(CHROME))).toBe(true)
    expect(isCefPage(page(WEBKIT))).toBe(false)
    expect(isCefPage(page(CHROME, { chrome: { webview: {} } }))).toBe(false)
    expect(isCefPage(page(CHROME.replace('X11; Linux x86_64', 'Linux; Android 14')))).toBe(false)
    expect(isCefPage({ navigator: { userAgent: CHROME } })).toBe(false)
  })

  it('recognises IPC requests only', () => {
    expect(isIpcRequest('http://ipc.localhost/plugin%3Amenu%7Cnew')).toBe(true)
    expect(isIpcRequest({ url: 'ipc://localhost/x' })).toBe(true)
    expect(isIpcRequest('http://tauri-electron.localhost/sync')).toBe(false)
    expect(isIpcRequest('https://example.com/ipc.localhost/')).toBe(false)
  })

  it('refuses IPC fetches, passes others on, and hides the one fallback warning', async () => {
    const warnings = []
    const scope = page(CHROME, { fetch: async (url) => `fetched ${url}`, console: { warn: (...args) => warnings.push(args[0]) } })
    expect(forcePostMessageIpc(scope)).toBe(true)
    const wrapped = scope.fetch
    expect(forcePostMessageIpc(scope)).toBe(true)
    expect(scope.fetch).toBe(wrapped)
    await expect(scope.fetch('http://ipc.localhost/cmd')).rejects.toThrow(/postMessage/)
    expect(await scope.fetch('https://example.com/')).toBe('fetched https://example.com/')
    scope.console.warn('IPC custom protocol failed, Tauri will now use the postMessage interface instead', new Error())
    scope.console.warn('something else')
    scope.console.warn('IPC custom protocol failed again')
    expect(warnings).toEqual(['something else', 'IPC custom protocol failed again'])
  })

  it('leaves system webviews alone', () => {
    const fetch = async () => {}
    const scope = page(WEBKIT, { fetch })
    expect(forcePostMessageIpc(scope)).toBe(false)
    expect(scope.fetch).toBe(fetch)
  })
})

describe('capturePage on CEF', async () => {
  const { pngWidth } = await import('../src/main/capture.js')
  const { encodePng } = await import('../src/internal/png.js')

  it('reads the width of a screenshot from its PNG header', () => {
    expect(pngWidth(encodePng(new Uint8Array(360 * 2 * 4), 360, 2))).toBe(360)
    expect(pngWidth(new Uint8Array(10))).toBe(0)
    expect(pngWidth(new Uint8Array(40))).toBe(0)
  })
})

describe('scripts/fetch-cef.mjs --stage', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
  const { stageCefRuntime } = await import(path.join(repo, 'scripts/fetch-cef.mjs'))

  it('copies the runtime files and locales next to the executable, once', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cef-stage-'))
    const from = path.join(root, 'cef')
    const to = path.join(root, 'target/debug')
    for (const dir of ['locales', 'include', 'cmake']) fs.mkdirSync(path.join(from, dir), { recursive: true })
    for (const file of ['libcef.so', 'icudtl.dat', 'resources.pak', 'CMakeLists.txt', 'archive.json', 'locales/en-US.pak', 'include/cef.h']) {
      fs.writeFileSync(path.join(from, file), file)
    }
    try {
      expect(stageCefRuntime(to, from)).toBe(4)
      expect(fs.readdirSync(to).sort()).toEqual(['icudtl.dat', 'libcef.so', 'locales', 'resources.pak'])
      expect(fs.readdirSync(path.join(to, 'locales'))).toEqual(['en-US.pak'])
      expect(stageCefRuntime(to, from)).toBe(0)
      expect(() => stageCefRuntime(to, path.join(root, 'missing'))).toThrow(/fetch-cef/)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
