import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'

// Roadmap wave D: the fuller `process` (events, standard streams, the members
// answered by tauri-plugin-electron) and the main process's fetch / XMLHttpRequest
// without CORS.
const state = vi.hoisted(() => ({ calls: [], answers: {}, written: [] }))

vi.mock('../src/internal/runtime.js', async (importOriginal) => ({ ...(await importOriginal()), inTauri: true, isMainProcess: true }))
vi.mock('../src/internal/node-bridge.js', async (importOriginal) => ({
  ...(await importOriginal()),
  nodeCallSync({ module, op, args }) {
    state.calls.push({ module, op, args })
    const answer = state.answers[`${module}/${op}`]
    if (answer instanceof Error) throw answer
    if (module === 'fs' && op === 'write') throw new Error('not used')
    return new TextEncoder().encode(JSON.stringify(typeof answer === 'function' ? answer(args) : answer ?? null))
  },
}))
vi.mock('../src/node/fs.js', () => ({
  nodeError: (body) => Object.assign(new Error(`${body.syscall} ${body.code}`), body),
  writeSync: (fd, text) => {
    if (state.failWrites) throw new Error('no node-fs')
    state.written.push([fd, text])
  },
  readFileSync: () => 'A=1\nexport B="two words" # note\n# comment\nC=three # trailing\nPATH=changed\n',
}))
vi.mock('../src/node/os.js', () => ({ default: { totalmem: () => 8 * 1024 * 1024, freemem: () => 2 * 1024 * 1024 } }))
vi.mock('../src/require.js', () => ({ requireShim: (name) => ({ name }) }))

const { default: processShim, emitProcessExit, setStandardSink } = await import('../src/process.js')
const { extendProcess, processUsage } = await import('../src/node/process-node.js')
const { nodeFetch, nodeXMLHttpRequest, FetchXMLHttpRequest, leavesWebview, requestUrl } = await import('../src/main/global-fetch.js')

afterEach(() => {
  state.calls.length = 0
  state.written.length = 0
  state.answers = {}
  state.failWrites = false
  processShim.removeAllListeners()
  vi.restoreAllMocks()
})

describe('process: an EventEmitter with standard streams', () => {
  it('emits and removes listeners like Node', () => {
    const seen = []
    const listener = (value) => seen.push(value)
    expect(processShim.on('custom', listener)).toBe(processShim)
    processShim.once('custom', (value) => seen.push(`once ${value}`))
    expect(processShim.emit('custom', 1)).toBe(true)
    processShim.emit('custom', 2)
    processShim.off('custom', listener)
    expect(processShim.emit('custom', 3)).toBe(false)
    expect(seen).toEqual([1, 'once 1', 2])
    expect(processShim.listenerCount('custom')).toBe(0)
    // The emitter's state does not show up as data.
    expect(Object.keys(processShim)).not.toContain('_events')
    expect(Object.keys(processShim)).toContain('platform')
  })

  it("emits 'exit' once, with the final exit code", () => {
    const codes = []
    processShim.on('exit', (code) => {
      codes.push(code)
      processShim.exitCode = 7
    })
    expect(emitProcessExit(3)).toBe(7)
    expect(emitProcessExit(4)).toBe(4)
    expect(codes).toEqual([3])
    processShim.exitCode = undefined
  })

  it('prints warnings and emits them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const warnings = []
    processShim.on('warning', (warning) => warnings.push(warning))
    processShim.emitWarning('careful', 'CustomWarning', 'W001')
    processShim.emitWarning('old', { type: 'DeprecationWarning', code: 'DEP1', detail: 'more' })
    await Promise.resolve()
    expect(warn.mock.calls[0][0]).toMatch(/\[W001\] CustomWarning: careful$/)
    expect(warnings.map((w) => [w.name, w.message, w.code])).toEqual([['CustomWarning', 'careful', 'W001'], ['DeprecationWarning', 'old', 'DEP1']])
    expect(warnings[1].detail).toBe('more')
    processShim.noDeprecation = true
    processShim.emitWarning('quiet', 'DeprecationWarning')
    processShim.noDeprecation = false
    processShim.throwDeprecation = true
    expect(() => processShim.emitWarning('loud', 'DeprecationWarning')).toThrow('loud')
    processShim.throwDeprecation = false
    await Promise.resolve()
    expect(warnings).toHaveLength(2)
  })

  it('writes whole lines of stdout / stderr to the console until there is a descriptor', () => {
    setStandardSink(null)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(processShim.stdout.fd).toBe(1)
    expect(processShim.stdout.isTTY).toBe(false)
    expect(processShim.stdout.write('one ')).toBe(true)
    expect(log).not.toHaveBeenCalled()
    processShim.stdout.write(new TextEncoder().encode('line\ntwo'))
    expect(log).toHaveBeenCalledWith('one line')
    processShim.stderr.write('bad\n')
    expect(error).toHaveBeenCalledWith('bad')
    let called = false
    processShim.stdout.write('\n', () => (called = true))
    expect(log).toHaveBeenLastCalledWith('two')
    return Promise.resolve().then(() => expect(called).toBe(true))
  })

  it('has an idle stdin and can be assigned other streams', () => {
    expect(processShim.stdin.fd).toBe(0)
    expect(processShim.stdin.read()).toBe(null)
    expect(processShim.stdin.resume()).toBe(processShim.stdin)
    const original = processShim.stderr
    const replacement = { write: () => true }
    processShim.stderr = replacement
    expect(processShim.stderr).toBe(replacement)
    processShim.stderr = original
  })

  it('subtracts hrtime like Node', () => {
    const [seconds, nanoseconds] = processShim.hrtime([0, 999999999])
    expect(nanoseconds).toBeGreaterThanOrEqual(0)
    expect(nanoseconds).toBeLessThan(1e9)
    expect(seconds).toBeGreaterThanOrEqual(-1)
    expect(typeof processShim.hrtime.bigint()).toBe('bigint')
  })
})

