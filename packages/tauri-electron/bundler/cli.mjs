#!/usr/bin/env node
/**
 * The `tauri-electron` command, Electron's command line on Tauri:
 *
 *   tauri-electron .              run the app in this folder, like `electron .`
 *   tauri-electron build [path]   write the web side of a Tauri build (dist-tauri/)
 *
 * It runs what `electron .` runs: `package.json#main` as the app's own build
 * left it, and the pages and preloads that script names (see app-build.cjs).
 * Nothing is written to the project: the Rust shell, if the project has no
 * src-tauri/ of its own, is generated in node_modules/.tauri-electron/, and
 * compiled in a cache folder all apps share.
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prebuiltShell } from './shell.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE = path.resolve(here, '../../..')
const CREATE_APP = pathToFileURL(path.join(PACKAGE, 'scripts/create-app.mjs')).href

const HELP = `
Usage:
  tauri-electron [options] <path> [app arguments]   run an Electron app on Tauri, like "electron <path>"
  tauri-electron build [options] [path]             write the web side of a Tauri build

<path> is the app's folder (its package.json "main") or a main script. Build the
app first if "main" is build output: this runs the same files Electron would.

Options:
  --preload <file>    a preload script the main script does not name literally (repeatable)
  --pages <folder>    a folder of built HTML pages, likewise (repeatable)
  --features <list>   more Cargo features of tauri-plugin-electron, e.g. child-webviews,updater
  --out <folder>      build: where to write (default: dist-tauri)
  --packaged          app.isPackaged is true: the app's own pages, not its development server
  --port <number>     run: the local port the app's files are served on (default: 14200, or the next free one)
  --compile           compile the Rust side, not the prebuilt program (an app with a src-tauri/
                      of its own always does)
  -h, --help          this text

The same can be set in package.json, with replacements for npm packages (a file,
or false for one the app can do without):
  "tauri-electron": { "pages": ["out/renderer"], "replace": { "some-native-addon": false } }

Environment:
  ELECTRON_ENABLE_LOGGING=1   print the windows' console too, as Electron does
  CARGO_TARGET_DIR            where to compile (default: a folder in the user's cache)
  TAURI_ELECTRON_SHELL        a program to use as the prebuilt one
  TAURI_ELECTRON_MIRROR       where to download it from (default: this project's GitHub releases)
`.trim()

const LIBRARIES = `
tauri-electron: the program did not start. If a library is missing above, install the system's webview:
  Debian, Ubuntu   sudo apt install libwebkit2gtk-4.1-0 libayatana-appindicator3-1 libxdo3
  Fedora           sudo dnf install webkit2gtk4.1 libappindicator-gtk3 libxdo
  Arch             sudo pacman -S webkit2gtk-4.1 libappindicator-gtk3 xdotool
or compile it for this system with --compile.`.trim()

function fail(message) {
  console.error(`tauri-electron: ${message}`)
  process.exit(1)
}

const buildFailed = (error) => fail(String(error?.message ?? error).replace(/^tauri-electron: /, ''))

export function parseArgs(argv) {
  const options = { command: 'run', preload: [], pages: [], features: [], appArgs: [], path: null }
  const rest = [...argv]
  if (rest[0] === 'build') options.command = rest.shift()
  while (rest.length) {
    const arg = rest.shift()
    const value = () => rest.shift() ?? fail(`${arg} needs a value`)
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--preload') options.preload.push(value())
    else if (arg === '--pages') options.pages.push(value())
    else if (arg === '--features') options.features.push(...value().split(/[\s,]+/).filter(Boolean))
    else if (arg === '--out') options.out = value()
    else if (arg === '--packaged') options.packaged = true
    else if (arg === '--compile') options.compile = true
    else if (arg === '--port') options.port = Number(value())
    else if (!options.path && !arg.startsWith('-')) {
      options.path = arg
      // Everything after the path is the app's, as with `electron . --flag`.
      if (options.command === 'run') options.appArgs = rest.splice(0)
    } else if (options.command === 'run') options.appArgs.push(arg)
    else fail(`unknown option ${arg}`)
  }
  return options
}

/** The app's folder and, for `tauri-electron main.js`, its main script. */
function locate(target) {
  const full = path.resolve(target ?? '.')
  const stat = fs.statSync(full, { throwIfNoEntry: false })
  if (!stat) fail(`${full} does not exist`)
  if (stat.isDirectory()) return { root: full }
  let root = path.dirname(full)
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      root = dir
      break
    }
    if (path.dirname(dir) === dir) break
  }
  return { root, main: path.relative(root, full) }
}

async function buildWeb({ root, main, preload, pages, packaged }, extra) {
  const { build } = await import('vite')
  const { electronBuild } = await import('../vite.js')
  const config = electronBuild({ root, main, packaged, ...(preload.length ? { preload } : {}), ...(pages.length ? { pages } : {}), ...extra })()
  await build({ configFile: false, ...config })
}

