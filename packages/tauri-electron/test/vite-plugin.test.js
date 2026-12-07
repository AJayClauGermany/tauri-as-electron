import { describe, expect, it, vi } from 'vitest'
import tauriElectron, { rewritePathGlobals, moduleScripts, commonjsForDev, NODE_BUILTINS } from '../vite.js'

describe('rewritePathGlobals', () => {
  const rewrite = (code) => rewritePathGlobals(code, '/src', '/src/main.js')

  it('rewrites identifiers and import.meta properties', () => {
    expect(rewrite("path.join(__dirname, 'a.html')")).toBe(`path.join("/src", 'a.html')`)
    expect(rewrite('const f = __filename')).toBe('const f = "/src/main.js"')
    expect(rewrite('import.meta.dirname + import.meta.filename')).toBe('"/src" + "/src/main.js"')
    expect(rewrite('`${__dirname}/x`')).toBe('`${"/src"}/x`')
    expect(rewrite('path.dirname(fileURLToPath(import.meta.url))')).toBe('path.dirname("/src/main.js")')
    expect(rewrite('new URL("./x", import.meta.url)')).toBe('new URL("./x", import.meta.url)')
    expect(rewrite("loadURL(`file://${path.resolve(__dirname, '../r/', 'a.html')}`) // __dirname")).toBe(
      "loadURL(`file://${path.resolve(\"/src\", '../r/', 'a.html')}`) // __dirname",
    )
  })

  it('leaves strings, comments and member accesses alone', () => {
    const code = `const a = "path.join(__dirname)"; // __dirname\nconst b = 'import.meta.dirname'; /* __filename */ obj.__dirname`
    expect(rewrite(code)).toBe(code)
  })
})

describe('moduleScripts', () => {
  it('gives classic external scripts type="module"', () => {
    expect(moduleScripts('<script src="./renderer.js"></script>')).toBe('<script type="module" src="./renderer.js"></script>')
    expect(moduleScripts(`<script type="text/javascript" src='a.js'></script>`)).toBe(`<script type="module" src='a.js'></script>`)
    expect(moduleScripts('<SCRIPT defer src=a.js></SCRIPT>')).toBe('<script type="module" defer src=a.js></SCRIPT>')
  })

  it('leaves module, nomodule, inline and data scripts alone', () => {
    for (const html of [
      '<script type="module" src="a.js"></script>',
      '<script nomodule src="a.js"></script>',
      '<script>inline()</script>',
      '<script type="application/json" src="x.json"></script>',
      '<script type="importmap">{}</script>',
    ]) {
      expect(moduleScripts(html)).toBe(html)
    }
  })

  it('leaves scripts that do not exist classic, so the build does not fail (as Electron only logs a 404)', () => {
    const exists = (src) => src === './renderer.js' || src === '/main.js'
    expect(moduleScripts('<script src="./renderer.js"></script><script src="./missing.js"></script>', exists)).toBe(
      '<script type="module" src="./renderer.js"></script><script src="./missing.js"></script>',
    )
    expect(moduleScripts('<script src="/main.js?v=1"></script>', exists)).toBe('<script type="module" src="/main.js?v=1"></script>')
    // Remote scripts are not looked up.
    expect(moduleScripts('<script src="https://cdn.example/x.js"></script>', exists)).toBe('<script type="module" src="https://cdn.example/x.js"></script>')
  })
})

/** Drive the plugin's hooks the way Vite does, without a Vite build. */
function plugin(options, { dev = false } = {}) {
  // rendererNode: 'auto' (and worker threads) would scan this package's own sources.
  const p = tauriElectron({ rendererNode: false, workers: false, ...options })
  p.config({})
  p.configResolved({ root: process.cwd(), command: dev ? 'serve' : 'build' })
  return p
}

