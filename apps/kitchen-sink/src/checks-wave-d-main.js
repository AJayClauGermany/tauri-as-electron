// Checks for roadmap wave D, the parts that involve the main process's
// environment and the Electron API's long tail: a fuller `process` (events,
// uncaught errors, standard streams, kill / chdir / umask, memory and CPU
// figures), `fetch` without CORS, zlib's Brotli, cancellable
// 'before-input-event', page-sourced webContents events, the property forms
// of BrowserWindow's flags, app.getFileIcon and friends. Same shape as
// checks.js and, like it, runs unchanged on Electron and on Tauri.
import { app, BrowserWindow, net, globalShortcut, session } from 'electron'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { Readable, Writable } from 'node:stream'

const isElectron = !process.versions['tauri-electron']
const dirname = import.meta.dirname

// zlib.brotliCompressSync('kitchen sink brotli '.repeat(4)) from Node.
const NODE_BROTLI = 'G08A+MVtbF339oliUFUhR9UI7nh9nWpw5yMY'

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function waitFor(emitter, event, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for '${event}'`)), timeout)
    emitter.once(event, (...args) => {
      clearTimeout(timer)
      resolve(args)
    })
  })
}

/** Opens child.html in a window, runs `fn`, always closes it. */
async function withChildWindow(fn, options = {}) {
  const win = new BrowserWindow({
    show: false,
    width: 420,
    height: 320,
    webPreferences: { preload: path.join(dirname, 'preload.mjs'), sandbox: false },
    ...options,
  })
  try {
    const loaded = waitFor(win.webContents, 'did-finish-load', 10000)
    win.loadFile(path.join(dirname, '../child.html'))
    await loaded
    return await fn(win)
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

/**
 * A local HTTP server that answers without any CORS header, as most APIs
 * do: a page of another origin cannot read it, Node can.
 */
async function withPlainServer(fn) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-kitchen': 'no-cors-headers' })
      res.end(JSON.stringify({ method: req.method, url: req.url, body, header: req.headers['x-kitchen-request'] ?? null }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.close()
  }
}

export const waveDMainChecks = [
  { id: 'process is an EventEmitter (custom events, warning)', run: async () => {
    const seen = []
    const listener = (value) => seen.push(value)
    process.on('kitchen-event', listener)
    process.once('kitchen-event', (value) => seen.push(`once ${value}`))
    assert(process.emit('kitchen-event', 1) === true, 'emit reports listeners')
    process.emit('kitchen-event', 2)
    process.off('kitchen-event', listener)
    assert(process.emit('kitchen-event', 3) === false, 'no listeners left')
    assert(JSON.stringify(seen) === '[1,"once 1",2]', JSON.stringify(seen))
    const warned = waitFor(process, 'warning')
    process.emitWarning('kitchen sink warning', 'KitchenWarning', 'KS001')
    const [warning] = await warned
    assert(warning.name === 'KitchenWarning' && warning.code === 'KS001' && warning.message === 'kitchen sink warning', `${warning.name} ${warning.code}`)
    assert(typeof process.listenerCount === 'function' && process.listenerCount('kitchen-event') === 0, 'listenerCount')
    return `${warning.name} [${warning.code}]`
  } },
  { id: "process.on('uncaughtException' / 'unhandledRejection')", run: async () => {
    const uncaught = waitFor(process, 'uncaughtException')
    setTimeout(() => {
      throw new Error('kitchen sink: thrown on purpose')
    }, 0)
    const [error, origin] = await uncaught
    assert(error.message === 'kitchen sink: thrown on purpose', error.message)
    assert(origin === 'uncaughtException', origin)
    const rejected = waitFor(process, 'unhandledRejection')
    const reason = new Error('kitchen sink: rejected on purpose')
    Promise.reject(reason)
    const [seen] = await rejected
    assert(seen === reason, 'the rejection reason')
    return `${error.message.split(':')[1].trim()}; ${seen.message.split(':')[1].trim()}`
  } },
  { id: 'process.stdout / stderr / stdin', run: async () => {
    assert(process.stdout.fd === 1 && process.stderr.fd === 2 && process.stdin.fd === 0, 'descriptors')
    assert(typeof process.stdout.write === 'function' && typeof process.stdout.on === 'function', 'a writable emitter')
    const flushed = new Promise((resolve) => process.stdout.write('kitchen sink: process.stdout.write\n', () => resolve(true)))
    assert(process.stderr.write('kitchen sink: process.stderr.write\n') === true, 'write returns true')
    assert(await flushed, 'the write callback runs')
    return `stdout isTTY: ${Boolean(process.stdout.isTTY)}`
  } },
  { id: 'process.memoryUsage / cpuUsage / resourceUsage / ids', run: async () => {
    const memory = process.memoryUsage()
    assert(memory.rss > 1024 * 1024, `rss ${memory.rss}`)
    assert(process.memoryUsage.rss() > 1024 * 1024, 'memoryUsage.rss()')
    for (const key of ['heapTotal', 'heapUsed', 'external', 'arrayBuffers']) assert(typeof memory[key] === 'number', key)
    const cpu = process.cpuUsage()
    assert(cpu.user > 0 && cpu.system >= 0, JSON.stringify(cpu))
    const since = process.cpuUsage(cpu)
    assert(since.user >= 0 && since.user < cpu.user + 1e6, JSON.stringify(since))
    const usage = process.resourceUsage()
    assert(usage.maxRSS > 1024 && usage.userCPUTime > 0, JSON.stringify(usage))
    assert(process.ppid > 0, `ppid ${process.ppid}`)
    if (process.platform !== 'win32') {
      assert(process.getuid() === os.userInfo().uid, `uid ${process.getuid()}`)
      assert(process.getgid() === os.userInfo().gid, `gid ${process.getgid()}`)
      assert(Array.isArray(process.getgroups()), 'getgroups')
      const mask = process.umask()
      assert(Number.isInteger(mask) && process.umask() === mask, `umask ${mask}`)
    }
    const info = await process.getProcessMemoryInfo()
    assert(info.residentSet > 1024 || info.private > 1024, JSON.stringify(info))
    const metrics = app.getAppMetrics()
    assert(metrics[0].pid > 0 && metrics.some((m) => m.memory.workingSetSize > 1024), JSON.stringify(metrics[0]))
    assert(process.uptime() > 0 && typeof process.hrtime.bigint() === 'bigint', 'uptime / hrtime')
    return `rss ${Math.round(memory.rss / 1048576)} MB, cpu ${Math.round((cpu.user + cpu.system) / 1000)} ms, ppid ${process.ppid}`
  } },
  { id: 'process.kill (signal 0, SIGTERM, ESRCH)', run: async () => {
    assert(process.kill(process.pid, 0) === true, 'signal 0 to itself')
    let invalid
    try {
      process.kill(process.pid, 'SIGNOSUCH')
    } catch (error) {
      invalid = error
    }
    assert(invalid?.code === 'ERR_UNKNOWN_SIGNAL', `unknown signal: ${invalid?.code}`)
    if (process.platform === 'win32') return 'signal 0 to itself'
    const child = spawn('sleep', ['30'])
    await waitFor(child, 'spawn')
    assert(process.kill(child.pid, 0) === true, 'the child is there')
    const exited = waitFor(child, 'exit')
    assert(process.kill(child.pid, 'SIGTERM') === true, 'SIGTERM sent')
    const [code, signal] = await exited
    assert(code === null && signal === 'SIGTERM', `${code} ${signal}`)
    let gone
    try {
      process.kill(child.pid, 0)
    } catch (error) {
      gone = error
    }
    assert(gone?.code === 'ESRCH' && gone.syscall === 'kill', `${gone?.code} ${gone?.syscall}`)
    return `child ${child.pid}: ${signal}, then ${gone.code}`
  } },
  { id: 'process.chdir', run: () => {
    const before = process.cwd()
    const target = fs.realpathSync(os.tmpdir())
    try {
      process.chdir(target)
      assert(process.cwd() === target, `${process.cwd()} !== ${target}`)
      // Relative paths follow it.
      const name = `kitchen-chdir-${process.pid}.txt`
      fs.writeFileSync(name, 'relative')
      assert(fs.readFileSync(path.join(target, name), 'utf8') === 'relative', 'relative write lands in the new directory')
      fs.unlinkSync(path.join(target, name))
    } finally {
      process.chdir(before)
    }
    assert(process.cwd() === before, 'back again')
    let missing
    try {
      process.chdir(path.join(target, 'kitchen-no-such-directory'))
    } catch (error) {
      missing = error
    }
    assert(missing?.code === 'ENOENT', `missing directory: ${missing?.code}`)
    return path.basename(target)
  } },
  { id: 'fetch() in the main process is not bound by CORS', run: () => withPlainServer(async (url) => {
    const response = await fetch(`${url}/get?x=1`)
    assert(response.status === 200 && response.headers.get('x-kitchen') === 'no-cors-headers', `${response.status}`)
    const got = await response.json()
    assert(got.method === 'GET' && got.url === '/get?x=1', JSON.stringify(got))
    const posted = await (await fetch(new URL('/post', url), { method: 'POST', headers: { 'x-kitchen-request': 'custom' }, body: 'payload' })).json()
    assert(posted.method === 'POST' && posted.body === 'payload' && posted.header === 'custom', JSON.stringify(posted))
    const aborted = new AbortController()
    aborted.abort()
    let abort
    try {
      await fetch(`${url}/never`, { signal: aborted.signal })
    } catch (error) {
      abort = error
    }
    assert(abort, 'an aborted fetch rejects')
    // The app's own files and data: URLs still load.
    assert((await (await fetch('data:text/plain,inline')).text()) === 'inline', 'data: URL')
    return `${got.method} ${got.url}; POST ${posted.body}`
  }) },
  { id: 'XMLHttpRequest in the main process is not bound by CORS', run: () => {
    // Electron's main process is Node: no XMLHttpRequest (axios uses http there).
    // Here bundlers give axios its browser build, which uses this.
    if (typeof XMLHttpRequest !== 'function') return 'no XMLHttpRequest in Node (Electron main)'
    return withPlainServer(async (url) => {
      const request = (method, target, body, type = '') => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open(method, target)
        xhr.responseType = type
        xhr.setRequestHeader('x-kitchen-request', 'xhr')
        xhr.onload = () => resolve(xhr)
        xhr.onerror = () => reject(new Error(`XMLHttpRequest to ${target} failed`))
        xhr.send(body)
      })
      const text = await request('GET', `${url}/xhr`)
      assert(text instanceof XMLHttpRequest, 'instanceof XMLHttpRequest')
      assert(text.status === 200 && text.readyState === 4, `${text.status} ${text.readyState}`)
      assert(JSON.parse(text.responseText).header === 'xhr', text.responseText)
      assert(text.getResponseHeader('x-kitchen') === 'no-cors-headers', 'response header')
      const json = await request('POST', `${url}/xhr`, 'sent', 'json')
      assert(json.response.method === 'POST' && json.response.body === 'sent', JSON.stringify(json.response))
      // The app's own files still come from the webview.
      const own = await request('GET', '/index.html')
      assert(own.status === 200 && own.responseText.includes('<html'), `own page: ${own.status}`)
      return `GET ${text.status}, POST ${json.response.body}, own page ${own.status}`
    })
  } },
  { id: 'zlib Brotli (sync, callback, stream; Node interop)', run: async () => {
    const text = 'kitchen sink brotli '.repeat(4)
    assert(zlib.brotliDecompressSync(Buffer.from(NODE_BROTLI, 'base64')).toString() === text, 'decompresses Node output')
    const packed = zlib.brotliCompressSync(text, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT } })
    assert(Buffer.isBuffer(packed) && packed.length < text.length, `packed ${packed.length}`)
    assert(zlib.brotliDecompressSync(packed).toString() === text, 'round trip')
    const viaCallback = await new Promise((resolve, reject) => zlib.brotliCompress(text, (error, result) => (error ? reject(error) : resolve(result))))
    assert(zlib.brotliDecompressSync(viaCallback).toString() === text, 'callback form')
    const chunks = []
    await pipeline(
      Readable.from([Buffer.from(text.slice(0, 30)), Buffer.from(text.slice(30))]),
      zlib.createBrotliCompress(),
      zlib.createBrotliDecompress(),
      new Writable({
        write(chunk, encoding, callback) {
          chunks.push(chunk)
          callback()
        },
      }),
    )
    assert(Buffer.concat(chunks).toString() === text, 'streams')
    let bad
    try {
      zlib.brotliDecompressSync(Buffer.from('this is not brotli data'))
    } catch (error) {
      bad = error
    }
    assert(bad instanceof Error, 'bad data throws')
    return `${text.length} → ${packed.length} bytes`
  } },
  { id: "before-input-event: preventDefault() keeps the key from the page", run: () => withChildWindow(async (win) => {
    const contents = win.webContents
    await contents.executeJavaScript(`
      window.kitchenKeys = []
      window.addEventListener('keydown', (event) => window.kitchenKeys.push(event.key))
      true
    `)
    const inputs = []
    contents.on('before-input-event', (event, input) => {
      inputs.push(`${input.type}:${input.key}`)
      if (input.type === 'keyDown' && input.key === 'x') event.preventDefault()
    })
    // The page learns asynchronously that the main process listens.
    await sleep(300)
    if (isElectron) win.focus()
    for (const keyCode of ['x', 'y']) {
      contents.sendInputEvent({ type: 'keyDown', keyCode })
      contents.sendInputEvent({ type: 'keyUp', keyCode })
    }
    let keys = []
    for (let i = 0; i < 40 && !keys.includes('y'); i++) {
      await sleep(50)
      keys = await contents.executeJavaScript('window.kitchenKeys')
    }
    assert(inputs.includes('keyDown:x') && inputs.includes('keyDown:y'), `main saw ${JSON.stringify(inputs)}`)
    assert(keys.includes('y'), `the page saw ${JSON.stringify(keys)}`)
    assert(!keys.includes('x'), `x was prevented, but the page saw ${JSON.stringify(keys)}`)
    return `main: ${inputs.filter((i) => i.startsWith('keyDown')).join(' ')}; page: ${keys.join('')}`
  }, isElectron ? { show: true } : {}) },
  { id: 'webContents: page-favicon-updated, did-frame-finish-load, did-frame-navigate', run: async () => {
    const win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: { preload: path.join(dirname, 'preload.mjs'), sandbox: false } })
    try {
      const frameLoad = waitFor(win.webContents, 'did-frame-finish-load', 10000)
      const frameNavigate = waitFor(win.webContents, 'did-frame-navigate', 10000)
      const loaded = waitFor(win.webContents, 'did-finish-load', 10000)
      win.loadFile(path.join(dirname, '../child.html'))
      const [, isMainFrame] = await frameLoad
      assert(isMainFrame === true, `isMainFrame ${isMainFrame}`)
      const [, url, , , navigatedMainFrame] = await frameNavigate
      assert(String(url).includes('child.html') && navigatedMainFrame === true, `${url} ${navigatedMainFrame}`)
      await loaded
      const favicon = waitFor(win.webContents, 'page-favicon-updated', 8000)
      await win.webContents.executeJavaScript(`
        const link = document.createElement('link')
        link.rel = 'icon'
        link.href = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
        document.head.append(link)
        true
      `)
      const [, favicons] = await favicon
      assert(Array.isArray(favicons) && favicons.some((href) => href.startsWith('data:image/png')), JSON.stringify(favicons).slice(0, 80))
      assert(win.webContents.isCurrentlyAudible() === false, 'nothing plays')
      return `${favicons.length} favicon(s), main frame`
    } finally {
      win.destroy()
    }
  } },
  { id: 'did-fail-load for a refused connection (loadURL rejects)', run: async () => {
    // A port nothing listens on: taken from a server that is closed again.
    const probe = http.createServer()
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${probe.address().port}/refused`
    await new Promise((resolve) => probe.close(resolve))
    const win = new BrowserWindow({ show: false, width: 320, height: 240 })
    try {
      const failed = waitFor(win.webContents, 'did-fail-load', 15000)
      let finished = false
      win.webContents.on('did-finish-load', () => (finished = true))
      let rejection = null
      const loading = win.loadURL(url).catch((error) => (rejection = error))
      const [, errorCode, errorDescription, validatedURL, isMainFrame] = await failed
      await loading
      assert(errorCode === -102 && errorDescription === 'ERR_CONNECTION_REFUSED', `${errorCode} ${errorDescription}`)
      assert(String(validatedURL).startsWith(url) && isMainFrame === true, `${validatedURL} ${isMainFrame}`)
      assert(rejection && rejection.code === 'ERR_CONNECTION_REFUSED' && rejection.errno === -102, `loadURL: ${rejection?.code} ${rejection?.errno}`)
      await sleep(300)
      assert(finished === false, 'no did-finish-load for the failed load')
      // The window still loads pages afterwards.
      await win.loadFile(path.join(dirname, '../child.html'))
      assert(finished === true, 'a later load finishes')
      return `${errorDescription} (${errorCode})`
    } finally {
      win.destroy()
    }
  } },
  { id: 'BrowserWindow: property forms of its flags, always-on-top-changed', run: async () => {
    const win = new BrowserWindow({ show: false, width: 300, height: 200 })
    try {
      win.closable = false
      win.minimizable = false
      win.maximizable = false
      win.focusable = true
      assert(win.isClosable() === false && win.closable === false, 'closable')
      assert(win.isMinimizable() === false && win.minimizable === false, 'minimizable')
      assert(win.isMaximizable() === false && win.maximizable === false, 'maximizable')
      win.movable = false
      assert(win.movable === false && win.isMovable() === false, 'movable')
      assert(typeof win.shadow === 'boolean' && typeof win.kiosk === 'boolean' && typeof win.fullScreenable === 'boolean', 'shadow / kiosk / fullScreenable')
      assert(typeof win.menuBarVisible === 'boolean' && typeof win.visibleOnAllWorkspaces === 'boolean', 'menuBarVisible / visibleOnAllWorkspaces')
      win.accessibleTitle = 'Kitchen'
      assert(win.accessibleTitle === 'Kitchen', 'accessibleTitle')
      const changed = waitFor(win, 'always-on-top-changed')
      win.setAlwaysOnTop(true)
      const [, onTop] = await changed
      assert(onTop === true && win.isAlwaysOnTop() === true, `always on top: ${onTop}`)
      // Windows and macOS only; Linux reports 1, as Electron documents.
      win.setOpacity(0.8)
      assert(win.getOpacity() === (process.platform === 'linux' ? 1 : 0.8), `opacity ${win.getOpacity()}`)
      // Accepted on every platform (applies on macOS / Windows 11).
      win.setVibrancy('sidebar')
      win.setBackgroundMaterial('mica')
      return `closable ${win.closable}, opacity ${win.getOpacity()}`
    } finally {
      win.destroy()
    }
  } },
  { id: 'app.getFileIcon / getApplicationNameForProtocol / isHardwareAccelerationEnabled', run: async () => {
    const file = path.join(os.tmpdir(), `kitchen-icon-${process.pid}.txt`)
    fs.writeFileSync(file, 'icon?')
    try {
      const icon = await app.getFileIcon(file, { size: 'normal' })
      assert(typeof icon.isEmpty === 'function' && typeof icon.toPNG === 'function', 'a NativeImage')
      const size = icon.getSize()
      // Empty where the system has no icon theme (a bare CI machine).
      assert(icon.isEmpty() || (size.width > 0 && size.height > 0), JSON.stringify(size))
      const name = app.getApplicationNameForProtocol('https://')
      assert(typeof name === 'string', 'a string, empty without a default browser')
      assert(typeof app.isHardwareAccelerationEnabled() === 'boolean', 'isHardwareAccelerationEnabled')
      return `icon ${icon.isEmpty() ? 'empty (no icon theme)' : `${size.width} × ${size.height}`}, https: ${name || '(none)'}`
    } finally {
      fs.unlinkSync(file)
    }
  } },
  { id: 'net.resolveHost / session.resolveHost', run: async () => {
    const { endpoints } = await net.resolveHost('localhost')
    assert(endpoints.length > 0 && endpoints.every((e) => e.family === 'ipv4' || e.family === 'ipv6'), JSON.stringify(endpoints))
    assert(endpoints.some((e) => e.address === '127.0.0.1' || e.address === '::1'), JSON.stringify(endpoints))
    const viaSession = await session.defaultSession.resolveHost('localhost')
    assert(viaSession.endpoints.length > 0, 'session.resolveHost')
    let missing
    try {
      await net.resolveHost('kitchen-sink-no-such-host.invalid')
    } catch (error) {
      missing = error
    }
    assert(missing instanceof Error, 'an unknown host rejects')
    return endpoints.map((e) => e.address).join(', ')
  } },
  { id: 'globalShortcut.setSuspended', run: () => {
    assert(globalShortcut.isSuspended() === false, 'not suspended at first')
    globalShortcut.setSuspended(true)
    assert(globalShortcut.isSuspended() === true, 'suspended')
    globalShortcut.setSuspended(false)
    assert(globalShortcut.isSuspended() === false, 'resumed')
    return 'suspended and resumed'
  } },
]
