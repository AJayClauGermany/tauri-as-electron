/**
 * `require()` for CommonJS Electron code.
 *
 * Most Electron main-process and preload scripts are written as
 * `const { app, BrowserWindow } = require('electron')`. Vite leaves those
 * calls alone (it only follows `import`), so the Vite plugin loads this
 * module first on every page: it installs a global `require` that serves the
 * modules a webview can provide and explains the ones it cannot.
 *
 * The main-process page also gets `module` / `exports`, so a main script
 * ending in `module.exports = …` does not throw.
 */
import * as electron from './index.js'
import * as nodePath from './path.js'
import * as nodeEvents from './events.js'
import * as nodeUrl from './url.js'
import processShim from './process.js'
import * as remoteRenderer from './remote/renderer.js'
import * as remoteMain from './remote/main.js'
import keytar from './native/keytar.js'
import BetterSqlite3 from './native/better-sqlite3.js'
import sqlite3 from './native/sqlite3.js'
import nodePty from './native/node-pty.js'
import { NotImplementedError, warnOnce } from './internal/runtime.js'

/** npm packages with native code, on tauri-plugin-electron's keytar / sqlite / pty features. */
const NATIVE_MODULES = { keytar, 'better-sqlite3': BetterSqlite3, sqlite3, 'node-pty': nodePty }

const ELECTRON_IDS = new Set(['electron', 'electron/main', 'electron/renderer', 'electron/common'])

/**
 * Built-ins tauri-electron implements, registered on the main page only
 * (./node/index.js), with the Cargo feature the native ones need.
 */
const MAIN_ONLY = {
  fs: 'node-fs',
  'fs/promises': 'node-fs',
  'original-fs': 'node-fs',
  os: 'node-os',
  child_process: 'node-child-process',
  buffer: null,
  util: null,
  'util/types': null,
  sys: null,
  stream: null,
  'stream/promises': null,
  string_decoder: null,
  crypto: null,
  http: null,
  https: null,
  assert: null,
  'assert/strict': null,
  querystring: null,
  punycode: null,
  timers: null,
  'timers/promises': null,
  perf_hooks: null,
  'stream/web': null,
  'stream/consumers': null,
  zlib: null,
  constants: null,
  console: null,
  module: null,
  readline: null,
  'readline/promises': null,
  async_hooks: null,
  diagnostics_channel: null,
  tty: null,
  domain: null,
  net: 'node-net',
  dgram: 'node-net',
  dns: 'node-net',
  'dns/promises': 'node-net',
  tls: 'node-tls',
  vm: null,
  worker_threads: null,
  v8: null,
  cluster: null,
  inspector: null,
  'inspector/promises': null,
}

/** Node built-ins that cannot exist in a webview, with the nearest replacement. */
export const NODE_BUILTINS = {
  ...Object.fromEntries(Object.keys(MAIN_ONLY).map((name) => [name, null])),
  http2: 'net.fetch / https (HTTP/2 is negotiated there), or a Rust command',
}

function unavailable(api, name, replacement) {
  if (name in MAIN_ONLY) {
    const feature = MAIN_ONLY[name] ? ` (tauri-plugin-electron's "${MAIN_ONLY[name]}" feature)` : ''
    return new NotImplementedError(api, {
      reason: 'unsupported',
      hint: `Node ${name} is available in the main process${feature} and in windows created with nodeIntegration: true or sandbox: false (when the bundler plugin's rendererNode option includes the Node layer): reach it from sandboxed renderer windows over ipcMain.handle, as in Electron.`,
    })
  }
  return new NotImplementedError(api, {
    reason: 'unsupported',
    hint: `Node.js built-ins are not available: Electron's main process is a webview here. Use ${replacement}.`,
  })
}

/**
 * What `require('fs')` / `import fs from 'fs'` evaluate to: an object whose
 * members throw the explanation when *called*, so loading a module that
 * imports `fs` succeeds and the error appears where the Node API is used.
 * (Production builds turn `require()` into imports, so throwing at the
 * `require()` call would behave differently in dev and in a build.)
 */
export function nodeBuiltin(name) {
  const replacement = NODE_BUILTINS[name] ?? 'a Tauri plugin or a Rust command'
  const fail = (api) => {
    throw unavailable(api, name, replacement)
  }
  const target = function nodeBuiltinStub() {}
  const proxy = new Proxy(target, {
    get(t, prop) {
      if (typeof prop === 'symbol' || prop in t || prop === 'then' || prop === '__esModule') return t[prop]
      if (prop === 'default') return proxy
      return function unavailableMember() {
        fail(`${name}.${String(prop)}`)
      }
    },
    apply: () => fail(`${name}()`),
    construct: () => fail(`new ${name}()`),
  })
  return proxy
}

/**
 * What a dependency with a native addon evaluates to when loading it failed
 * (the bundler plugin wraps such packages): in Electron the import would work,
 * so it does here too, and using it throws, naming the package.
 */
