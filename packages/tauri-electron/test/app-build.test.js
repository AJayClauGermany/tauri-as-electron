/** `tauri-electron .`: running an app's own build output (docs/REAL-APPS.md says which app each case comes from). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'vite'
import appBuild from '../bundler/app-build.cjs'
import shared from '../bundler/shared.cjs'
import { detectFeatures, parseArgs } from '../bundler/cli.mjs'
import { prebuiltShell, shellHash, shellSources, SHELL_FEATURES } from '../bundler/shell.mjs'
import { electronBuild } from '../vite.js'
import { allowRuntimeInPolicy, injectRendererScript } from '../src/internal/page-html.js'

let root
const write = (files) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), typeof text === 'string' ? text : JSON.stringify(text))
  }
}
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-build-')))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

/** Builds the project and returns the output folder's files by name. */
async function buildApp(options) {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const config = electronBuild({ root, live: true, ...options })()
  await build({ configFile: false, ...config })
  vi.restoreAllMocks()
  const out = path.join(root, 'dist-tauri')
  const files = fs.readdirSync(out, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(out, f)).isFile())
  const read = (name) => fs.readFileSync(path.join(out, name), 'utf8')
  return { files, read, main: files.filter((f) => /^assets[\\/].*\.js$/.test(f)).map(read).join('\n'), renderer: read('__tauri-electron/renderer.js') }
}

describe('findAppBuild', () => {
  it('reads the preloads and page folders from the built main script', () => {
    write({
      'package.json': { main: './out/main/index.js' },
      'out/main/index.js': "new BrowserWindow({ webPreferences: { preload: join(__dirname, '../preload/index.cjs') } }).loadFile(join(__dirname, '../renderer/index.html'))",
      'out/preload/index.cjs': '',
      'out/renderer/index.html': '',
      'src/renderer/index.html': '',
    })
    expect(appBuild.findAppBuild(root)).toEqual({ main: 'out/main/index.js', preloads: ['out/preload/index.cjs'], pageDirs: ['out/renderer'] })
    expect(appBuild.findAppBuild(root, { preload: false, pages: 'src/renderer' })).toEqual({ main: 'out/main/index.js', preloads: [], pageDirs: ['src/renderer'] })
  })

  it('says to build the app first when main is missing', () => {
    write({ 'package.json': { main: 'dist/main.js' } })
    expect(() => appBuild.findAppBuild(root)).toThrow(/"dist\/main.js" does not exist. Build the Electron app first/)
  })
})