describe('process: uncaught errors', () => {
  it('routes error and unhandledrejection events to listeners', () => {
    const handlers = {}
    // Node has no global addEventListener: the page's is stood in for.
    const add = vi.fn((type, handler) => (handlers[type] = handler))
    vi.stubGlobal('addEventListener', add)
    const seen = []
    processShim.on('uncaughtExceptionMonitor', (error, origin) => seen.push(['monitor', error.message, origin]))
    expect(add).toHaveBeenCalledTimes(2)
    // No handler: the webview keeps logging it.
    let prevented = false
    handlers.error({ error: new Error('first'), preventDefault: () => (prevented = true) })
    expect(prevented).toBe(false)
    processShim.on('uncaughtException', (error, origin) => seen.push(['uncaught', error.message, origin]))
    handlers.error({ error: new Error('second'), preventDefault: () => (prevented = true) })
    expect(prevented).toBe(true)
    // Node's default: an unhandled rejection is an uncaught exception...
    handlers.unhandledrejection({ reason: new Error('third'), promise: null, preventDefault() {} })
    // ...unless 'unhandledRejection' is listened to.
    const promise = {}
    processShim.on('unhandledRejection', (reason, from) => seen.push(['rejection', reason.message, from === promise]))
    handlers.unhandledrejection({ reason: new Error('fourth'), promise, preventDefault() {} })
    expect(seen).toEqual([
      ['monitor', 'first', 'uncaughtException'],
      ['monitor', 'second', 'uncaughtException'],
      ['uncaught', 'second', 'uncaughtException'],
      ['monitor', 'third', 'unhandledRejection'],
      ['uncaught', 'third', 'unhandledRejection'],
      ['rejection', 'fourth', true],
    ])
    const captured = []
    processShim.setUncaughtExceptionCaptureCallback((error) => captured.push(error.message))
    expect(processShim.hasUncaughtExceptionCaptureCallback()).toBe(true)
    handlers.error({ message: 'no object', preventDefault() {} })
    expect(captured).toEqual(['no object'])
    processShim.setUncaughtExceptionCaptureCallback(null)
    vi.unstubAllGlobals()
  })
})