describe('page injection', () => {
  const html = '<html><head></head><body><script src="renderer.js"></script></body></html>'

  it('loads require, the bootstrap and the preload(s) through one virtual module, in that order', () => {
    const p = plugin({ preload: ['src/preload.js', '/other/pre.js'] })
    // A page next to an existing renderer.js (scripts that do not exist stay classic).
    const { tags, html: out } = p.transformIndexHtml.handler(html.replace('renderer.js', 'vite.js'), { filename: `${process.cwd()}/index.html` })
    expect(tags).toEqual([{ tag: 'script', attrs: { type: 'module', src: 'virtual:tauri-electron/renderer' }, injectTo: 'head-prepend' }])
    expect(out).toContain('<script type="module" src="vite.js">')
    const resolved = p.resolveId('virtual:tauri-electron/renderer')
    expect(p.load(resolved).trim().split('\n')).toEqual([
      "import 'tauri-electron/require'",
      "import 'tauri-electron/renderer-bootstrap'",
      'import "/src/preload.js"',
      'import "/other/pre.js"',
    ])
  })

  it('serves virtual modules under /@id/ in dev and leaves other null-byte ids to Vite', () => {
    const p = plugin({ preload: 'src/preload.js' }, { dev: true })
    const { tags } = p.transformIndexHtml.handler(html, { filename: `${process.cwd()}/index.html` })
    expect(tags[0].attrs.src).toBe('/@id/__x00__virtual:tauri-electron/renderer')
    expect(p.load('\0vite/preload-helper.js')).toBeNull()
    expect(p.resolveId('\0vite/preload-helper.js')).toBeNull()
  })

  /** The main entry's lines, with the app-files description parsed. */
  const mainEntry = (p) => {
    const lines = p.load(p.resolveId('virtual:tauri-electron/main')).trim().split('\n')
    const prefix = 'globalThis.__TAURI_ELECTRON_APP__ = '
    expect(lines.at(-1).startsWith(prefix)).toBe(true)
    return { lines: lines.slice(0, -1), app: JSON.parse(lines.at(-1).slice(prefix.length)) }
  }

  it('gives the main page the Node built-ins, require() and, in dev, the console forwarder first', () => {
    const dev = plugin({}, { dev: true })
    const { tags } = dev.transformIndexHtml.handler(html, { filename: `${process.cwd()}/electron-main.html` })
    expect(tags.map((t) => t.attrs.src)).toEqual(['/@id/__x00__virtual:tauri-electron/console', '/@id/__x00__virtual:tauri-electron/main'])
    expect(dev.load(dev.resolveId('virtual:tauri-electron/console'))).toContain('__tauri-electron/log')
    const { lines, app } = mainEntry(dev)
    expect(lines).toEqual([
      "import 'tauri-electron/inspect'",
      "import 'tauri-electron/node'",
      "import { installRequire } from 'tauri-electron/require'",
      'installRequire({ moduleGlobals: true })',
      "import { applyAppVersions } from 'tauri-electron/process'",
      'applyAppVersions({})',
    ])
    // fs maps /<top-level entry>/… to the project folder in dev.
    expect(app.root).toBe(process.cwd())
    expect(app.entries).toEqual(expect.arrayContaining(['package.json', 'src', 'test']))
    expect(app.entries.some((name) => name.startsWith('.'))).toBe(false)
    expect(mainEntry(plugin({})).app.root).toBeNull() // a build reads <resources>/app

    const build = plugin({})
    expect(build.transformIndexHtml.handler(html, { filename: `${process.cwd()}/electron-main.html` }).tags.map((t) => t.attrs.src)).toEqual([
      'virtual:tauri-electron/main',
    ])
  })

  it('can be told not to touch scripts or provide require()', () => {
    const p = plugin({ require: false, moduleScripts: false })
    const { tags, html: out } = p.transformIndexHtml.handler(html, { filename: `${process.cwd()}/index.html` })
    expect(out).toBe(html)
    expect(p.load(p.resolveId('virtual:tauri-electron/renderer')).trim()).toBe("import 'tauri-electron/renderer-bootstrap'")
    expect(tags).toHaveLength(1)
    // The main page still gets fs & co. and the Buffer global, without require().
    const main = p.transformIndexHtml.handler(html, { filename: `${process.cwd()}/electron-main.html` }).tags
    expect(main.map((t) => t.attrs.src)).toEqual(['virtual:tauri-electron/main'])
    expect(mainEntry(p).lines).toEqual(["import 'tauri-electron/inspect'", "import 'tauri-electron/node'", "import { applyAppVersions } from 'tauri-electron/process'", 'applyAppVersions({})'])
  })
})