describe('the command line', () => {
  it('takes options before the path, and leaves what follows to the app', () => {
    expect(parseArgs(['--preload', 'p.js', '--packaged', '.', '--app-flag', 'x'])).toMatchObject({ command: 'run', path: '.', preload: ['p.js'], packaged: true, appArgs: ['--app-flag', 'x'] })
    expect(parseArgs(['build', 'app', '--out', 'web'])).toMatchObject({ command: 'build', path: 'app', out: 'web' })
  })

  // Its program reports how it was started; `cargo` stands in for the compiler.
  const PROGRAM = '#!/bin/sh\necho "STARTED $* $TAURI_ELECTRON_SHELL_APP"\n'
  const start = (script, args, env = {}) =>
    new Promise((resolve) => {
      write({
        'package.json': { name: 'started', productName: 'Started App', main: 'main.js' },
        'main.js': "new (require('electron').BrowserWindow)(); require('electron').protocol.handle('app', () => {}); app.requestSingleInstanceLock()",
        'bin/cargo': `#!/bin/sh\necho '{"reason":"compiler-artifact","executable":"${root}/bin/program"}'\n`,
        'bin/program': PROGRAM,
      })
      for (const file of ['cargo', 'program']) fs.chmodSync(path.join(root, 'bin', file), 0o755)
      const repo = fileURLToPath(new URL('../../..', import.meta.url))
      const child = spawn(process.execPath, [path.join(repo, script), ...args, '.', '--app-flag'], {
        cwd: root,
        env: { ...process.env, PATH: `${root}/bin${path.delimiter}${process.env.PATH}`, XDG_CACHE_HOME: path.join(root, 'cache'), CARGO_TARGET_DIR: path.join(root, 'target'), ...env },
        timeout: 45_000,
      })
      let output = ''
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk))
      child.on('close', (status) => resolve({ output, status }))
    })
  const posix = it.skipIf(process.platform === 'win32')

  // The two scripts import each other: a top-level await in either one hangs here.
  posix.each([['tauri-electron', ['packages/tauri-electron/bundler/cli.mjs']], ['tauri-as-electron run', ['scripts/create-app.mjs', 'run']]])(
    '%s --compile bundles, compiles and starts the app',
    async (_name, [script, ...args]) => {
      const { output, status } = await start(script, [...args, '--compile'])
      expect(output).toContain('STARTED --app-flag')
      expect(status).toBe(0)
      expect(fs.existsSync(path.join(root, 'node_modules/.tauri-electron/src-tauri/Cargo.toml'))).toBe(true)
    },
    60_000,
  )

  posix('downloads the prebuilt program once and tells it which app it runs', async () => {
    const asked = []
    let there = false
    const server = http.createServer((req, res) => {
      asked.push(req.url)
      if (there) res.end(gzipSync(PROGRAM))
      else res.writeHead(404).end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const env = { TAURI_ELECTRON_MIRROR: `http://127.0.0.1:${server.address().port}/`, NO_PROXY: '*' }
    const run = () => start('packages/tauri-electron/bundler/cli.mjs', [], env)
    try {
      // Not published yet: compiles.
      expect((await run()).output).toMatch(/no prebuilt program for this version[^]*compiling[^]*STARTED --app-flag \n/)
      there = true
      const { output } = await run()
      const app = JSON.parse(/STARTED --app-flag (.*)/.exec(output)[1])
      expect(app).toEqual({ name: 'started', productName: 'Started App', version: '0.0.0', identifier: 'com.example.started', devUrl: expect.stringMatching(/^http:\/\/localhost:\d+$/), schemes: ['app'], features: ['single-instance'] })
      expect((await run()).output).toContain('STARTED')
      const url = `/shell-${shellHash()}/tauri-electron-shell-${process.platform}-${process.arch}.gz`
      expect(asked).toEqual([url, url])
    } finally {
      server.close()
    }
  }, 60_000)

  it('knows which features and sources the prebuilt program has', async () => {
    const repo = fileURLToPath(new URL('../../..', import.meta.url))
    const manifest = fs.readFileSync(path.join(repo, 'crates/tauri-electron-shell/Cargo.toml'), 'utf8')
    expect([.../features = \[([^\]]*)\] \}\s*$/.exec(manifest)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(SHELL_FEATURES)
    expect(shellSources(repo)).toEqual(expect.arrayContaining(['Cargo.lock', 'crates/tauri-electron-shell/tauri.conf.json', 'crates/tauri-plugin-electron/src/lib.rs']))
    expect(await prebuiltShell(root, { features: ['updater'] })).toEqual({ reason: 'the prebuilt program does not have the feature updater' })
  })

  it('finds the Cargo features an app needs', () => {
    write({ 'package.json': { dependencies: { keytar: '1' } } })
    expect(detectFeatures(root, 'app.requestSingleInstanceLock(); new BrowserView()', 'img.src = "file://" + p')).toEqual(['child-webviews', 'file-urls', 'keytar', 'single-instance'])
    expect(detectFeatures(root, 'win.loadURL(`file://${__dirname}/index.html`)', '')).toEqual(['keytar'])
  })
})

