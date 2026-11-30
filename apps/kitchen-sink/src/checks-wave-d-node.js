// Checks for the long tail of the Node layer: fs.cp / opendir / glob /
// readv / writev / openAsBlob, the v8, cluster and inspector modules, and
// the smaller additions to util, url, events, path, stream and assert.
// Same shape as checks.js and, like it, runs unchanged on Electron (Node 22
// or later) and on Tauri: only what real Node does is checked (v8.serialize's
// bytes, for one, are V8's own format there and tauri-electron's here, so
// only the round trip is).
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import v8 from 'node:v8'
import cluster from 'node:cluster'
import inspector from 'node:inspector'
import util from 'node:util'
import url from 'node:url'
import events from 'node:events'
import stream from 'node:stream'
import assert from 'node:assert'
import { Buffer } from 'node:buffer'

function check(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function caught(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('expected an error')
}

/** Run `fn` with a small tree under os.tmpdir(), removed afterwards. */
async function withTree(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitchen-wave-d-'))
  try {
    fs.mkdirSync(path.join(dir, 'src', 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'a.js'), 'a')
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b')
    fs.writeFileSync(path.join(dir, 'src', 'c.js'), 'c')
    fs.writeFileSync(path.join(dir, 'src', 'sub', 'd.js'), 'd')
    fs.writeFileSync(path.join(dir, 'src', 'sub', 'e.md'), 'e')
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Paths with `/` on every platform, sorted (glob and readdir orders differ between platforms). */
const listed = (paths) => paths.map((p) => p.split(path.sep).join('/')).sort().join(' ')

export const waveDNodeChecks = [
  { id: 'fs.cp (recursive, filter, errors)', run: () => withTree(async (dir) => {
    const src = path.join(dir, 'src')
    fs.cpSync(src, path.join(dir, 'copy'), { recursive: true })
    check(listed(fs.readdirSync(path.join(dir, 'copy'), { recursive: true })) === 'c.js sub sub/d.js sub/e.md', listed(fs.readdirSync(path.join(dir, 'copy'), { recursive: true })))
    check(fs.readFileSync(path.join(dir, 'copy', 'sub', 'd.js'), 'utf8') === 'd', 'copied content')
    await fsp.cp(src, path.join(dir, 'filtered'), { recursive: true, filter: async (from) => !from.endsWith('.md') })
    check(listed(fs.readdirSync(path.join(dir, 'filtered'), { recursive: true })) === 'c.js sub sub/d.js', 'filter')
    // An existing file is kept with force: false, and reported with errorOnExist.
    fs.writeFileSync(path.join(dir, 'copy', 'c.js'), 'changed')
    fs.cpSync(src, path.join(dir, 'copy'), { recursive: true, force: false })
    check(fs.readFileSync(path.join(dir, 'copy', 'c.js'), 'utf8') === 'changed', 'force: false keeps the file')
    const exists = await fsp.cp(path.join(dir, 'a.js'), path.join(dir, 'b.txt'), { force: false, errorOnExist: true }).catch((error) => error)
    check(exists?.code === 'ERR_FS_CP_EEXIST', `errorOnExist: ${exists?.code}`)
    await new Promise((resolve, reject) => fs.cp(path.join(dir, 'a.js'), path.join(dir, 'made', 'deep', 'a.js'), (error) => (error ? reject(error) : resolve())))
    check(fs.readFileSync(path.join(dir, 'made', 'deep', 'a.js'), 'utf8') === 'a', 'cp creates the parent directories')
    const notRecursive = caught(() => fs.cpSync(src, path.join(dir, 'never')))
    const intoItself = caught(() => fs.cpSync(src, path.join(src, 'sub', 'again'), { recursive: true }))
    check(notRecursive.code === 'ERR_FS_EISDIR' && intoItself.code === 'ERR_FS_CP_EINVAL', `${notRecursive.code} ${intoItself.code}`)
    return `${notRecursive.code}, ${intoItself.code}, ${exists.code}`
  }) },
  { id: 'fs.opendir (Dir: read, readSync, for await)', run: () => withTree(async (dir) => {
    const opened = fs.opendirSync(dir)
    check(opened instanceof fs.Dir && opened.path === dir, 'a Dir of the path')
    const names = []
    for (let entry = opened.readSync(); entry; entry = opened.readSync()) names.push(`${entry.name}${entry.isDirectory() ? '/' : ''}`)
    check(names.sort().join(' ') === 'a.js b.txt src/', names.join(' '))
    check((await opened.read()) === null, 'null at the end')
    opened.closeSync()
    check(caught(() => opened.readSync()).code === 'ERR_DIR_CLOSED', 'closed')
    const all = []
    for await (const entry of await fsp.opendir(dir, { recursive: true })) all.push(path.relative(dir, path.join(entry.parentPath, entry.name)))
    check(listed(all) === 'a.js b.txt src src/c.js src/sub src/sub/d.js src/sub/e.md', listed(all))
    const missing = caught(() => fs.opendirSync(path.join(dir, 'nope')))
    check(missing.code === 'ENOENT', missing.code)
    return `${names.length} entries, ${all.length} with recursive`
  }) },
  { id: 'fs.glob (sync, promises, callback, exclude, withFileTypes)', run: () => withTree(async (dir) => {
    const glob = (pattern, options) => listed(fs.globSync(pattern, { cwd: dir, ...options }))
    check(glob('*.js') === 'a.js', glob('*.js'))
    check(glob('**/*.js') === 'a.js src/c.js src/sub/d.js', glob('**/*.js'))
    check(glob('src/**/*.{js,md}') === 'src/c.js src/sub/d.js src/sub/e.md', glob('src/**/*.{js,md}'))
    check(glob('{a,b}.*') === 'a.js b.txt' && glob('?.[jt]*') === 'a.js b.txt', 'braces, ? and classes')
    check(glob('src/*/') === 'src/sub' && glob('nope/*') === '', 'directories only, no match')
    check(glob('**/*.js', { exclude: (name) => name === 'sub' }) === 'a.js src/c.js', 'exclude')
    const dirents = fs.globSync('src/*', { cwd: dir, withFileTypes: true })
    check(dirents.length === 2 && dirents.every((entry) => entry instanceof fs.Dirent), 'withFileTypes')
    check(dirents.find((entry) => entry.name === 'sub').isDirectory(), 'Dirent of a directory')
    const iterated = []
    for await (const match of fsp.glob('**/*.md', { cwd: dir })) iterated.push(match)
    check(listed(iterated) === 'src/sub/e.md', listed(iterated))
    const called = await new Promise((resolve, reject) => fs.glob('*.txt', { cwd: dir }, (error, matches) => (error ? reject(error) : resolve(matches))))
    check(listed(called) === 'b.txt', listed(called))
    check(path.matchesGlob('src/sub/d.js', 'src/**/*.js') && !path.matchesGlob('src/.hidden.js', 'src/*.js'), 'path.matchesGlob')
    return glob('**/*.js')
  }) },
  { id: 'fs.readv / writev / openAsBlob', run: () => withTree(async (dir) => {
    const file = path.join(dir, 'vectors.bin')
    const fd = fs.openSync(file, 'w+')
    try {
      check(fs.writevSync(fd, [Buffer.from('hello '), new Uint8Array([119, 111, 114]), Buffer.from('ld')]) === 11, 'writevSync')
      const written = await new Promise((resolve, reject) => fs.writev(fd, [Buffer.from('HEL')], 0, (error, count) => (error ? reject(error) : resolve(count))))
      check(written === 3, `writev: ${written}`)
      const buffers = [Buffer.alloc(5), Buffer.alloc(1), Buffer.alloc(20)]
      check(fs.readvSync(fd, buffers, 0) === 11, 'readvSync')
      check(buffers[0].toString() === 'HELlo' && buffers[2].subarray(0, 5).toString() === 'world', buffers.map(String).join('|'))
      const read = await new Promise((resolve, reject) => fs.readv(fd, [Buffer.alloc(2), Buffer.alloc(2)], 6, (error, count, filled) => (error ? reject(error) : resolve(Buffer.concat(filled).toString()))))
      check(read === 'worl', read)
    } finally {
      fs.closeSync(fd)
    }
    const handle = await fsp.open(file, 'r')
    try {
      const { bytesRead, buffers } = await handle.readv([Buffer.alloc(3), Buffer.alloc(3)], 0)
      check(bytesRead === 6 && Buffer.concat(buffers).toString() === 'HELlo ', 'FileHandle#readv')
    } finally {
      await handle.close()
    }
    const blob = await fs.openAsBlob(file, { type: 'text/plain' })
    check(blob instanceof Blob && blob.size === 11 && blob.type === 'text/plain', `${blob.size} ${blob.type}`)
    check((await blob.text()) === 'HELlo world', await blob.text())
    return await blob.text()
  }) },
  { id: 'v8 (serialize round trip, heap statistics), cluster, inspector', run: () => {
    const value = { text: 'héllo', list: [1, -0, NaN, 10n, undefined, null], date: new Date(0), map: new Map([['k', new Set([1])]]), bytes: new Uint8Array([1, 2, 3]), error: new RangeError('boom') }
    value.self = value
    const bytes = v8.serialize(value)
    check(Buffer.isBuffer(bytes) && bytes.length > 0, 'serialize returns a Buffer')
    const copy = v8.deserialize(bytes)
    check(copy !== value && copy.self === copy, 'cycles survive')
    check(copy.text === 'héllo' && Object.is(copy.list[1], -0) && Number.isNaN(copy.list[2]) && copy.list[3] === 10n && copy.list[4] === undefined, 'primitives')
    check(copy.date instanceof Date && copy.date.getTime() === 0 && copy.map.get('k').has(1), 'Date, Map, Set')
    check(copy.bytes instanceof Uint8Array && copy.bytes.join() === '1,2,3', 'typed array')
    check(copy.error instanceof RangeError && copy.error.message === 'boom', 'Error')
    check(/could not be cloned/.test(caught(() => v8.serialize(() => {})).message), 'functions are not cloned')
    const heap = v8.getHeapStatistics()
    for (const key of ['total_heap_size', 'used_heap_size', 'heap_size_limit', 'total_available_size']) check(typeof heap[key] === 'number', key)
    check(Array.isArray(v8.getHeapSpaceStatistics()) && typeof v8.cachedDataVersionTag() === 'number', 'statistics')
    check(cluster.isPrimary === true && cluster.isWorker === false && typeof cluster.on === 'function', 'cluster is a primary EventEmitter')
    check(typeof inspector.url === 'function' && typeof inspector.Session === 'function', 'inspector')
    if (inspector.url() === undefined) check(caught(() => inspector.waitForDebugger()).code === 'ERR_INSPECTOR_NOT_ACTIVE', 'waitForDebugger when inactive')
    return `${bytes.length} bytes, ${Object.keys(heap).length} heap statistics`
  } },
  { id: 'util.parseArgs / MIMEType / parseEnv / system errors', run: () => {
    const { values, positionals } = util.parseArgs({
      args: ['-v', '--name=kitchen', '-I', 'a', '-I', 'b', 'file.txt', '--no-color'],
      options: { verbose: { type: 'boolean', short: 'v' }, name: { type: 'string' }, include: { type: 'string', short: 'I', multiple: true }, color: { type: 'boolean', default: true }, level: { type: 'string', default: 'info' } },
      allowPositionals: true,
      allowNegative: true,
    })
    check(values.verbose === true && values.name === 'kitchen' && values.include.join() === 'a,b' && values.color === false && values.level === 'info', JSON.stringify(values))
    check(positionals.join() === 'file.txt', positionals.join())
    check(caught(() => util.parseArgs({ args: ['--nope'], options: {} })).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION', 'unknown option')
    const mime = new util.MIMEType('Text/HTML; Charset="utf-8"; q=1')
    check(mime.essence === 'text/html' && mime.params.get('charset') === 'utf-8' && String(mime) === 'text/html;charset=utf-8;q=1', String(mime))
    check(caught(() => new util.MIMEType('nope')).code === 'ERR_INVALID_MIME_SYNTAX', 'invalid MIME type')
    const env = util.parseEnv('A=1\n# comment\nB="two words"\nexport C=3 # trailing\n')
    check(env.A === '1' && env.B === 'two words' && env.C === '3', JSON.stringify(env))
    check(util.getSystemErrorName(-2) === 'ENOENT' && util.getSystemErrorMap().get(-2)[1] === 'no such file or directory', 'system error table')
    // (Not the function's name: a production build may have renamed it.)
    const site = util.getCallSites(1)[0]
    check(typeof site.functionName === 'string' && typeof site.scriptName === 'string' && site.lineNumber > 0, JSON.stringify(site))
    return `${String(mime)} ${JSON.stringify(values)}`
  } },
  { id: 'url / events / path / stream / assert fillers', run: async () => {
    check(url.domainToASCII('español.com') === 'xn--espaol-zwa.com' && url.domainToUnicode('xn--espaol-zwa.com') === 'español.com', url.domainToASCII('español.com'))
    check(url.domainToASCII('xn--iñvalid.com') === '', 'an invalid domain is the empty string')
    const options = url.urlToHttpOptions(new URL('https://user:p%40ss@example.com:8443/a?b=1#c'))
    check(options.hostname === 'example.com' && options.port === 8443 && options.path === '/a?b=1' && options.auth === 'user:p@ss', JSON.stringify(options))
    check(url.resolveObject('http://example.com/a/b', '../c').href === 'http://example.com/c', 'resolveObject')

    check(events.getMaxListeners(new EventTarget()) === events.defaultMaxListeners, 'getMaxListeners of an EventTarget')
    const emitter = new events.EventEmitterAsyncResource({ name: 'KitchenSink' })
    let got
    emitter.on('ping', (value) => (got = value))
    emitter.emit('ping', 7)
    check(got === 7 && typeof emitter.asyncId === 'number' && emitter.asyncResource.eventEmitter === emitter, 'EventEmitterAsyncResource')
    const controller = new AbortController()
    const waiting = events.once(emitter, 'never', { signal: controller.signal }).catch((error) => error)
    controller.abort()
    check((await waiting).name === 'AbortError', 'events.once with a signal')

    check(path.matchesGlob('a/b/c.txt', 'a/**/*.txt') && !path.matchesGlob('a/b/c.txt', 'a/*.txt'), 'path.matchesGlob')
    check(path.win32.matchesGlob('a\\b\\c.txt', 'a/*/c.{txt,md}'), 'path.win32.matchesGlob')

    const [left, right] = stream.duplexPair()
    const received = new Promise((resolve) => right.once('data', (chunk) => resolve(chunk.toString())))
    left.write('over the pair')
    check((await received) === 'over the pair', 'stream.duplexPair')
    left.destroy()
    right.destroy()

    assert.partialDeepStrictEqual({ a: 1, b: { c: [1, 2, 3], d: 4 } }, { b: { c: [1, 3] } })
    check(caught(() => assert.partialDeepStrictEqual({ a: 1 }, { a: 2 })).code === 'ERR_ASSERTION', 'partialDeepStrictEqual')
    return `${url.domainToASCII('español.com')} ${options.path}`
  } },
]
