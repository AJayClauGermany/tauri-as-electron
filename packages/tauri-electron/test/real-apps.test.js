/** Runtime behaviour real apps relied on and found missing (docs/REAL-APPS.md). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = { bridge: new Map(), channel: null }

vi.mock('../src/internal/runtime.js', async (importOriginal) => ({ ...(await importOriginal()), inTauri: true }))
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({ ...(await importOriginal()), Channel: class {} }))
vi.mock('../src/internal/native.js', async (importOriginal) => ({
  ...(await importOriginal()),
  hasFeature: () => true,
  onBridgeRequest: (kind, handler) => state.bridge.set(kind, handler),
  startBridgeListener: async () => {},
  async native(command, args) {
    if (command === 'child_spawn') {
      state.channel = args.onEvent
      return { id: 1, pid: 2 }
    }
    return true
  },
}))

const { protocol, isHandledPage } = await import('../src/main/protocol.js')
const { createFileUrls } = await import('../src/renderer/file-urls.js')
const { installStackTraces } = await import('../src/node/stack-trace.js')
const { acceptResizableBuffers } = await import('../src/node/install.js')
const { disabledPackage, importModule, registerAppModules, requireShim, unavailableAddon } = await import('../src/require.js')
const processShim = await import('../src/process.js')
const cp = await import('../src/node/child-process.js')

describe('pages on a scheme of the app (FreeTube)', () => {
  const page = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="script-src \'none\'"></head></html>'
  const get = async (url, accept) => {
    const answer = await state.bridge.get('protocol')({ url, scheme: 'app', method: 'GET', headers: accept ? [['accept', accept]] : [], from: 'electron-window-1' })
    return { ...answer, text: answer.base64 ? Buffer.from(answer.body, 'base64').toString() : answer.body }
  }

  beforeEach(() => {
    vi.stubGlobal('location', { origin: 'http://localhost:1420', href: 'http://localhost:1420/electron-main.html' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('RENDERER')))
    protocol.handle('app', (request) => (request.url.endsWith('.html') ? new Response(page, { headers: { 'content-type': 'text/html' } }) : new Response('x')))
  })
  afterEach(() => {
    protocol.unhandle('app')
    delete globalThis.__TAURI_ELECTRON_APP__
    vi.unstubAllGlobals()
  })

  it('get the renderer script, served from their own origin', async () => {
    globalThis.__TAURI_ELECTRON_APP__ = { rendererScript: '/__tauri-electron/renderer.js' }
    const { text } = await get('app://bundle/index.html', 'text/html,*/*')
    expect(text).toContain('<head><script src="/__tauri-electron/renderer.js"></script>')
    expect(text).toContain("script-src 'self'")
    expect((await get('app://bundle/__tauri-electron/renderer.js')).text).toBe('RENDERER')
    expect((await get('app://bundle/a.png')).text).toBe('x')
    // HTML a script fetched is the app's data.
    expect((await get('app://bundle/part.html', '*/*')).text).toBe(page)
    expect(isHandledPage('app://bundle/index.html')).toBe(true)
    expect(isHandledPage('https://example.com/')).toBe(false)
  })

  it('are left alone when the bundler made no such script', async () => {
    expect((await get('app://bundle/index.html', 'text/html')).text).toBe(page)
    expect(isHandledPage('app://bundle/index.html')).toBe(false)
  })
})