describe('electronBuild()', () => {
  it('bundles main and preload, and copies the pages with the renderer script first', async () => {
    write({
      'package.json': { main: 'dist/main.js' },
      'dist/main.js': "const { BrowserWindow } = require('electron')\nconst path = require('path')\nrequire('fs').existsSync(__filename)\nnew BrowserWindow({ webPreferences: { preload: path.join(__dirname, 'preload.js') } }).loadFile('dist/index.html')",
      'dist/preload.js': "require('electron').contextBridge.exposeInMainWorld('marker', 'PRELOAD_MARKER')",
      'dist/index.html': '<!doctype html><html><head><script src="page.js"></script></head></html>',
      'dist/page.js': 'PAGE_MARKER',
    })
    const app = await buildApp()
    expect(app.read('dist/index.html')).toMatch(/<head><script src="\/__tauri-electron\/renderer.js"><\/script><script src="page.js">/)
    expect(app.read('dist/page.js')).toBe('PAGE_MARKER')
    expect(app.renderer.includes('PRELOAD_MARKER'), 'PRELOAD_MARKER').toBe(true)
    expect(/[`'"]\/dist\/main\.js[`'"]/.test(app.main)).toBe(true) // __filename
    expect(fs.readdirSync(root).sort()).toEqual(['dist', 'dist-tauri', 'package.json']) // nothing else is written
  }, 60_000)

  it('resolves dependencies as Node does, and lets missing modules and native addons fail when used', async () => {
    write({
      'package.json': { main: 'main.js' },
      'main.js': "require('dual'); require('addon'); try { require('not-installed') } catch {}; require('swapped')",
      'node_modules/dual/package.json': { name: 'dual', main: 'node.js', browser: 'browser.js', exports: { browser: './browser.js', default: './node.js' } },
      'node_modules/dual/node.js': "console.log('DUAL_NODE')",
      'node_modules/dual/browser.js': "console.log('DUAL_BROWSER')",
      'node_modules/addon/package.json': { name: 'addon', gypfile: true },
      'node_modules/addon/binding.gyp': '{}',
      'node_modules/addon/index.js': "module.exports = require('./build/Release/addon.node')",
      'node_modules/swapped/index.js': "console.log('SWAPPED_ORIGINAL')",
    })
    const { main } = await buildApp({ pages: [], replace: { swapped: false } })
    expect(main.includes('DUAL_NODE'), 'DUAL_NODE').toBe(true)
    expect(main.includes('DUAL_BROWSER'), 'DUAL_BROWSER').toBe(false)
    expect(main.includes('native Node.js addons do not load in a webview'), 'native Node.js addons do not load in a webview').toBe(true)
    expect(main.includes("Cannot find module 'not-installed'"), "Cannot find module 'not-installed'").toBe(true)
    expect(main.includes('SWAPPED_ORIGINAL'), 'SWAPPED_ORIGINAL').toBe(false)
  }, 60_000)

  it('bundles what a page of a nodeIntegration window requires, and imports named at run time', async () => {
    write({
      'package.json': { main: 'main.mjs' },
      'main.mjs': "import 'loader'\nnew BrowserWindow({ webPreferences: { nodeIntegration: true } }).loadFile('ui/index.html')\nnew URL('../x.js', import.meta.url)",
      'ui/index.html': "<script>window.require('from-page'); require('./util')</script>",
      'ui/util.js': "module.exports = 'UTIL_MARKER'",
      'node_modules/from-page/index.js': "module.exports = 'FROM_PAGE_MARKER'",
      'node_modules/loader/package.json': { name: 'loader', type: 'module', exports: './index.js', dependencies: { lazy: '1' } },
      'node_modules/loader/index.js': "const load = (id) => import(id)\nexport default () => load('lazy')\nglobalThis.x = load",
      'node_modules/lazy/package.json': { name: 'lazy', type: 'module', exports: './index.js' },
      'node_modules/lazy/index.js': "export const marker = 'LAZY_MARKER'",
    })
    const { main, renderer } = await buildApp()
    expect(renderer.includes('FROM_PAGE_MARKER'), 'FROM_PAGE_MARKER').toBe(true)
    expect(renderer.includes('UTIL_MARKER'), 'UTIL_MARKER').toBe(true)
    expect(renderer.includes('/ui/util.js'), '/ui/util.js').toBe(true)
    expect(main.includes('LAZY_MARKER'), 'LAZY_MARKER').toBe(true)
    expect(main.includes('file:///main.mjs'), 'file:///main.mjs').toBe(true)
  }, 60_000)
})

describe('source rewriting', () => {
  it("does not make a call of the line before a require() in code without semicolons", () => {
    const code = shared.rewriteBuiltinRequires("const path = require('path')\nrequire('events')")
    expect(vm.runInNewContext(`${code}\npath`, { require: (id) => ({ id }), Reflect })).toEqual({ id: 'path' })
  })

  it("keeps a module's own __dirname and inlines createRequire(import.meta.url)", () => {
    expect(shared.rewritePathGlobals('const __dirname = path.dirname(x)\nuse(__dirname)', '/src', '/src/a.js')).toBe('const __dirname = path.dirname(x)\nuse(__dirname)')
    const code = shared.inlineCreateRequire("import { createRequire } from 'node:module'\nconst require = createRequire(import.meta.url)\nconst a = require('./a.cjs')")
    expect(code).not.toContain('createRequire(import.meta.url)')
    expect(code).toContain("require('./a.cjs')")
  })
})

describe('page HTML', () => {
  it('puts the script first, whatever the page starts with', () => {
    expect(injectRendererScript('<!DOCTYPE html><html lang="en"><head x><title>', '/r.js')).toBe('<!DOCTYPE html><html lang="en"><head x><script src="/r.js"></script><title>')
    expect(injectRendererScript('<p>', '/r.js')).toBe('<script src="/r.js"></script><p>')
  })

  it("lets the runtime through the page's policy, and nothing else", () => {
    expect(allowRuntimeInPolicy("default-src 'none'; img-src 'self'")).toBe("default-src 'none'; img-src 'self'; connect-src ipc: http://ipc.localhost tauri-electron: http://tauri-electron.localhost")
    expect(allowRuntimeInPolicy("script-src 'none'", { ownScript: true })).toBe("script-src 'self'")
    const policy = allowRuntimeInPolicy("default-src 'none'; img-src 'self' file:; font-src data:", { fileUrls: true })
    expect(policy).toContain("img-src 'self' file: http://127.0.0.1:*")
    expect(policy).toContain('font-src data:;')
  })
})