describe('process: the members answered by tauri-plugin-electron', () => {
  it('reports memory, CPU and resource use of the app process', async () => {
    extendProcess({ fs: {} })
    state.answers['process/usage'] = { rss: 50 * 1024 * 1024, maxRss: 64 * 1024 * 1024, user: 1500000, system: 500000, minorPageFault: 3, majorPageFault: 1, fsRead: 8, fsWrite: 16, voluntaryContextSwitches: 5, involuntaryContextSwitches: 2 }
    expect(processShim.memoryUsage()).toMatchObject({ rss: 50 * 1024 * 1024, heapTotal: expect.any(Number), heapUsed: expect.any(Number), external: 0, arrayBuffers: 0 })
    expect(processShim.memoryUsage.rss()).toBe(50 * 1024 * 1024)
    expect(processShim.cpuUsage()).toEqual({ user: 1500000, system: 500000 })
    expect(processShim.cpuUsage({ user: 500000, system: 100000 })).toEqual({ user: 1000000, system: 400000 })
    expect(processShim.resourceUsage()).toMatchObject({ userCPUTime: 1500000, systemCPUTime: 500000, maxRSS: 65536, fsRead: 8, fsWrite: 16, voluntaryContextSwitches: 5 })
    expect(await processShim.getProcessMemoryInfo()).toEqual({ residentSet: 51200, private: 51200, shared: 0 })
    expect(processShim.getSystemMemoryInfo()).toMatchObject({ total: 8192, free: 2048 })
    expect(processShim.availableMemory()).toBe(2 * 1024 * 1024)
    expect(processShim.getCPUUsage()).toMatchObject({ cumulativeCPUUsage: 2 })
    expect(processShim.getCPUUsage().percentCPUUsage).toBeGreaterThanOrEqual(0)
    // No answer (an older plugin): zeros, never an exception.
    state.answers['process/usage'] = new Error('bridge down')
    expect(processUsage().rss).toBe(0)
    expect(processShim.memoryUsage().rss).toBe(0)
  })

  it('kills, changes directory and sets the umask', () => {
    extendProcess()
    state.answers['process/kill'] = true
    expect(processShim.kill(1234)).toBe(true)
    expect(processShim.kill(1234, 'SIGKILL')).toBe(true)
    expect(processShim.kill(1234, 0)).toBe(true)
    expect(state.calls.map((c) => c.args)).toEqual([{ pid: 1234, signal: 15 }, { pid: 1234, signal: 9 }, { pid: 1234, signal: 0 }])
    expect(() => processShim.kill('1234')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    expect(() => processShim.kill(1, 'SIGNOPE')).toThrow(expect.objectContaining({ code: 'ERR_UNKNOWN_SIGNAL' }))
    state.answers['process/kill'] = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', syscall: 'kill' })
    expect(() => processShim.kill(99999999, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))

    state.answers['process/chdir'] = ({ directory }) => `/real${directory}`
    processShim.chdir('/tmp')
    expect(processShim.cwd()).toBe('/real/tmp')
    state.answers['process/umask'] = 0o22
    expect(processShim.umask()).toBe(0o22)
    expect(processShim.umask('077')).toBe(0o22)
    expect(state.calls.at(-1).args).toEqual({ mask: 0o77 })
  })

  it('has user ids, a parent pid, builtin modules and .env loading', () => {
    extendProcess()
    state.answers['process/ids'] = { uid: 1000, euid: 1000, gid: 100, egid: 100, ppid: 4321, groups: [100, 27] }
    expect(processShim.getuid()).toBe(1000)
    expect(processShim.getegid()).toBe(100)
    expect(processShim.getgroups()).toEqual([100, 27])
    expect(processShim.ppid).toBe(4321)
    // Asked once.
    expect(state.calls.filter((c) => c.op === 'ids')).toHaveLength(1)
    expect(processShim.getBuiltinModule('node:fs')).toEqual({ name: 'fs' })
    expect(processShim.getBuiltinModule('path')).toEqual({ name: 'path' })
    expect(processShim.getBuiltinModule('left-pad')).toBeUndefined()
    processShim.env.PATH = '/bin'
    processShim.loadEnvFile()
    expect(processShim.env).toMatchObject({ A: '1', B: 'two words', C: 'three', PATH: '/bin' })
  })

  it('writes stdout / stderr to descriptors 1 and 2, or the console when fs cannot', () => {
    extendProcess()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    processShim.stdout.write('to the terminal')
    processShim.stderr.write(new TextEncoder().encode('bytes'))
    expect(state.written).toEqual([[1, 'to the terminal'], [2, 'bytes']])
    state.failWrites = true
    processShim.stderr.write('fallback\n')
    expect(error).toHaveBeenCalledWith('fallback')
    // It stays with the console afterwards.
    state.failWrites = false
    processShim.stderr.write('again\n')
    expect(error).toHaveBeenLastCalledWith('again')
    expect(state.written).toHaveLength(2)
  })
})

describe("the main process's fetch and XMLHttpRequest", () => {
  it('tells which requests leave the webview', () => {
    const origin = 'tauri://localhost'
    const leaves = (url) => leavesWebview(requestUrl(url, 'tauri://localhost/electron-main.html'), origin)
    expect(leaves('https://api.example.com/v1')).toBe(true)
    expect(leaves('http://127.0.0.1:8080/x')).toBe(true)
    expect(leaves(new URL('https://example.com'))).toBe(true)
    expect(leaves({ url: 'https://example.com/request-object' })).toBe(true)
    expect(leaves('/asset.png')).toBe(false)
    expect(leaves('ipc://localhost/plugin%3Ahttp%7Cfetch')).toBe(false)
    expect(leaves('http://ipc.localhost/plugin')).toBe(false)
    expect(leaves('http://app.localhost:3000/dev-server')).toBe(true)
    expect(leaves('data:text/plain,x')).toBe(false)
    expect(leaves('blob:tauri://localhost/1')).toBe(false)
    expect(leavesWebview(requestUrl('http://localhost:1420/src/x.js'), 'http://localhost:1420')).toBe(false)
    expect(leavesWebview(requestUrl('http://localhost:9999/api'), 'http://localhost:1420')).toBe(true)
    expect(leavesWebview(requestUrl('http://['))).toBe(false)
  })

  it('routes fetch by URL', async () => {
    const webview = vi.fn(async () => 'webview')
    const direct = vi.fn(async () => 'direct')
    let available = true
    const fetch = nodeFetch(webview, direct, () => available)
    expect(await fetch('https://example.com/a', { redirect: 'manual' })).toBe('direct')
    expect(direct).toHaveBeenLastCalledWith('https://example.com/a', { redirect: 'manual', maxRedirections: 0 })
    expect(await fetch('https://example.com/b')).toBe('direct')
    expect(await fetch('data:text/plain,hi')).toBe('webview')
    available = false
    expect(await fetch('https://example.com/c')).toBe('webview')
    expect(direct).toHaveBeenCalledTimes(2)
  })

  describe('XMLHttpRequest', () => {
    // A stand-in for the webview's XMLHttpRequest: records what it is asked.
    class Native extends EventTarget {
      static UNSENT = 0
      static OPENED = 1
      static HEADERS_RECEIVED = 2
      static LOADING = 3
      static DONE = 4
      constructor() {
        super()
        this.opened = null
        this.timeout = 0
        this.responseType = ''
        this.onload = null
      }
      open(...args) {
        this.opened = args
      }
      whoAmI() {
        return this
      }
    }

    const server = () =>
      new Promise((resolve) => {
        const s = http.createServer((req, res) => {
          let body = ''
          req.on('data', (chunk) => (body += chunk))
          req.on('end', () => {
            if (req.url === '/slow') return setTimeout(() => res.end('late'), 500)
            if (req.url === '/redirect') return res.writeHead(302, { location: '/json' }).end()
            // No access-control-allow-origin: a webview would refuse to read this.
            res.writeHead(req.url === '/missing' ? 404 : 200, { 'content-type': req.url === '/json' ? 'application/json' : 'text/plain; charset=utf-8', 'x-echo': req.headers['x-test'] ?? '' })
            res.end(req.url === '/json' ? '{"ok":true}' : `${req.method} ${body} ${req.headers.authorization ?? ''}`)
          })
        })
        s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() }))
      })

    const done = (xhr) => new Promise((resolve) => xhr.addEventListener('loadend', resolve))

    it('stays native for the app, synchronous requests and other schemes', () => {
      const XHR = nodeXMLHttpRequest(Native, globalThis.fetch)
      const xhr = new XHR()
      expect(xhr instanceof XHR).toBe(true)
      expect(xhr instanceof Native).toBe(true)
      expect(XHR.DONE).toBe(4)
      xhr.open('GET', 'tauri-electron://localhost/sync', false)
      expect(xhr.opened).toEqual(['GET', 'tauri-electron://localhost/sync', false])
      expect(xhr.whoAmI()).toBeInstanceOf(Native)
      const sync = new XHR()
      sync.open('POST', 'https://example.com/sync', false)
      expect(sync.whoAmI()).toBeInstanceOf(Native)
      const off = new (nodeXMLHttpRequest(Native, globalThis.fetch, () => false))()
      off.open('GET', 'https://example.com/')
      expect(off.whoAmI()).toBeInstanceOf(Native)
    })

    it('answers cross-origin requests through fetch', async () => {
      const { url, close } = await server()
      try {
        const XHR = nodeXMLHttpRequest(Native, globalThis.fetch)
        const xhr = new XHR()
        const states = []
        // Set before open(), as some libraries do: carried over.
        xhr.onreadystatechange = () => states.push(xhr.readyState)
        const events = []
        for (const type of ['loadstart', 'progress', 'load', 'loadend']) xhr.addEventListener(type, () => events.push(type))
        xhr.open('POST', `${url}/echo`, true, 'user', 'pass')
        xhr.setRequestHeader('X-Test', 'header')
        xhr.send('payload')
        await done(xhr)
        expect(xhr.status).toBe(200)
        expect(xhr.readyState).toBe(4)
        expect(xhr.responseText).toBe(`POST payload Basic ${btoa('user:pass')}`)
        expect(xhr.response).toBe(xhr.responseText)
        expect(xhr.getResponseHeader('X-Echo')).toBe('header')
        expect(xhr.getAllResponseHeaders()).toContain('x-echo: header\r\n')
        expect(xhr.responseURL).toBe(`${url}/echo`)
        expect(states[0]).toBe(1)
        expect(states.at(-1)).toBe(4)
        expect(states).toContain(2)
        expect(events[0]).toBe('loadstart')
        expect(events.slice(-2)).toEqual(['load', 'loadend'])

        const json = new XHR()
        json.responseType = 'json'
        json.open('GET', `${url}/redirect`)
        json.send()
        await done(json)
        expect(json.response).toEqual({ ok: true })
        expect(() => json.responseText).toThrow()

        const missing = new XHR()
        let loaded = false
        missing.onload = () => (loaded = true)
        missing.open('GET', `${url}/missing`)
        missing.responseType = 'arraybuffer'
        missing.send()
        await done(missing)
        expect(loaded).toBe(true)
        expect(missing.status).toBe(404)
        expect(new TextDecoder().decode(missing.response)).toBe('GET  ')
      } finally {
        close()
      }
    })

    it('reports errors, timeouts and aborts', async () => {
      const { url, close } = await server()
      try {
        const XHR = nodeXMLHttpRequest(Native, globalThis.fetch)
        const failed = new XHR()
        const seen = []
        for (const type of ['error', 'timeout', 'abort', 'load']) failed.addEventListener(type, () => seen.push(type))
        failed.open('GET', 'http://127.0.0.1:1/refused')
        failed.send()
        await done(failed)
        expect(seen).toEqual(['error'])
        expect(failed.status).toBe(0)
        expect(failed.readyState).toBe(4)

        const slow = new XHR()
        const slowSeen = []
        for (const type of ['error', 'timeout', 'abort', 'load']) slow.addEventListener(type, () => slowSeen.push(type))
        slow.open('GET', `${url}/slow`)
        slow.timeout = 50
        slow.send()
        await done(slow)
        expect(slowSeen).toEqual(['timeout'])

        const aborted = new XHR()
        const abortSeen = []
        for (const type of ['error', 'timeout', 'abort', 'load', 'loadend']) aborted.addEventListener(type, () => abortSeen.push(type))
        aborted.open('GET', `${url}/slow`)
        aborted.send()
        aborted.abort()
        expect(abortSeen).toEqual(['abort', 'loadend'])
        expect(aborted.readyState).toBe(0)
        expect(() => new FetchXMLHttpRequest().send()).toThrow()
      } finally {
        close()
      }
    })
  })
})