// --- the Rust shell ---------------------------------------------------------------------------

/** Cargo features the app needs beyond the template's, from its dependencies and its main script. */
export function detectFeatures(root, code, pages = '') {
  const features = new Set()
  let pkg = {}
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  } catch {
    /* a bare script */
  }
  const deps = { ...pkg.optionalDependencies, ...pkg.dependencies, ...pkg.devDependencies }
  if (deps.keytar) features.add('keytar')
  if (deps['better-sqlite3'] || deps.sqlite3) features.add('sqlite')
  if (deps['node-pty']) features.add('pty')
  if (/\brequestSingleInstanceLock\s*\(/.test(code)) features.add('single-instance')
  if (/\bnew\s+(?:[\w$]+\.)*(?:WebContentsView|BrowserView)\b|\bwebviewTag\s*:\s*(?:true|!0)/.test(code)) features.add('child-webviews')
  // Pages that show files of the user, as pages Electron loads from file:// can.
  if (/\bfile:\/\/|\bpathToFileURL\b/.test(pages)) features.add('file-urls')
  return [...features].sort()
}

function cacheDir() {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData/Local'), 'tauri-electron')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Caches/tauri-electron')
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'tauri-electron')
}

/** The app's name, version and identifier, from its package.json. */
async function identity(root) {
  const { toPackageName, toIdentifier } = await import(CREATE_APP)
  let pkg = {}
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  } catch {
    /* a bare script */
  }
  const name = toPackageName(pkg.name ?? path.basename(root)).replace(/[^a-z0-9_-]/g, '-').replace(/^(\d)/, 'app-$1')
  const version = /^\d+\.\d+\.\d+/.exec(pkg.version ?? '')?.[0] ?? '0.0.0'
  return { name, productName: pkg.productName ?? pkg.build?.productName ?? name, identifier: identifierOf(pkg, toIdentifier(name)), version }
}

/** A src-tauri/ for an app that has none, to compile. */
async function generatedShell(workDir, app, { schemes, features }) {
  const { writeTauriShell } = await import(CREATE_APP)
  const settings = { ...app, features, local: PACKAGE }
  const dir = path.join(workDir, 'src-tauri')
  // Rewritten only when something in it changes: Cargo rebuilds by file times.
  const stamp = crypto.createHash('sha256').update(JSON.stringify(settings)).digest('hex')
  const stampFile = path.join(workDir, 'shell.json')
  const current = fs.existsSync(stampFile) ? fs.readFileSync(stampFile, 'utf8') : ''
  if (current !== stamp || !fs.existsSync(path.join(dir, 'Cargo.toml'))) {
    writeTauriShell(workDir, settings)
    // The versions this package is tested with.
    const lock = path.join(PACKAGE, 'Cargo.lock')
    if (fs.existsSync(lock)) fs.copyFileSync(lock, path.join(dir, 'Cargo.lock'))
    fs.writeFileSync(stampFile, stamp)
  }
  // build.rs reads the file.
  writeIfChanged(path.join(dir, 'electron-schemes.json'), JSON.stringify(schemes) + '\n')
  return { dir, generated: true }
}

/** The program that runs the app, and what it needs in its environment. */
async function shellProgram(root, workDir, { port, features, compile }) {
  const own = path.join(root, 'src-tauri')
  if (fs.existsSync(path.join(own, 'Cargo.toml'))) return { program: await cargoBuild({ dir: own, generated: false }, { port, features }) }
  const app = await identity(root)
  // The schemes the app handles, found in its sources.
  const { default: shared } = await import('./shared.cjs')
  const schemes = shared.collectSchemes(root)
  if (!compile) {
    const { program, reason } = await prebuiltShell(cacheDir(), { features })
    if (program) return { program, prebuilt: true, env: { TAURI_ELECTRON_SHELL_APP: JSON.stringify({ ...app, devUrl: `http://localhost:${port}`, schemes, features }) } }
    console.log(`tauri-electron: ${reason}; compiling it instead (needs Rust; a few minutes the first time)`)
  }
  return { program: await cargoBuild(await generatedShell(workDir, app, { schemes, features }), { port, features }) }
}

const identifierOf = (pkg, fallback) => (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(pkg.build?.appId ?? '') ? pkg.build.appId : fallback)

