/**
 * What `process` gains with the Node layer: the members that need the
 * operating system, answered by tauri-plugin-electron over the synchronous
 * bridge (`node/process/<op>`, see node_process.rs), and standard output on
 * the app's real descriptors.
 *
 * - `process.kill(pid, signal)` (feature `node-child-process`, as it signals
 *   any process), `chdir`, `umask`, `getuid` & co. and `ppid` (not on Windows,
 *   as in Node).
 * - `memoryUsage()`, `cpuUsage()`, `resourceUsage()` and Electron's
 *   `getProcessMemoryInfo()`, `getCPUUsage()`, `getSystemMemoryInfo()`:
 *   figures of the app's own process (the Rust host). JavaScript runs in a
 *   process of the webview engine, so the heap sizes are the webview's where
 *   it reports them and zero elsewhere.
 * - `process.stdout` / `stderr` write to descriptors 1 and 2 through `fs`
 *   (feature `node-fs`); without it they keep printing through the console.
 */
import processShim, { platform, setStandardSink, consoleSink } from '../process.js'
import { nodeCallSync, parseJson } from '../internal/node-bridge.js'
import { signalNumber } from '../internal/signals.js'
import { inTauri } from '../internal/runtime.js'
import { requireShim } from '../require.js'
import { nodeError, writeSync, readFileSync } from './fs.js'
import os from './os.js'

function call(op, args) {
  return parseJson(nodeCallSync({ api: `process.${op}`, module: 'process', feature: 'node-child-process', op, args, toError: nodeError }))
}

const NO_USAGE = { rss: 0, maxRss: 0, user: 0, system: 0, minorPageFault: 0, majorPageFault: 0, fsRead: 0, fsWrite: 0, voluntaryContextSwitches: 0, involuntaryContextSwitches: 0 }

/** Memory and CPU use of the app's process; zeros when the bridge cannot say. */
export function processUsage() {
  if (!inTauri) return NO_USAGE
  try {
    return call('usage') ?? NO_USAGE
  } catch {
    return NO_USAGE
  }
}