describe('file:// URLs in pages (LosslessCut, Upscayl)', () => {
  const base = 'http://127.0.0.1:5000/abc'
  const { serve, original } = createFileUrls(base, ['out', 'my app'], 'tauri://localhost')

  it('are served, and read back as they were', () => {
    expect(serve('file:///home/me/a b#1.png')).toBe(`${base}/home/me/a%20b#1.png`)
    expect(serve('file:///home/me/a%20b.png')).toBe(`${base}/home/me/a%20b.png`)
    expect(serve('file:///C:/a.png')).toBe(`${base}/C:/a.png`)
    expect(original(`${base}/home/me/a%20b.png`)).toBe('file:///home/me/a%20b.png')
    expect(serve('https://example.com/a.png')).toBe('https://example.com/a.png')
  })

  it("name the app's own files on its origin", () => {
    expect(serve('file:///out/logo.png')).toBe('tauri://localhost/out/logo.png')
    expect(serve('file:///my%20app/logo.png')).toBe('tauri://localhost/my%20app/logo.png')
  })

  it('are found in CSS and srcset, and not on network hosts', () => {
    expect(serve(`color: red; background: url("file:///a.png"), url(file:///b.png)`)).toBe(`color: red; background: url("${base}/a.png"), url(${base}/b.png)`)
    expect(serve('file:///a.png 1x, file:///b.png 2x')).toBe(`${base}/a.png 1x, ${base}/b.png 2x`)
    expect(serve('file://server/share/a.png')).toBe('file://server/share/a.png')
  })
})

describe('Node behaviour packages depend on', () => {
  it('ends stdin when a child exits, before the exit event (execa waits for it)', async () => {
    const child = cp.spawn('ls')
    await new Promise((resolve) => child.once('spawn', resolve))
    const seen = []
    child.stdin.on('close', () => seen.push('closed'))
    child.on('exit', () => seen.push(child.stdin.destroyed))
    state.channel.onmessage({ type: 'exit', code: 0 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(seen).toEqual([true, 'closed'])
  })

  it('decodes views of a resizable buffer where TextDecoder refuses them', () => {
    const prototype = {
      decode(input) {
        if (input.buffer?.resizable || input.resizable) throw new TypeError('Type error')
        return new TextDecoder().decode(input)
      },
    }
    acceptResizableBuffers(prototype)
    const bytes = new Uint8Array(new ArrayBuffer(4, { maxByteLength: 8 }))
    bytes.set([120, 97, 98, 121])
    expect(prototype.decode(bytes.subarray(1, 3))).toBe('ab')
    expect(prototype.decode(bytes.buffer)).toBe('xaby')
  })

  it('exports process members by name (execa, signal-exit)', () => {
    expect(typeof processShim.cwd).toBe('function')
    expect(processShim.env).toBeTypeOf('object')
  })

  it('gives Error.prepareStackTrace call sites (depd)', () => {
    const { captureStackTrace, prepareStackTrace } = Error
    try {
      installStackTraces()
      Error.prepareStackTrace = (_error, sites) => sites
      const target = {}
      Error.captureStackTrace(target)
      expect(Array.isArray(target.stack)).toBe(true)
      expect(typeof target.stack[0].getFileName).toBe('function')
    } finally {
      Object.assign(Error, { captureStackTrace, prepareStackTrace })
    }
  })
})

describe('packages that cannot load', () => {
  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}))
  afterEach(() => vi.restoreAllMocks())

  it('native addons throw when used, not when loaded', () => {
    const cause = new Error('no .node')
    const addon = unavailableAddon('some-addon', cause)
    const { start } = addon.monitor
    expect(() => start()).toThrow(/some-addon.monitor.start\(\)/)
    expect(() => new addon.Thing()).toThrow(/some-addon/)
  })

  it('a package replaced by false does nothing', () => {
    expect(disabledPackage('noisy').start('x')).toBeUndefined()
  })

  it('require() in a page finds the modules bundled for it; import(name) those named beside it', async () => {
    registerAppModules({ 'cue-parser': () => 'cue', '/ui/util.js': () => 'util' })
    vi.stubGlobal('location', { href: 'http://localhost/ui/index.html' })
    expect(requireShim('cue-parser')).toBe('cue')
    expect(requireShim('./util')).toBe('util')
    expect(() => requireShim('./other')).toThrow(/not supported/)
    vi.unstubAllGlobals()
    expect(await importModule('strtok3', { strtok3: async () => 'module' })).toBe('module')
    expect((await importModule('node:path')).join('a', 'b')).toBe('a/b')
  })
})