export function unavailableAddon(name, error) {
  warnOnce(`addon:${name}`, `"${name}" is a native Node.js addon, which cannot load in a webview. The app runs without it; calling it throws.`)
  const fail = (api) => {
    throw Object.assign(new NotImplementedError(api, { reason: 'unsupported', hint: `"${name}" is a native Node.js addon` }), { cause: error })
  }
  const member = (api) => {
    const target = function unavailableAddonStub() {}
    const proxy = new Proxy(target, {
      get(t, prop) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === '__esModule' || prop === 'prototype') return t[prop]
        return prop === 'default' ? proxy : member(`${api}.${prop}`)
      },
      // Bundlers copy a CommonJS module's own properties and keep its prototype: names it does not list are found here.
      getPrototypeOf: () => proxy,
      apply: () => fail(`${api}()`),
      construct: () => fail(`new ${api}()`),
    })
    return proxy
  }
  return member(name)
}

/**
 * A package the app is told to do without (`"replace": { "x": false }`): whatever
 * is called on it does nothing and returns undefined; each call warns once.
 */
export function disabledPackage(name) {
  const member = (api) => {
    const target = function disabledPackageStub() {}
    const call = () => warnOnce(`disabled:${api}`, `${api}(): "${name}" is turned off for Tauri; the call does nothing.`)
    const proxy = new Proxy(target, {
      get: (t, prop) => (typeof prop === 'symbol' || prop === 'then' || prop === '__esModule' || prop === 'prototype' ? t[prop] : prop === 'default' ? proxy : member(`${api}.${prop}`)),
      getPrototypeOf: () => proxy,
      apply: call,
      construct: () => (call(), {}),
    })
    return proxy
  }
  return member(name)
}

/**
 * Node built-ins implemented by tauri-electron that are too large to load in
 * every page: the main page registers them (./node/index.js), and require()
 * serves them from here.
 */
const registered = new Map()

export function registerNodeModule(name, exports) {
  registered.set(name, exports)
}

/**
 * What the pages of a built app `require()` themselves (nodeIntegration windows),
 * bundled into the renderer script: packages by name, project files by path.
 * Each is a function, called when the page asks.
 */
const appModules = new Map()

export function registerAppModules(modules) {
  for (const [name, load] of Object.entries(modules)) appModules.set(name, load)
}

function appModule(name) {
  if (appModules.size === 0) return null
  if (!/^\.{0,2}\//.test(name)) return appModules.get(name)
  // Relative to the page, as in Electron.
  const file = decodeURI(new URL(name, globalThis.location?.href ?? 'file:///').pathname)
  for (const suffix of ['', '.js', '.json', '.cjs', '/index.js']) if (appModules.has(file + suffix)) return appModules.get(file + suffix)
  return null
}

export function requireShim(id) {
  // `@electron/remote/main/index.js`, too.
  const name = String(id).replace(/^(@electron\/remote(?:\/(?:main|renderer))?)\/index(?:\.js)?$/, '$1')
  if (ELECTRON_IDS.has(name)) return electron
  if (name === '@electron/remote' || name === '@electron/remote/renderer') return remoteRenderer
  if (name === '@electron/remote/main') return remoteMain
  if (Object.hasOwn(NATIVE_MODULES, name)) return NATIVE_MODULES[name]
  const bare = name.replace(/^node:/, '')
  if (registered.has(bare)) return registered.get(bare)
  if (bare === 'path') return nodePath
  if (bare === 'path/posix') return nodePath.posix
  if (bare === 'path/win32') return nodePath.win32
  if (bare === 'process') return processShim
  if (bare === 'events') return nodeEvents.default
  if (bare === 'url') return nodeUrl
  if (bare in NODE_BUILTINS) return nodeBuiltin(bare)
  const load = appModule(name)
  if (load) return load()
  throw new NotImplementedError(`require('${name}')`, {
    reason: 'unsupported',
    hint: `tauri-electron provides require() only for electron, @electron/remote, keytar, better-sqlite3, sqlite3, node-pty and the Node built-ins it shims (path, process, events, url, and in the main process ws and ${Object.keys(MAIN_ONLY).join(', ')}). Use import for other modules (Vite bundles them).`,
  })
}

requireShim.resolve = (id) => String(id)
requireShim.cache = {}
requireShim.main = undefined

/**
 * Install `require` unless a bundler already did. With `moduleGlobals`, also
 * `module` and `exports`, so a main script ending in `module.exports = …`
 * does not throw. Only the main-process page gets those: in renderer pages a
 * global `module` would make UMD bundles (jQuery, …) skip `window.X`.
 */
export function installRequire({ moduleGlobals = false } = {}) {
  const g = globalThis
  if (typeof g.require !== 'function') g.require = requireShim
  if (moduleGlobals && typeof g.module === 'undefined') {
    const module = { exports: {}, id: '.', filename: '', loaded: false, children: [], paths: [] }
    g.module = module
    g.exports = module.exports
  }
  return g.require
}

/**
 * `import(name)` with a name only known at run time: `modules` are those the bundler
 * found named in the same file (runtimeImports() in vite.js).
 */
export async function importModule(id, modules = {}) {
  const name = String(id)
  if (Object.hasOwn(modules, name)) return modules[name]()
  if (/^(?:\.{0,2}\/|[a-z][\w+.-]*:\/\/)/i.test(name)) return import(/* @vite-ignore */ /* webpackIgnore: true */ name)
  const exports = requireShim(name)
  return exports?.__esModule ? exports : { ...exports, default: exports?.default ?? exports }
}
globalThis.__TAURI_ELECTRON_IMPORT__ = importModule

installRequire()

export default requireShim