describe('Node built-ins', () => {
  it('resolve to a stub module instead of failing the build', () => {
    const build = plugin({})
    const dev = plugin({}, { dev: true })
    for (const id of ['http2', 'node:http2', 'wasi', 'node:repl']) {
      const resolved = build.resolveId(id)
      expect(resolved).toContain(id.replace(/^node:/, ''))
      const stub = `nodeBuiltin(${JSON.stringify(id.replace(/^node:/, ''))})`
      expect(build.load(resolved)).toBe(`module.exports = require('tauri-electron/require').${stub}\n`)
      expect(dev.load(resolved)).toContain(`export default ${stub}`)
    }
    expect(NODE_BUILTINS).toContain('http2')
    // Shims now: aliased like the other built-ins, not stubbed.
    for (const id of ['v8', 'node:v8', 'cluster', 'inspector', 'node:inspector/promises']) {
      expect(NODE_BUILTINS).not.toContain(id.replace(/^node:/, ''))
      expect(build.resolveId(id)).toBeNull()
    }
    for (const id of ['child_process', 'zlib', 'assert', 'timers', 'net', 'dns/promises', 'tls', 'dgram', 'vm', 'worker_threads']) expect(NODE_BUILTINS).not.toContain(id)
  })

  it('leaves the shimmed built-ins to the aliases and unknown ids to Vite', () => {
    const p = plugin({})
    const shimmed = [
      'path', 'node:path', 'path/win32', 'process', 'node:events', 'url', 'fs', 'node:fs/promises', 'original-fs', 'buffer',
      'util', 'node:util/types', 'sys', 'stream', 'stream/promises', 'string_decoder', 'os', 'child_process', 'crypto', 'http', 'node:https',
      'net', 'node:tls', 'dgram', 'dns', 'node:dns/promises',
    ]
    for (const id of [...shimmed, 'electron', './local.js']) expect(p.resolveId(id), id).toBeNull()
    expect(plugin({ aliasPath: false }).resolveId('node:path')).not.toBeNull()
    const { resolve } = plugin({ preload: 'p.js' }).config({})
    const aliased = (id) => resolve.alias.find((a) => a.find.test(id))?.replacement
    expect(aliased('node:process')).toBe('tauri-electron/process')
    expect(aliased('events')).toBe('tauri-electron/events')
    expect(aliased('node:fs')).toBe('tauri-electron/fs')
    expect(aliased('fs/promises')).toBe('tauri-electron/fs/promises')
    expect(aliased('original-fs')).toBe('tauri-electron/fs')
    expect(aliased('node:buffer')).toBe('tauri-electron/buffer')
    expect(aliased('path/win32')).toBe('tauri-electron/path/win32')
    expect(aliased('node:child_process')).toBe('tauri-electron/child_process')
    expect(aliased('sys')).toBe('tauri-electron/util')
    expect(aliased('string_decoder/')).toBeUndefined() // how readable-stream reaches the npm package
    expect(aliased('buffer/index.js')).toBeUndefined() // how buffer.js reaches the npm package
    expect(aliased('node:url')).toBe('tauri-electron/url')
    expect(aliased('electron/renderer')).toBe('tauri-electron')
    // The `ws` package (bundlers would pick its browser build, a stub that throws); only the bare id.
    expect(aliased('ws')).toBe('tauri-electron/ws')
    expect(aliased('ws/lib/websocket.js')).toBeUndefined()
  })
})

describe('app files for fs', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { stageAppFiles, appFilesConfig } = (await import('../bundler/shared.cjs')).default

  function project(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tauri-electron-stage-'))
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), content)
    }
    return root
  }
  const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort() : [])

  it('stages data files in Electron\'s resources/app layout, not sources or dependencies', () => {
    const root = project({
      'src-tauri/electron-resources/.gitignore': '*',
      'src/main.js': '', 'src/data.json': '{}', 'src/styles.css': '', 'assets/logo.png': 'png', 'package.json': '{}',
      'package-lock.json': '{}', 'index.html': '', 'node_modules/x/index.js': '', 'dist/out.js': '', '.env': 'secret',
      'src/.hidden': '', 'tmp/cache.bin': 'x',
    })
    expect(stageAppFiles(root, { exclude: ['dist'] })).toBe(4)
    expect(listing(path.join(root, 'src-tauri/electron-resources/app'))).toEqual(['assets/logo.png', 'package.json', 'src/data.json', 'tmp/cache.bin'].map((f) => f.split('/').join(path.sep)))
    // Restaged from scratch each build; an explicit list stages exactly that.
    expect(stageAppFiles(root, { resources: ['assets', 'src/main.js'] })).toBe(2)
    expect(listing(path.join(root, 'src-tauri/electron-resources/app'))).toEqual(['assets/logo.png', 'src/main.js'].map((f) => f.split('/').join(path.sep)))
    expect(stageAppFiles(root, { resources: false })).toBeNull()
    // The fs mapping: top-level entries, minus dot-files, src-tauri and real system folders.
    expect(appFilesConfig(root, { dev: false })).toEqual({ root: null, entries: ['assets', 'dist', 'index.html', 'node_modules', 'package-lock.json', 'package.json', 'src'] })
  })

  it('does nothing for an app that has not opted in', () => {
    const root = project({ 'src/data.json': '{}', 'src-tauri/tauri.conf.json': '{}' })
    expect(stageAppFiles(root)).toBeNull()
    expect(fs.existsSync(path.join(root, 'src-tauri/electron-resources'))).toBe(false)
  })
})

