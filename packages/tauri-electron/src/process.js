/**
 * The `process` global for code written for Electron's main process (and,
 * with fewer members filled in, its renderers).
 *
 * The most common use by far is `process.platform === 'darwin'` in the
 * `window-all-closed` handler. `@tauri-apps/plugin-os` exposes the platform
 * synchronously (it is injected by the plugin's init script), so these values
 * are available immediately.
 *
 * It is an EventEmitter like Node's: `'exit'`, `'warning'`, and
 * `'uncaughtException'` / `'unhandledRejection'` / `'uncaughtExceptionMonitor'`
 * fed from the page's `error` and `unhandledrejection` events once something
 * listens. `process.stdout` / `stderr` are writable; they print through the
 * console until the Node layer (./node/process-node.js) points them at the
 * app's real standard output, and adds what needs the operating system
 * (`kill`, `memoryUsage`, `cpuUsage`, `getuid`, `chdir`, `umask`).
 */
import { platform as osPlatform, arch as osArch, version as osVersion } from '@tauri-apps/plugin-os'
import { exit as processExit } from '@tauri-apps/plugin-process'
import { inTauri } from './internal/runtime.js'
import { EventEmitter } from './internal/emitter.js'

const PLATFORM_MAP = { macos: 'darwin', windows: 'win32', linux: 'linux', ios: 'ios', android: 'android' }
const ARCH_MAP = { x86_64: 'x64', x86: 'ia32', aarch64: 'arm64', arm: 'arm', riscv64: 'riscv64' }

function safe(fn, fallback) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function guessPlatform() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  if (/Mac/.test(ua)) return 'darwin'
  if (/Win/.test(ua)) return 'win32'
  return 'linux'
}

export const platform = inTauri ? safe(() => PLATFORM_MAP[osPlatform()] ?? osPlatform(), guessPlatform()) : guessPlatform()
export const arch = inTauri ? safe(() => ARCH_MAP[osArch()] ?? osArch(), 'x64') : 'x64'

// --- standard streams -------------------------------------------------------------------------------

const decoder = new TextDecoder()
const pendingLines = { 1: '', 2: '' }

/** Until the Node layer has the real descriptors: whole lines to the console. */
function consoleSink(fd, text) {
  pendingLines[fd] += text
  const end = pendingLines[fd].lastIndexOf('\n')
  if (end === -1) return
  const lines = pendingLines[fd].slice(0, end)
  pendingLines[fd] = pendingLines[fd].slice(end + 1)
  ;(fd === 2 ? console.error : console.log)(lines)
}

let standardSink = consoleSink

/**
 * Where `process.stdout` / `stderr` write: `sink(fd, text, chunk)`. The Node
 * layer passes one that writes to descriptor 1 / 2; `null` restores the console.
 */
export function setStandardSink(sink) {
  standardSink = sink ?? consoleSink
}

export { consoleSink }

/**
 * `process.stdout` / `process.stderr`: the part of a Writable that code uses
 * on them (`write`, `end`, events, the tty helpers), without pulling the
 * stream implementation into every page. Like Node's, they cannot be closed.
 */
function standardOutput(fd) {
  const stream = new EventEmitter()
  const done = (callback) => {
    if (typeof callback === 'function') queueMicrotask(() => callback())
    return true
  }
  return Object.assign(stream, {
    fd,
    isTTY: false,
    writable: true,
    writableEnded: false,
    writableFinished: false,
    writableLength: 0,
    writableHighWaterMark: 16384,
    destroyed: false,
    _isStdio: true,
    write(chunk, encoding, callback) {
      if (typeof encoding === 'function') callback = encoding
      if (chunk !== null && chunk !== undefined) {
        const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk)
        standardSink(fd, text, chunk)
      }
      return done(callback)
    },
    end(chunk, encoding, callback) {
      if (typeof chunk === 'function') callback = chunk
      else if (chunk !== null && chunk !== undefined) stream.write(chunk, typeof encoding === 'string' ? encoding : undefined)
      done(typeof encoding === 'function' ? encoding : callback)
      return stream
    },
    cork() {},
    uncork() {},
    setDefaultEncoding: () => stream,
    destroy: () => stream,
    destroySoon() {},
    // tty.WriteStream's helpers, for a stream that is not a terminal.
    getWindowSize: () => [80, 24],
    hasColors: () => false,
    getColorDepth: () => 1,
    cursorTo: (x, y, callback) => done(typeof y === 'function' ? y : callback),
    moveCursor: (dx, dy, callback) => done(callback),
    clearLine: (dir, callback) => done(typeof dir === 'function' ? dir : callback),
    clearScreenDown: (callback) => done(callback),
  })
}