/** `cargo build`, with the page address compiled in; resolves to the program's path. */
function cargoBuild(shell, { port, features }) {
  const args = ['build', '--manifest-path', path.join(shell.dir, 'Cargo.toml'), '--message-format', 'json-render-diagnostics']
  if (!shell.generated && features.length) args.push('--features', features.map((f) => `tauri-plugin-electron/${f}`).join(','))
  const config = { build: { devUrl: `http://localhost:${port}`, beforeDevCommand: null } }
  const env = { CARGO_TARGET_DIR: path.join(cacheDir(), 'target'), ...process.env, TAURI_CONFIG: JSON.stringify(config) }
  return new Promise((resolve) => {
    const cargo = spawn('cargo', args, { cwd: shell.dir, env, stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    cargo.stdout.on('data', (chunk) => (out += chunk))
    cargo.on('error', (error) =>
      fail(error.code === 'ENOENT' ? 'Rust is not installed (no `cargo`). See https://v2.tauri.app/start/prerequisites/' : String(error)),
    )
    cargo.on('close', (code) => {
      if (code !== 0) fail(`cargo build failed (${code}). If a system library is missing, see https://v2.tauri.app/start/prerequisites/`)
      const programs = out
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line))
        .filter((message) => message.reason === 'compiler-artifact' && message.executable)
      resolve(programs.at(-1)?.executable ?? fail('cargo build produced no program'))
    })
  })
}

// --- serving the app ---------------------------------------------------------------------------

/**
 * Serves `dir` at the root of a local origin, then the project's own files (pages may
 * link `../assets/logo.png` or `../node_modules/…`), and prints what the pages log.
 */
async function serve(dir, root, wanted) {
  const { printConsole } = await import('../vite.js')
  const { mimeType } = await import('../src/internal/mime.js')
  const { default: shared } = await import('./shared.cjs')
  const server = http.createServer((req, res) => {
    // Other names for this address are someone else's page asking (DNS rebinding).
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '')) return res.writeHead(403).end()
    const { pathname } = new URL(req.url, 'http://localhost')
    if (pathname === shared.LOG_ENDPOINT) return printConsole(req, res)
    let name
    try {
      name = path.normalize(decodeURIComponent(pathname))
    } catch {
      return res.writeHead(400).end()
    }
    const lookup = (base) => {
      const file = path.join(base, name)
      if (file !== base && !file.startsWith(base + path.sep)) return null
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      if (stat?.isDirectory()) return name.endsWith(path.sep) && fs.existsSync(path.join(file, 'index.html')) ? path.join(file, 'index.html') : null
      return stat ? file : null
    }
    const hidden = name.split(path.sep).some((part) => part.startsWith('.'))
    const file = lookup(dir) ?? (hidden ? null : lookup(root))
    if (!file) return res.writeHead(404).end()
    const stat = fs.statSync(file)
    res.writeHead(200, { 'Content-Type': mimeType(file), 'Content-Length': stat.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(file).pipe(res)
  })
  for (let port = wanted ?? 14200; ; port++) {
    const listening = await new Promise((resolve, reject) => {
      server.once('error', (error) => (error.code === 'EADDRINUSE' && wanted === undefined ? resolve(false) : reject(error)))
      server.listen(port, 'localhost', () => resolve(true))
    })
    if (listening) return { server, port }
  }
}

async function run(options) {
  const { root, main } = locate(options.path)
  const workDir = path.join(root, 'node_modules/.tauri-electron')
  const web = path.join(workDir, 'web')
  fs.mkdirSync(workDir, { recursive: true })
  const { default: appBuild } = await import('./app-build.cjs')
  const settings = appBuild.projectSettings(root)
  let found
  try {
    found = appBuild.findAppBuild(root, { main: main ?? settings.main })
  } catch (error) {
    fail(error.message.replace(/^tauri-electron: /, ''))
  }
  const features = [...new Set([...detectFeatures(root, appBuild.mainCode(root, found.main), appBuild.pagesCode(root, found)), ...(settings.features ?? []), ...options.features])]
  await buildWeb({ root, main, ...options }, { outDir: web, live: true, rendererConsole: Boolean(process.env.ELECTRON_ENABLE_LOGGING) }).catch(buildFailed)
  const { server, port } = await serve(web, root, options.port)
  const { program, env, prebuilt } = await shellProgram(root, workDir, { port, features, compile: options.compile })
  const app = spawn(program, options.appArgs, { cwd: process.cwd(), stdio: 'inherit', env: { ...process.env, ...env } })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.kill(signal))
  app.on('error', (error) => fail(String(error)))
  app.on('exit', (code, signal) => {
    server.close()
    server.closeAllConnections?.()
    if (prebuilt && code === 127) console.error(LIBRARIES)
    process.exit(signal ? 1 : code ?? 0)
  })
}

function writeIfChanged(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return
  fs.writeFileSync(file, text)
}

const isMain = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

export async function main(argv) {
  const options = parseArgs(argv)
  if (options.help || (options.command === 'run' && !options.path)) console.log(HELP)
  else if (options.command === 'build') {
    const { root, main } = locate(options.path)
    await buildWeb({ root, main, ...options }, { outDir: options.out ?? 'dist-tauri' }).catch(buildFailed)
  } else await run(options)
}

// Not awaited: main() imports create-app.mjs, which imports this module, and that
// import would wait for a top-level await here forever.
if (isMain) main(process.argv.slice(2)).catch(buildFailed)