describe('commonjsForDev', () => {
  const resolvable = (ids) => (id) => ids.includes(id)
  /** Evaluate rewritten code as an ES module would run it, with imports supplied by `modules`. */
  const run = (code, modules = {}) => {
    const imports = []
    const body = code.replace(/import \* as (\w+) from ("[^"]+");/g, (_, local, id) => {
      imports.push([local, modules[JSON.parse(id)]])
      return ''
    })
    const exported = {}
    const withExports = body
      .replace(/export default (\w+);/g, (_, v) => `__out.default = ${v};`)
      .replace(/export \{ (\w+) as '([^']+)' \};/g, (_, v, n) => `__out[${JSON.stringify(n)}] = ${v};`)
      .replace(/export \{ (\w+) as (\w+) \};/g, (_, v, n) => `__out.${n} = ${v};`)
    // eslint-disable-next-line no-new-func
    new Function('__out', 'require', ...imports.map(([l]) => l), withExports)(exported, () => 'runtime', ...imports.map(([, m]) => m))
    return exported
  }

  it('leaves code without CommonJS alone', async () => {
    expect(await commonjsForDev(`import { app } from 'electron'\napp.whenReady()`, () => true)).toBeNull()
    expect(await commonjsForDev(`const { app } = require('electron'); const p = require('node:path'); require('fs')`, () => true)).toBeNull()
  })

  it('hoists static requires of project files and packages to imports, on the first line', async () => {
    const out = await commonjsForDev(`const { app } = require('electron')\nconst menu = require('./menu')\nif (require('electron-squirrel-startup')) app.quit()`, resolvable(['./menu', 'electron-squirrel-startup']))
    expect(out.split('\n')).toHaveLength(3)
    expect(out).toContain(`import * as __tauriElectronCjs0 from "./menu";`)
    expect(out).toContain(`import * as __tauriElectronCjs1 from "electron-squirrel-startup";`)
    expect(out).toContain(`const { app } = require('electron')`)
    expect(out).toContain('if (__tauriElectronRequire(__tauriElectronCjs1)) app.quit()')
  })

  it("gives require()'s result: module.exports of CommonJS, the namespace of ES modules", async () => {
    const code = `const a = require('a'); const b = require('b'); const c = require('c'); const d = require('d'); module.exports = { a, b, c, d }`
    const esm = Object.defineProperty({ x: 1 }, Symbol.toStringTag, { value: 'Module' })
    const converted = Object.defineProperty({ default: 'ignored', 'module.exports': false }, Symbol.toStringTag, { value: 'Module' })
    const out = run(await commonjsForDev(code, () => true), {
      a: { default: false }, // Vite's pre-bundled `module.exports = false` (electron-squirrel-startup)
      b: { __esModule: true, default: 1, y: 2 }, // a CommonJS module that sets __esModule
      c: esm,
      d: converted, // a project file this transform turned into an ES module
    })
    expect(out.default).toEqual({ a: false, b: { __esModule: true, default: 1, y: 2 }, c: esm, d: false })
  })

  it('gives a required JSON file its parsed value', async () => {
    const out = await commonjsForDev(`const config = require('./config.json'); module.exports = config.name`, () => true)
    expect(out).toContain(`import __tauriElectronCjs0 from "./config.json";`)
    expect(out).not.toContain('__tauriElectronRequire')
  })

  it('leaves requires that do not resolve to the runtime require (optional dependencies)', async () => {
    const out = await commonjsForDev(`let x; try { x = require('optional') } catch {} module.exports = x`, () => false)
    expect(run(out).default).toBe('runtime')
  })

  it('turns files that assign module.exports / exports.x into ES modules', async () => {
    const out = await commonjsForDev(`'use strict'\nfunction build() { return 1 }\nexports.build = build\nexports.other = 2`, () => true)
    expect(out.split('\n')[1]).toBe('function build() { return 1 }')
    const mod = run(out)
    expect(mod.default).toEqual({ build: expect.any(Function), other: 2 })
    expect(mod['module.exports']).toBe(mod.default)
    expect(mod.build()).toBe(1)
    expect(mod.other).toBe(2)
  })

  it('does not wrap ES modules or mention requires in strings and comments', async () => {
    expect(await commonjsForDev(`export const x = 1\n// module.exports = x\nconsole.log("require('./a')")`, () => true)).toBeNull()
    expect(await commonjsForDev(`import x from 'y'\nmodule.exports = x`, () => true)).toBeNull()
    expect(await commonjsForDev(`import fs = require('fs')\nimport y = require('./y')`, () => true)).toBeNull()
  })
})