/** `process.stdin`: a GUI app has no input; the stream never has data and never ends. */
function standardInput() {
  const stream = new EventEmitter()
  return Object.assign(stream, {
    fd: 0,
    isTTY: false,
    readable: true,
    destroyed: false,
    read: () => null,
    setEncoding: () => stream,
    pause: () => stream,
    resume: () => stream,
    isPaused: () => true,
    pipe: (destination) => destination,
    unpipe: () => stream,
    setRawMode: () => stream,
    ref: () => stream,
    unref: () => stream,
    destroy: () => stream,
  })
}

// --- uncaught errors --------------------------------------------------------------------------------

const UNCAUGHT_EVENTS = new Set(['uncaughtException', 'uncaughtExceptionMonitor', 'unhandledRejection'])
let hooked = false
let captureCallback = null

/** True when the app handled it (Node then prints nothing and keeps running). */
function uncaught(error, origin) {
  if (processShim.listenerCount('uncaughtExceptionMonitor')) processShim.emit('uncaughtExceptionMonitor', error, origin)
  if (captureCallback) {
    captureCallback(error)
    return true
  }
  if (!processShim.listenerCount('uncaughtException')) return false
  processShim.emit('uncaughtException', error, origin)
  return true
}

/**
 * Feed the page's uncaught errors to `process`, from the first listener on.
 * Without one nothing changes: the webview logs the error, as before.
 */
function hookUncaughtErrors() {
  if (hooked || typeof globalThis.addEventListener !== 'function') return
  hooked = true
  globalThis.addEventListener('error', (event) => {
    // Resource errors and errors of other origins carry no Error object.
    const error = event.error ?? new Error(event.message || 'Script error')
    if (uncaught(error, 'uncaughtException')) event.preventDefault?.()
  })
  globalThis.addEventListener('unhandledrejection', (event) => {
    if (processShim.listenerCount('unhandledRejection')) {
      processShim.emit('unhandledRejection', event.reason, event.promise)
      event.preventDefault?.()
    } else if (uncaught(event.reason, 'unhandledRejection')) {
      // Node's default mode: an unhandled rejection is an uncaught exception.
      event.preventDefault?.()
    }
  })
}

// --- exit -------------------------------------------------------------------------------------------

let exited = false

/**
 * Emit `'exit'` once, as the app is about to end (`process.exit()`,
 * `app.exit()`, `app.quit()`); listeners may still change `process.exitCode`.
 * Returns the exit code to end with.
 */
export function emitProcessExit(code) {
  if (code !== undefined && code !== null) processShim.exitCode = code
  if (!exited) {
    exited = true
    try {
      processShim.emit('exit', Number(processShim.exitCode ?? 0))
    } catch (error) {
      console.error(error)
    }
  }
  return Number(processShim.exitCode ?? 0) || 0
}

function heapNumbers() {
  const memory = typeof performance !== 'undefined' ? performance.memory : undefined
  return { total: memory?.totalJSHeapSize ?? 0, used: memory?.usedJSHeapSize ?? 0, limit: memory?.jsHeapSizeLimit ?? 0 }
}

const started = typeof performance !== 'undefined' ? performance.now() : 0