const quiet = (fn, fallback) => {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function invalidArgType(name, expected, actual) {
  const error = new TypeError(`The "${name}" argument must be of type ${expected}. Received ${actual === null ? 'null' : typeof actual === 'string' ? `type string ('${actual}')` : `type ${typeof actual}`}`)
  error.code = 'ERR_INVALID_ARG_TYPE'
  return error
}

/** `.env` text → entries (Node's `util.parseEnv` rules, without multi-line values). */
function parseEnvText(text) {
  const entries = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    let value = match[2].trim()
    const quote = value[0]
    if ((quote === '"' || quote === "'" || quote === '`') && value.indexOf(quote, 1) !== -1) {
      value = value.slice(1, value.indexOf(quote, 1))
      if (quote === '"') value = value.replace(/\\n/g, '\n')
    } else {
      value = value.replace(/\s+#.*$/, '')
    }
    entries[match[1]] = value
  }
  return entries
}

let extended = false

/** Add the members above to `process`. `modules`: the built-ins `getBuiltinModule` serves. */
export function extendProcess(modules = {}) {
  if (extended) return processShim
  extended = true
  const baseMemoryUsage = processShim.memoryUsage

  let ids = null
  const processIds = () => (ids ??= quiet(() => call('ids'), {}) ?? {})

  let lastCpu = null

  const members = {
    kill(pid, signal = 'SIGTERM') {
      if (typeof pid !== 'number') throw invalidArgType('pid', 'number', pid)
      call('kill', { pid, signal: signalNumber(signal) })
      return true
    },
    chdir(directory) {
      if (typeof directory !== 'string') throw invalidArgType('directory', 'string', directory)
      const now = call('chdir', { directory })
      processShim.cwd = () => now
    },
    umask(mask) {
      if (typeof mask === 'string') mask = Number.parseInt(mask, 8)
      return call('umask', mask === undefined ? {} : { mask: mask & 0o777 }) ?? 0
    },
    memoryUsage: Object.assign(
      () => ({ ...baseMemoryUsage(), rss: processUsage().rss }),
      { rss: () => processUsage().rss },
    ),
    cpuUsage(previous) {
      const { user, system } = processUsage()
      return { user: user - (previous?.user ?? 0), system: system - (previous?.system ?? 0) }
    },
    resourceUsage() {
      const usage = processUsage()
      return {
        userCPUTime: usage.user,
        systemCPUTime: usage.system,
        maxRSS: Math.round(usage.maxRss / 1024),
        sharedMemorySize: 0,
        unsharedDataSize: 0,
        unsharedStackSize: 0,
        minorPageFault: usage.minorPageFault,
        majorPageFault: usage.majorPageFault,
        swappedOut: 0,
        fsRead: usage.fsRead,
        fsWrite: usage.fsWrite,
        ipcSent: 0,
        ipcReceived: 0,
        signalsCount: 0,
        voluntaryContextSwitches: usage.voluntaryContextSwitches,
        involuntaryContextSwitches: usage.involuntaryContextSwitches,
      }
    },
    availableMemory: () => quiet(() => os.freemem(), 0),
    getBuiltinModule(id) {
      const name = String(id).replace(/^node:/, '')
      if (!(name in modules) && !['path', 'path/posix', 'path/win32', 'events', 'url', 'process'].includes(name)) return undefined
      return quiet(() => requireShim(name), undefined)
    },
    loadEnvFile(path = './.env') {
      for (const [key, value] of Object.entries(parseEnvText(readFileSync(path, 'utf8')))) {
        if (!(key in processShim.env)) processShim.env[key] = value
      }
    },
    openStdin: () => processShim.stdin,
    // Electron's additions, now with the app process's numbers.
    getProcessMemoryInfo() {
      const kb = Math.round(processUsage().rss / 1024)
      return Promise.resolve({ residentSet: kb, private: kb, shared: 0 })
    },
    getSystemMemoryInfo() {
      const kb = (read) => Math.round(quiet(read, 0) / 1024)
      return { total: kb(() => os.totalmem()), free: kb(() => os.freemem()), swapTotal: 0, swapFree: 0 }
    },
    /** CPU use since the previous call, in percent of one core (Electron's definition). */
    getCPUUsage() {
      const { user, system } = processUsage()
      const now = performance.now()
      const cpu = user + system
      const percent = lastCpu && now > lastCpu.at ? ((cpu - lastCpu.cpu) / ((now - lastCpu.at) * 1000)) * 100 : 0
      lastCpu = { cpu, at: now }
      return { percentCPUUsage: Math.max(percent, 0), cumulativeCPUUsage: cpu / 1e6, idleWakeupsPerSecond: 0 }
    },
  }
  members.threadCpuUsage = members.cpuUsage
  Object.assign(processShim, members)

  // Unix only: Node leaves these undefined on Windows.
  if (platform !== 'win32') {
    Object.assign(processShim, {
      getuid: () => processIds().uid ?? 0,
      geteuid: () => processIds().euid ?? 0,
      getgid: () => processIds().gid ?? 0,
      getegid: () => processIds().egid ?? 0,
      getgroups: () => [...(processIds().groups ?? [])],
    })
  }
  Object.defineProperty(processShim, 'ppid', { get: () => processIds().ppid ?? 0, enumerable: true, configurable: true })

  // Standard output on the real descriptors (fs writes 1 and 2 to the app's
  // stdout / stderr); the console again as soon as that fails (no node-fs
  // feature, no bridge).
  let direct = inTauri
  setStandardSink((fd, text, chunk) => {
    if (direct) {
      try {
        writeSync(fd, typeof chunk === 'string' ? chunk : text)
        return
      } catch {
        direct = false
      }
    }
    consoleSink(fd, text)
  })
  return processShim
}