describe('per-window preloads (E19)', () => {
  it('wraps a preload so that it runs only in the windows that name it', async () => {
    const { gatePreload } = await import('../bundler/preload-gate.js')
    const code = "import { contextBridge } from 'electron'\nimport './side.js';\nconst x = 1\nfunction f() { return x }\ncontextBridge.exposeInMainWorld('api', { f })\n"
    const out = await gatePreload(code, 'src/preloadMain.js', ['src/preloadMain.js', 'src/preloadSecondary.js'])
    const lines = out.split('\n')
    expect(lines[0]).toBe("import { contextBridge } from 'electron';")
    expect(lines[1]).toBe("import './side.js';")
    expect(lines[2]).toBe('if (globalThis.__TAURI_ELECTRON_PRELOAD_RUNS__?.("src/preloadMain.js", ["src/preloadMain.js","src/preloadSecondary.js"]) !== false) {')
    expect(out).toContain("contextBridge.exposeInMainWorld('api', { f })")
    // Runs: no import left in the block.
    expect(out.slice(out.indexOf('!== false) {'))).not.toMatch(/^import /m)
    // A preload with exports is left alone.
    expect(await gatePreload('export const a = 1', 'p.js', ['p.js'])).toBeNull()
  })

  it('transforms the configured preloads, TypeScript included, and nothing else', async () => {
    const p = plugin({ preload: ['test/fixtures/preload-gate.ts'] })
    const file = `${process.cwd()}/test/fixtures/preload-gate.ts`
    const out = await p.transform("import { ipcRenderer } from 'electron'\nconst n: number = 2\ndeclare global { interface Window { n: number } }\nipcRenderer.send('n', n)\n", file)
    expect(out.code).toMatch(/^import \{ ipcRenderer \} from .electron.;/)
    expect(out.code).toContain('__TAURI_ELECTRON_PRELOAD_RUNS__?.("test/fixtures/preload-gate.ts"')
    expect(out.code).not.toContain(': number')
    expect(await p.transform('const a = 1\n', `${process.cwd()}/test/fixtures/other.js`)).toBeNull()
    const off = plugin({ preload: ['test/fixtures/preload-gate.ts'], perWindowPreloads: false })
    expect(await off.transform('const a = 1\n', file)).toBeNull()
  })
})

describe('preload-gate (renderer)', () => {
  it('matches the main process path against the bundled preloads', async () => {
    const { preloadRuns } = await import('../src/renderer/preload-gate.js')
    const all = ['src/preloadMain.js', 'src/preloadSecondary.js']
    const config = (preloads) => ({ preloads })
    expect(preloadRuns('src/preloadMain.js', all, null)).toBe(true)
    expect(preloadRuns('src/preloadMain.js', all, config(['/src/preloadMain.js']))).toBe(true)
    expect(preloadRuns('src/preloadSecondary.js', all, config(['/src/preloadMain.js']))).toBe(false)
    // Built name next to the main script (Forge: .vite/build/preload.js for src/preload.ts).
    expect(preloadRuns('src/preload.ts', ['src/preload.ts'], config(['/app/.vite/build/preload.js']))).toBe(true)
    expect(preloadRuns('src/preloadMain.js', all, config([]))).toBe(false)
    // Unknown: all of them, with a warning.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(preloadRuns('src/preloadMain.js', all, config(['/elsewhere/unknown.js']))).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})