export const processShim = Object.assign(Object.create(EventEmitter.prototype), {
  platform,
  arch,
  type: 'browser',
  env: {},
  argv: [],
  execArgv: [],
  execPath: '',
  pid: 0,
  title: 'electron',
  // `electron` is the Electron version the app is written against and
  // `chrome` the webview engine's version (applyAppVersions, applyProcessInfo),
  // unless the bundler plugin's `electronVersions: false`; `tauri` and
  // `webview` tell the runtime apart. `node` / `version` are added with the
  // Node layer (node/install.js): libraries take `process.versions.node` to
  // mean the Node built-ins are there.
  versions: { 'tauri-electron': '0.1.0' },
  version: '',
  release: { name: 'node' },
  features: { inspector: false, debug: false, uv: false, ipv6: true, tls_alpn: true, tls_sni: true, tls_ocsp: false, tls: true, typescript: false },
  config: { target_defaults: {}, variables: {} },
  resourcesPath: '',
  defaultApp: false,
  sandboxed: false,
  contextIsolated: false,
  exitCode: undefined,
  noDeprecation: false,
  throwDeprecation: false,
  traceDeprecation: false,
  cwd: () => '/',
  nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
  /** `process.emitWarning(warning, [type | options], [code])`: prints it and emits `'warning'`. */
  emitWarning(warning, type, code) {
    let detail
    if (type !== null && typeof type === 'object') ({ type, code, detail } = type)
    if (typeof type === 'function') type = undefined
    if (typeof code === 'function') code = undefined
    if (!(warning instanceof Error)) {
      const text = String(warning)
      warning = new Error(text)
      warning.name = String(type || 'Warning')
      if (code !== undefined) warning.code = code
      if (detail !== undefined) warning.detail = detail
    }
    if (warning.name === 'DeprecationWarning') {
      if (processShim.noDeprecation) return
      if (processShim.throwDeprecation) throw warning
    }
    const label = warning.code ? `[${warning.code}] ` : ''
    console.warn(`(${processShim.title}:${processShim.pid}) ${label}${warning.name}: ${warning.message}`)
    if (processShim.listenerCount('warning')) queueMicrotask(() => processShim.emit('warning', warning))
  },
  exit(code) {
    processExit(emitProcessExit(code))
  },
  /** Ends at once with SIGABRT's status, without `'exit'` listeners (Node dumps core). */
  abort() {
    processExit(134)
  },
  reallyExit(code = 0) {
    processExit(code)
  },
  hrtime: Object.assign(
    (prev) => {
      const now = performance.now()
      const sec = Math.floor(now / 1000)
      const ns = Math.floor((now % 1000) * 1e6)
      if (!prev) return [sec, ns]
      // Borrow a second when the nanoseconds would go negative, like Node.
      const diff = [sec - prev[0], ns - prev[1]]
      if (diff[1] < 0) {
        diff[0] -= 1
        diff[1] += 1e9
      }
      return diff
    },
    { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) },
  ),
  uptime: () => (performance.now() - started) / 1000,
  // The heap figures are the webview's where it reports them (WebView2);
  // `rss` and the rest come from the Node layer, when it is installed.
  memoryUsage: Object.assign(
    () => {
      const heap = heapNumbers()
      return { rss: 0, heapTotal: heap.total, heapUsed: heap.used, external: 0, arrayBuffers: 0 }
    },
    { rss: () => 0 },
  ),
  cpuUsage: (previous) => ({ user: 0 - (previous?.user ?? 0), system: 0 - (previous?.system ?? 0) }),
  availableMemory: () => 0,
  constrainedMemory: () => 0,
  getActiveResourcesInfo: () => [],
  setUncaughtExceptionCaptureCallback(callback) {
    if (callback !== null && typeof callback !== 'function') throw new TypeError('The "fn" argument must be of type function or null.')
    if (callback) hookUncaughtErrors()
    captureCallback = callback
  },
  hasUncaughtExceptionCaptureCallback: () => captureCallback !== null,
  setSourceMapsEnabled() {},
  sourceMapsEnabled: false,
  allowedNodeEnvironmentFlags: new Set(),
  binding(name) {
    throw new Error(`No such module: ${name}`)
  },
  dlopen() {
    const error = new Error('process.dlopen is not supported on Tauri: a webview cannot load native addons (.node files). Replace the addon with a Rust command.')
    error.code = 'ERR_DLOPEN_FAILED'
    throw error
  },
  ref() {},
  unref() {},
  // Electron additions (renderer & main)
  getProcessMemoryInfo: () => Promise.resolve({ residentSet: 0, private: 0, shared: 0 }),
  getSystemMemoryInfo: () => ({ total: 0, free: 0, swapTotal: 0, swapFree: 0 }),
  getHeapStatistics() {
    const heap = heapNumbers()
    const kb = (bytes) => Math.round(bytes / 1024)
    return { totalHeapSize: kb(heap.total), totalHeapSizeExecutable: 0, totalPhysicalSize: kb(heap.total), totalAvailableSize: kb(Math.max(heap.limit - heap.used, 0)), usedHeapSize: kb(heap.used), heapSizeLimit: kb(heap.limit), mallocedMemory: 0, peakMallocedMemory: 0, doesZapGarbage: false }
  },
  getBlinkMemoryInfo: () => ({ allocated: 0, total: 0 }),
  getCPUUsage: () => ({ percentCPUUsage: 0, cumulativeCPUUsage: 0, idleWakeupsPerSecond: 0 }),
  getCreationTime: () => (typeof performance !== 'undefined' ? performance.timeOrigin : Date.now()),
  takeHeapSnapshot: () => false,
  crash() {},
  hang() {},
  setFdLimit() {},
  mas: false,
  windowsStore: false,
  getSystemVersion: () => (inTauri ? safe(osVersion, '') : ''),
})

EventEmitter.call(processShim)

// Not enumerable, like the emitter's own state: `{ ...process }` lists data only.
Object.defineProperty(processShim, '_newListener', {
  value(name) {
    if (UNCAUGHT_EVENTS.has(name)) hookUncaughtErrors()
  },
  writable: true,
  configurable: true,
})

// Created on first use; assignable, as a worker thread replaces them with its own.
for (const [name, create] of [['stdout', () => standardOutput(1)], ['stderr', () => standardOutput(2)], ['stdin', standardInput]]) {
  const define = (value) => Object.defineProperty(processShim, name, { value, writable: true, enumerable: true, configurable: true })
  Object.defineProperty(processShim, name, {
    get() {
      const stream = create()
      define(stream)
      return stream
    },
    set: define,
    enumerable: true,
    configurable: true,
  })
}

Object.defineProperty(processShim, 'argv0', { get: () => processShim.argv[0] ?? '', set() {}, enumerable: true, configurable: true })

/**
 * Fill in what only the native side knows (tauri-plugin-electron):
 * argv, env, execPath, pid, cwd. `type` is 'browser' in the main process
 * and 'renderer' in windows, like Electron.
 */
/** The Electron API version tauri-electron follows: `process.versions.electron` of apps whose package.json names none. */
export const ELECTRON_API_VERSION = '45.0.0'
let electronVersions = true

/**
 * `process.versions.electron` from the app config the bundler plugin writes
 * (`__TAURI_ELECTRON_APP__`): set before the main script runs, so its
 * top-level code sees it, as in Electron.
 */
export function applyAppVersions(app) {
  const target = installProcessShim()
  electronVersions = app?.electronVersions !== false
  if (electronVersions) target.versions.electron = app?.electronVersion ?? ELECTRON_API_VERSION
  else delete target.versions.electron
  return target
}

export function applyProcessInfo(info, extra = {}) {
  const target = installProcessShim()
  if (!info) return target
  // tauri-plugin-electron's versions (main process), or those the main process gives a window.
  if (info.tauriVersion) target.versions.tauri = info.tauriVersion
  if (info.webviewVersion) {
    target.versions.webview = info.webviewVersion
    if (electronVersions) target.versions.chrome ??= info.webviewVersion
  }
  if (info.versions) Object.assign(target.versions, info.versions)
  if (Array.isArray(info.argv)) target.argv = [...info.argv]
  if (info.env) Object.assign(target.env, info.env)
  if (info.execPath) target.execPath = info.execPath
  if (info.pid) target.pid = info.pid
  if (info.cwd) target.cwd = () => info.cwd
  if (info.resourcesPath) target.resourcesPath = info.resourcesPath
  Object.assign(target, extra)
  if (target === processShim) syncNamedExports()
  return target
}

// `import { env, execPath, hrtime } from 'node:process'`. The values native code fills in
// (applyProcessInfo) are live bindings.
export let { argv, execArgv, execPath, pid, version, versions, env, release, features, config, title } = processShim
function syncNamedExports() {
  ;({ argv, execArgv, execPath, pid, version, versions, env, release, features, config, title } = processShim)
}
const method = (name) => Object.assign((...args) => processShim[name](...args), processShim[name])
export const [cwd, nextTick, emitWarning, exit, abort, hrtime, uptime, memoryUsage, on, once, off, emit] = ['cwd', 'nextTick', 'emitWarning', 'exit', 'abort', 'hrtime', 'uptime', 'memoryUsage', 'on', 'once', 'off', 'emit'].map(method)

/** Install `globalThis.process` unless something (e.g. a bundler) already did. */
export function installProcessShim() {
  if (typeof globalThis.process === 'undefined' || !globalThis.process.platform) {
    const existingEnv = globalThis.process?.env
    globalThis.process = processShim
    if (existingEnv) Object.assign(processShim.env, existingEnv)
  }
  return globalThis.process
}

export default processShim
