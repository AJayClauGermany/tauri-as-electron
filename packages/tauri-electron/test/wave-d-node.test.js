import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import nodeFs from 'node:fs'
import os from 'node:os'
import nodePath from 'node:path'
import nodeUtil from 'node:util'
import nodeUrl from 'node:url'
import nodeEvents from 'node:events'
import nodeAssert from 'node:assert'
import nodeConstants from 'node:constants'
import { createRequire } from 'node:module'

// The long tail of the Node layer. fs runs end to end against a real
// temporary directory: the Rust side (the synchronous bridge and the
// node_fs command) is replaced by a fake that answers with Node's own fs,
// in the shapes node_fs.rs answers with. Everything else is compared with
// the real Node modules.
const state = vi.hoisted(() => ({ answer: null, calls: [] }))

vi.mock('../src/internal/runtime.js', async (importOriginal) => ({
  ...(await importOriginal()),
  inTauri: true,
  isPackagedBuild: () => false,
}))

vi.mock('../src/internal/native.js', async (importOriginal) => {
  const actual = await importOriginal()
  const json = (value) => new TextEncoder().encode(JSON.stringify(value))
  return {
    ...actual,
    hasFeature: () => true,
    syncRequestBytes(path, { query, body }) {
      const op = path.replace('node/fs/', '')
      const args = JSON.parse(decodeURIComponent(query.replace(/^a=/, '')))
      state.calls.push(op)
      const { status = 200, value, bytes } = state.answer(op, args, body)
      return { status, bytes: bytes ?? json(value ?? null) }
    },
    async native(command, frame) {
      expect(command).toBe('node_fs')
      const length = new DataView(frame.buffer).getUint32(0, true)
      const { op, args } = JSON.parse(new TextDecoder().decode(frame.slice(4, 4 + length)))
      const body = frame.slice(4 + length)
      state.calls.push(op)
      const { status = 200, value, bytes } = state.answer(op, args, body)
      if (status !== 200) throw value
      return (bytes ?? json(value ?? null)).buffer
    },
  }
})

const fs = await import('../src/node/fs.js')
const fsPromises = (await import('../src/node/fs-promises.js')).default
const { Buffer } = await import('../src/node/buffer.js')
const { nodeModules } = await import('../src/node/install.js')
const { requireShim, NODE_BUILTINS } = await import('../src/require.js')
const { default: Module } = await import('../src/node/module.js')

const realRequire = createRequire(import.meta.url)

/** What Rust answers (node_fs.rs), from Node's own fs. */
function realFs() {
  const C = nodeFs.constants
  const stats = (s) => ({
    dev: s.dev, ino: s.ino, mode: s.mode, nlink: s.nlink, uid: s.uid, gid: s.gid, rdev: s.rdev, size: s.size, blksize: s.blksize,
    blocks: s.blocks, atimeMs: s.atimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, birthtimeMs: s.birthtimeMs,
  })
  const kind = (d) =>
    d.isSymbolicLink() ? 'symlink' : d.isDirectory() ? 'dir' : d.isFile() ? 'file' : d.isFIFO() ? 'fifo' : d.isSocket() ? 'socket' : 'unknown'
  const at = (p) => (p === null || p === undefined ? null : p)
  const ops = {
    read: (a) => ({ bytes: new Uint8Array(nodeFs.readFileSync(a.path)) }),
    write: (a, body) => nodeFs.writeFileSync(a.path, body ?? new Uint8Array(), { flag: a.flag, mode: a.mode }),
    stat: (a) => ({ value: stats(nodeFs.statSync(a.path)) }),
    lstat: (a) => ({ value: stats(nodeFs.lstatSync(a.path)) }),
    exists: (a) => ({ value: nodeFs.existsSync(a.path) }),
    access: (a) => nodeFs.accessSync(a.path, a.mode),
    mkdir: (a) => ({ value: nodeFs.mkdirSync(a.path, { recursive: a.recursive, mode: a.mode }) ?? null }),
    readdir(a) {
      const out = []
      const queue = ['']
      for (let i = 0; i < queue.length; i++) {
        const entries = nodeFs.readdirSync(nodePath.join(a.path, queue[i]), { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))
        for (const entry of entries) {
          if (a.recursive && entry.isDirectory()) queue.push(nodePath.join(queue[i], entry.name))
          out.push({ name: entry.name, parent: queue[i], type: kind(entry) })
        }
        if (!a.recursive) break
      }
      return { value: out }
    },
    rm: (a) => nodeFs.rmSync(a.path, { recursive: a.recursive, force: a.force }),
    unlink: (a) => nodeFs.unlinkSync(a.path),
    rmdir: (a) => nodeFs.rmdirSync(a.path),
    rename: (a) => nodeFs.renameSync(a.path, a.dest),
    copyFile: (a) => nodeFs.copyFileSync(a.path, a.dest, a.mode),
    realpath: (a) => ({ value: nodeFs.realpathSync(a.path) }),
    chmod: (a) => nodeFs.chmodSync(a.path, a.mode),
    utimes: (a) => nodeFs.utimesSync(a.path, a.atime, a.mtime),
    readlink: (a) => ({ value: nodeFs.readlinkSync(a.path) }),
    symlink: (a) => nodeFs.symlinkSync(a.target, a.path, a.type),
    open(a) {
      const f = a.flags
      let flags = f.read && (f.write || f.append) ? C.O_RDWR : f.write || f.append ? C.O_WRONLY : C.O_RDONLY
      if (f.append) flags |= C.O_APPEND
      if (f.create || f.exclusive) flags |= C.O_CREAT
      if (f.exclusive) flags |= C.O_EXCL
      if (f.truncate && !f.exclusive) flags |= C.O_TRUNC
      return { value: nodeFs.openSync(a.path, flags, a.mode) }
    },
    close: (a) => nodeFs.closeSync(a.fd),
    fdRead(a) {
      const out = Buffer.alloc(a.length)
      const n = nodeFs.readSync(a.fd, out, 0, a.length, at(a.position))
      return { bytes: new Uint8Array(out.subarray(0, n)) }
    },
    fdWrite: (a, body) => ({ value: nodeFs.writeSync(a.fd, body, 0, body.byteLength, at(a.position)) }),
  }
  return (op, args, body) => {
    try {
      if (!ops[op]) throw new Error(`unexpected op ${op}`)
      return ops[op](args, body) ?? { value: null }
    } catch (error) {
      if (!error.code) throw error
      const syscall = op === 'readdir' ? 'scandir' : (error.syscall ?? op)
      return { status: 400, value: { code: error.code, errno: error.errno, syscall, path: error.path, dest: error.dest } }
    }
  }
}

/** What `run` throws (or rejects with). */
async function failure(run) {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('did not throw')
}

const callback = (run) => new Promise((resolve) => run((error, ...values) => resolve({ error, values })))

let dir
const at = (...parts) => nodePath.join(dir, ...parts)

/** Every path below `root`, with what it is (and a file's text, a link's target). */
function tree(root) {
  const out = {}
  for (const name of nodeFs.readdirSync(root, { recursive: true }).sort()) {
    const stat = nodeFs.lstatSync(nodePath.join(root, name))
    out[name] = stat.isSymbolicLink()
      ? `-> ${nodeFs.readlinkSync(nodePath.join(root, name)).replace(dir, '<tmp>')}`
      : stat.isDirectory() ? 'dir' : nodeFs.readFileSync(nodePath.join(root, name), 'utf8')
  }
  return out
}

beforeEach(() => {
  state.answer = realFs()
  state.calls = []
  dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'te-wave-d-'))
  nodeFs.mkdirSync(at('src/sub/deep'), { recursive: true })
  nodeFs.mkdirSync(at('src/.cache'))
  nodeFs.mkdirSync(at('lib'))
  for (const file of ['a.js', 'b.ts', '.dot.js', 'src/c.js', 'src/d.txt', 'src/[x].js', 'src/sub/e.js', 'src/sub/.env', 'src/sub/deep/f.js', 'src/.cache/g.js', 'lib/h.js']) {
    nodeFs.writeFileSync(at(file), `content of ${file}`)
  }
})

afterEach(() => nodeFs.rmSync(dir, { recursive: true, force: true }))

describe('fs.cp', () => {
  beforeEach(() => {
    nodeFs.symlinkSync('c.js', at('src/relative-link'))
    nodeFs.symlinkSync(at('src/d.txt'), at('src/absolute-link'))
    nodeFs.chmodSync(at('src/sub/e.js'), 0o640)
  })

  it('copies a tree like Node does: files, modes, links (sync, promise, callback)', async () => {
    nodeFs.cpSync(at('src'), at('real'), { recursive: true })
    fs.cpSync(at('src'), at('sync'), { recursive: true })
    await fsPromises.cp(at('src'), at('promise'), { recursive: true })
    expect((await callback((cb) => fs.cp(at('src'), at('cb'), { recursive: true }, cb))).error).toBeNull()
    const expected = tree(at('real'))
    expect(expected['relative-link']).toBe('-> <tmp>/src/c.js') // Node makes relative links absolute
    for (const copy of ['sync', 'promise', 'cb']) expect(tree(at(copy)), copy).toEqual(expected)
    expect(nodeFs.statSync(at('sync/sub/e.js')).mode & 0o777).toBe(0o640)
    expect(nodeFs.statSync(at('sync/sub')).mode).toBe(nodeFs.statSync(at('real/sub')).mode)
    // A single file, into directories that do not exist yet.
    fs.cpSync(at('a.js'), at('new/deep/a.js'))
    expect(nodeFs.readFileSync(at('new/deep/a.js'), 'utf8')).toBe('content of a.js')
    // Copying over an existing copy overwrites (force is the default).
    nodeFs.writeFileSync(at('sync/c.js'), 'changed')
    fs.cpSync(at('src'), at('sync'), { recursive: true })
    expect(tree(at('sync'))).toEqual(expected)
  })

  it('honours verbatimSymlinks, dereference, preserveTimestamps and mode', async () => {
    nodeFs.cpSync(at('src'), at('real-verbatim'), { recursive: true, verbatimSymlinks: true })
    fs.cpSync(at('src'), at('verbatim'), { recursive: true, verbatimSymlinks: true })
    expect(tree(at('verbatim'))).toEqual(tree(at('real-verbatim')))
    expect(nodeFs.readlinkSync(at('verbatim/relative-link'))).toBe('c.js')

    // (Node 22's cpSync ignores dereference; its promise API does not.)
    await nodeFs.promises.cp(at('src'), at('real-deref'), { recursive: true, dereference: true })
    fs.cpSync(at('src'), at('deref-sync'), { recursive: true, dereference: true })
    expect(tree(at('deref-sync'))).toEqual(tree(at('real-deref')))
    await fsPromises.cp(at('src'), at('deref'), { recursive: true, dereference: true })
    expect(tree(at('deref'))).toEqual(tree(at('real-deref')))
    expect(nodeFs.lstatSync(at('deref/relative-link')).isFile()).toBe(true)

    nodeFs.utimesSync(at('a.js'), 1000, 2000)
    fs.cpSync(at('a.js'), at('timed.js'), { preserveTimestamps: true })
    expect(nodeFs.statSync(at('timed.js')).mtimeMs).toBe(2000_000)
    nodeFs.chmodSync(at('b.ts'), 0o444)
    nodeFs.utimesSync(at('b.ts'), 1000, 3000)
    fs.cpSync(at('b.ts'), at('read-only.ts'), { preserveTimestamps: true })
    expect(nodeFs.statSync(at('read-only.ts'))).toMatchObject({ mtimeMs: 3000_000, mode: nodeFs.statSync(at('b.ts')).mode })

    // mode is copyFile's: COPYFILE_EXCL passes because an existing target is removed first, as in Node.
    fs.cpSync(at('a.js'), at('timed.js'), { mode: fs.constants.COPYFILE_EXCL })
  })

  it('filters with a function: sync in cpSync, sync or async otherwise', async () => {
    const seen = []
    const filter = (src, dest) => {
      seen.push([nodePath.relative(dir, src), nodePath.relative(dir, dest)])
      return nodePath.basename(src) !== 'sub'
    }
    nodeFs.cpSync(at('src'), at('real'), { recursive: true, filter: (src) => nodePath.basename(src) !== 'sub' })
    fs.cpSync(at('src'), at('sync'), { recursive: true, filter })
    expect(tree(at('sync'))).toEqual(tree(at('real')))
    expect(seen[0]).toEqual(['src', 'sync'])
    expect(seen).toContainEqual(['src/c.js', 'sync/c.js'])
    expect(seen.some(([src]) => src.startsWith('src/sub/'))).toBe(false)
    await fsPromises.cp(at('src'), at('promise'), { recursive: true, filter: async (src) => nodePath.basename(src) !== 'sub' })
    expect(tree(at('promise'))).toEqual(tree(at('real')))
    fs.cpSync(at('src'), at('nothing'), { recursive: true, filter: () => false })
    expect(nodeFs.existsSync(at('nothing'))).toBe(false)
    const ours = await failure(() => fs.cpSync(at('src'), at('x'), { recursive: true, filter: async () => true }))
    const real = await failure(() => nodeFs.cpSync(at('src'), at('y'), { recursive: true, filter: async () => true }))
    expect({ code: ours.code, message: ours.message, name: ours.name }).toEqual({ code: real.code, message: real.message, name: real.name })
  })

  it('keeps existing files with force: false, and reports them with errorOnExist', async () => {
    nodeFs.writeFileSync(at('existing.js'), 'keep')
    fs.cpSync(at('a.js'), at('existing.js'), { force: false })
    expect(nodeFs.readFileSync(at('existing.js'), 'utf8')).toBe('keep')
    const options = { force: false, errorOnExist: true }
    const real = await failure(() => nodeFs.promises.cp(at('a.js'), at('existing.js'), options))
    for (const run of [
      () => fs.cpSync(at('a.js'), at('existing.js'), options),
      () => fsPromises.cp(at('a.js'), at('existing.js'), options),
      async () => {
        const { error } = await callback((cb) => fs.cp(at('a.js'), at('existing.js'), options, cb))
        throw error
      },
    ]) {
      const ours = await failure(run)
      expect(ours.code).toBe('ERR_FS_CP_EEXIST')
      expect({ name: ours.name, message: ours.message, errno: ours.errno, syscall: ours.syscall, path: ours.path, info: ours.info }).toEqual({
        name: real.name, message: real.message, errno: real.errno, syscall: real.syscall, path: real.path, info: real.info,
      })
    }
  })

  it("refuses what Node refuses, with Node's errors", async () => {
    nodeFs.mkdirSync(at('links'))
    nodeFs.mkdirSync(at('links2'))
    nodeFs.symlinkSync(at('src/sub'), at('links/l'))
    nodeFs.symlinkSync(at('src'), at('links2/l'))
    const cases = {
      'a directory without recursive': [at('src'), at('dst')],
      'onto itself': [at('src'), at('src'), { recursive: true }],
      'a file onto itself': [at('a.js'), at('a.js')],
      'into itself': [at('src'), at('src/sub/copy'), { recursive: true }],
      'a directory over a file': [at('src'), at('a.js'), { recursive: true }],
      'a file over a directory': [at('a.js'), at('src')],
      'a missing source': [at('nope'), at('dst')],
      'a link over a link into it': [at('links'), at('links2'), { recursive: true }],
      'dereference with verbatimSymlinks': [at('src'), at('dst'), { dereference: true, verbatimSymlinks: true }],
      'options that are not an object': [at('src'), at('dst'), 5],
      'a recursive that is not a boolean': [at('src'), at('dst'), { recursive: 1 }],
      'a filter that is not a function': [at('src'), at('dst'), { filter: 1 }],
      'a mode that is not a number': [at('src'), at('dst'), { mode: 'x' }],
    }
    for (const [name, args] of Object.entries(cases)) {
      // Node's promise API carries the messages of its JavaScript implementation, which this follows.
      const real = await failure(() => nodeFs.promises.cp(...args))
      const realSync = await failure(() => nodeFs.cpSync(...args))
      const sync = await failure(() => fs.cpSync(...args))
      const promised = await failure(() => fsPromises.cp(...args))
      expect(sync.code, name).toBe(realSync.code)
      expect({ code: sync.code, message: sync.message, name: sync.name, path: sync.path }, name).toEqual({ code: real.code, message: real.message, name: real.name, path: real.path })
      expect({ code: promised.code, message: promised.message }, name).toEqual({ code: real.code, message: real.message })
    }
    expect((await failure(() => fs.cpSync(at('links'), at('links2'), { recursive: true }))).code).toBe('ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY')
    expect((await failure(() => fs.cpSync(at('links2'), at('links'), { recursive: true }))).code).toBe('ERR_FS_CP_EINVAL')
    expect(() => fs.cp(at('a.js'), at('b.js'))).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    expect(nodeFs.readlinkSync(at('links2/l'))).toBe(at('src')) // nothing was replaced
    expect(nodeFs.readFileSync(at('a.js'), 'utf8')).toBe('content of a.js')
  })
})

describe('fs.opendir', () => {
  it('reads Dirents with read(), readSync() and for await, then is closed', async () => {
    const real = nodeFs.readdirSync(dir, { withFileTypes: true }).map((entry) => [entry.name, entry.isDirectory(), entry.parentPath]).sort()
    const opened = fs.opendirSync(dir)
    expect(opened).toBeInstanceOf(fs.Dir)
    expect(opened.path).toBe(dir)
    const sync = []
    for (let entry = opened.readSync(); entry; entry = opened.readSync()) {
      expect(entry).toBeInstanceOf(fs.Dirent)
      sync.push([entry.name, entry.isDirectory(), entry.parentPath])
    }
    expect(sync.sort()).toEqual(real)
    expect(opened.readSync()).toBeNull()
    expect(await opened.read()).toBeNull()
    opened.closeSync()

    const iterated = []
    const second = await fsPromises.opendir(dir)
    for await (const entry of second) iterated.push([entry.name, entry.isDirectory(), entry.parentPath])
    expect(iterated.sort()).toEqual(real)
    expect((await failure(() => second.read())).code).toBe('ERR_DIR_CLOSED')

    const { error, values } = await callback((cb) => fs.opendir(dir, cb))
    expect(error).toBeNull()
    const third = values[0]
    const first = await callback((cb) => third.read(cb))
    expect(first.values[0].name).toBe(real[0][0])
    expect((await third.read()).name).toBe(real[1][0])
    expect((await callback((cb) => third.close(cb))).error).toBeNull()
  })

  it('lists the whole tree with recursive', async () => {
    const real = []
    for await (const entry of await nodeFs.promises.opendir(at('src'), { recursive: true })) real.push(nodePath.join(entry.parentPath, entry.name))
    const ours = []
    for await (const entry of await fsPromises.opendir(at('src'), { recursive: true })) ours.push(nodePath.join(entry.parentPath, entry.name))
    expect(ours.sort()).toEqual(real.sort())
    expect(ours).toContain(at('src/sub/deep/f.js'))
    const names = fs.opendirSync(at('src'), { encoding: 'buffer' })
    expect(Buffer.isBuffer(names.readSync().name)).toBe(true)
    names.closeSync()
  })

  it("fails like Node's: closed handles, concurrent use, bad paths and options", async () => {
    const real = nodeFs.opendirSync(dir)
    const ours = fs.opendirSync(dir)
    real.closeSync()
    ours.closeSync()
    for (const run of [(d) => d.readSync(), (d) => d.closeSync(), (d) => d.read(), (d) => d.close()]) {
      const [a, b] = [await failure(() => run(ours)), await failure(() => run(real))]
      expect({ code: a.code, message: a.message, name: a.name }).toEqual({ code: b.code, message: b.message, name: b.name })
    }
    const busy = fs.opendirSync(dir)
    const pending = busy.read()
    expect(() => busy.readSync()).toThrow(expect.objectContaining({ code: 'ERR_DIR_CONCURRENT_OPERATION' }))
    await pending
    busy[Symbol.dispose ?? Symbol.for('nodejs.dispose')]()
    expect(() => busy.readSync()).toThrow(expect.objectContaining({ code: 'ERR_DIR_CLOSED' }))
    for (const args of [[at('nope')], [at('a.js')], [dir, { bufferSize: 0 }], [dir, { encoding: 'zz' }]]) {
      const [a, b] = [await failure(() => fs.opendirSync(...args)), await failure(() => nodeFs.opendirSync(...args))]
      expect({ code: a.code, syscall: a.syscall, name: a.name }, String(args)).toEqual({ code: b.code, syscall: b.syscall, name: b.name })
      expect((await failure(() => fsPromises.opendir(...args))).code).toBe(b.code)
    }
    expect(() => fs.opendir(dir)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    // Leaving a for await loop early closes the Dir too.
    const left = fs.opendirSync(dir)
    for await (const entry of left) if (entry) break
    expect(() => left.readSync()).toThrow(expect.objectContaining({ code: 'ERR_DIR_CLOSED' }))
  })
})

describe('fs.glob', () => {
  const PATTERNS = [
    '*', '*.js', '**/*.js', 'src/**', 'src/**/', '**/', '*/', 'src/*/', '{a,b}.*', 'src/{c,d}.*', 'src/**/*.{js,txt}', '?.js', '[ab].*', '[!a].*',
    'src/[[]x].js', './*.js', './src/../*.js', 'src/../a.js', '.*', '.*/*', '**/.*', 'src/sub', 'src/sub/', 'nope', 'nope/*', '', 'a.js', 'src',
    '**/deep/**', '**/**/f.js', 'src/**/**/*.js', '*/**/e.js', '**/sub/*', '*.{js,ts}', '{src,lib}/*.js', 'src/*', '**/*', '+(a|b).*', '!(a).js',
    'a.j[r-t]', 'src/.', 'src/./c.js', '{a.js,src/c.js}', '{a,src/{c,sub/e}}.js', '*.j{s,}', '**', 'src/sub/../*.js', 'src/.cache/*', 'src//c.js',
    'SRC/*.js', 'lib/**/h.js', '*/*/*/*.js',
  ]

  it('finds what Node finds (sync, promise iterator, callback)', async () => {
    for (const pattern of PATTERNS) {
      const real = nodeFs.globSync(pattern, { cwd: dir }).sort()
      expect(fs.globSync(pattern, { cwd: dir }).sort(), pattern).toEqual(real)
    }
    for (const pattern of ['*.js', 'src/**/*.js', ['*.js', 'src/*.js', 'a.*']]) {
      const real = nodeFs.globSync(pattern, { cwd: dir }).sort()
      expect(fs.globSync(pattern, { cwd: dir }).sort()).toEqual(real)
      const iterated = []
      const iterator = fsPromises.glob(pattern, { cwd: dir })
      expect(typeof iterator.next).toBe('function')
      for await (const match of iterator) iterated.push(match)
      expect(iterated.sort()).toEqual(real)
      const { error, values } = await callback((cb) => fs.glob(pattern, { cwd: dir }, cb))
      expect(error).toBeNull()
      expect(values[0].sort()).toEqual(real)
    }
    // Absolute patterns give absolute paths; cwd may be a file: URL.
    expect(fs.globSync(`${dir}/src/**/*.js`).sort()).toEqual(nodeFs.globSync(`${dir}/src/**/*.js`).sort())
    expect(fs.globSync('*.js', { cwd: nodeUrl.pathToFileURL(dir) })).toEqual(['a.js'])
    expect(fs.globSync('*', { cwd: at('missing') })).toEqual([])
    expect(fs.globSync('../*/a.js', { cwd: at('src') })).toEqual(nodeFs.globSync('../*/a.js', { cwd: at('src') }))
  })

  it('does not follow links or enter dot directories under **, and reads only what the pattern needs', () => {
    nodeFs.symlinkSync(at('lib'), at('src/liblink'))
    expect(fs.globSync('**/h.js', { cwd: dir })).toEqual(['lib/h.js'])
    expect(fs.globSync('src/liblink/*', { cwd: dir })).toEqual(nodeFs.globSync('src/liblink/*', { cwd: dir }))
    expect(fs.globSync('**/g.js', { cwd: dir })).toEqual([])
    state.calls = []
    fs.globSync('lib/*.js', { cwd: dir })
    expect(state.calls).toEqual(['readdir'])
    state.calls = []
    fs.globSync('lib/h.js', { cwd: dir })
    expect(state.calls).toEqual(['lstat'])
  })

  it('returns Dirents with withFileTypes and applies exclude', () => {
    const shape = (entries) => entries.map((entry) => [entry.parentPath, entry.name, entry.isDirectory(), entry.isFile()]).sort()
    for (const pattern of ['src/*', '**/e.js', 'src/sub', 'lib/h.js']) {
      const ours = fs.globSync(pattern, { cwd: dir, withFileTypes: true })
      expect(ours[0]).toBeInstanceOf(fs.Dirent)
      expect(shape(ours), pattern).toEqual(shape(nodeFs.globSync(pattern, { cwd: dir, withFileTypes: true })))
    }
    const byName = (name) => name === 'sub' || name === 'lib'
    expect(fs.globSync('**/*.js', { cwd: dir, exclude: byName }).sort()).toEqual(nodeFs.globSync('**/*.js', { cwd: dir, exclude: byName }).sort())
    const byDirent = (entry) => entry.name === 'sub'
    expect(shape(fs.globSync('**/*.js', { cwd: dir, withFileTypes: true, exclude: byDirent }))).toEqual(
      shape(nodeFs.globSync('**/*.js', { cwd: dir, withFileTypes: true, exclude: byDirent })),
    )
    for (const exclude of [['src/**'], ['**/*.js'], ['src/sub/**', 'lib/*']]) {
      expect(fs.globSync('**/*', { cwd: dir, exclude }).sort(), String(exclude)).toEqual(nodeFs.globSync('**/*', { cwd: dir, exclude }).sort())
    }
  })

  it('validates its arguments', async () => {
    for (const args of [[5], ['*', { exclude: 5 }], ['*', { cwd: 5 }]]) {
      const [a, b] = [await failure(() => fs.globSync(...args)), await failure(() => nodeFs.globSync(...args))]
      expect(a.code, String(args)).toBe(b.code)
    }
    expect(() => fs.glob('*')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
  })
})

describe('fs.readv / fs.writev / fs.openAsBlob', () => {
  it('reads into and writes from several buffers, like Node', async () => {
    const file = at('vectors.bin')
    const parts = () => [Buffer.from('hello '), new Uint8Array([119, 111, 114]), Buffer.from('ld!')]
    const realFd = nodeFs.openSync(at('real.bin'), 'w+')
    const fd = fs.openSync(file, 'w+')
    expect(fs.writevSync(fd, parts())).toBe(nodeFs.writevSync(realFd, parts()))
    expect(fs.writevSync(fd, [Buffer.from('HEL')], 0)).toBe(nodeFs.writevSync(realFd, [Buffer.from('HEL')], 0))
    expect(fs.writevSync(fd, [])).toBe(nodeFs.writevSync(realFd, []))
    const written = await callback((cb) => fs.writev(fd, [Buffer.from('?'), Buffer.from('!')], 11, cb))
    nodeFs.writevSync(realFd, [Buffer.from('?'), Buffer.from('!')], 11)
    expect(written.error).toBeNull()
    expect(written.values[0]).toBe(2)
    expect(written.values[1]).toHaveLength(2)
    expect(nodeFs.readFileSync(file, 'utf8')).toBe(nodeFs.readFileSync(at('real.bin'), 'utf8'))
    expect(nodeFs.readFileSync(file, 'utf8')).toBe('HELlo world?!')

    const buffers = () => [Buffer.alloc(3), new Uint16Array(2), Buffer.alloc(100)]
    const [ours, real] = [buffers(), buffers()]
    expect(fs.readvSync(fd, ours, 0)).toBe(nodeFs.readvSync(realFd, real, 0))
    expect(ours.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1'))).toEqual(
      real.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1')),
    )
    expect(ours[0].toString()).toBe('HEL')
    // Without a position: from the descriptor's own, which the read above did not move.
    const [next, realNext] = [[Buffer.alloc(4)], [Buffer.alloc(4)]]
    fs.readvSync(fd, [Buffer.alloc(0)], 0)
    expect(fs.readvSync(fd, next)).toBe(nodeFs.readvSync(realFd, realNext))
    expect(next[0].toString()).toBe(realNext[0].toString())
    const read = await callback((cb) => fs.readv(fd, [Buffer.alloc(2), Buffer.alloc(2)], 3, cb))
    expect(read.values[0]).toBe(4)
    expect(Buffer.concat(read.values[1]).toString()).toBe('lo w')
    expect(fs.readvSync(fd, [], 0)).toBe(0)
    for (const args of [[fd, 'x'], [fd, [1]], ['x', []]]) {
      const [a, b] = [await failure(() => fs.readvSync(...args)), await failure(() => nodeFs.readvSync(...args))]
      expect({ code: a.code, message: a.message }, String(args)).toEqual({ code: b.code, message: b.message })
      expect((await failure(() => fs.writevSync(...args))).code).toBe(b.code)
    }
    fs.closeSync(fd)
    nodeFs.closeSync(realFd)

    const handle = await fsPromises.open(file, 'r+')
    expect(await handle.writev([Buffer.from('ab'), Buffer.from('cd')], 0)).toMatchObject({ bytesWritten: 4 })
    const result = await handle.readv([Buffer.alloc(2), Buffer.alloc(3)], 0)
    expect(result.bytesRead).toBe(5)
    expect(Buffer.concat(result.buffers).toString()).toBe('abcdo')
    await handle.close()
    expect((await failure(() => handle.readv([Buffer.alloc(1)]))).code).toBe('EBADF')
  })

  it('openAsBlob resolves a Blob of the file', async () => {
    const blob = await fs.openAsBlob(at('a.js'), { type: 'text/javascript' })
    const real = await nodeFs.openAsBlob(at('a.js'), { type: 'text/javascript' })
    expect(blob).toBeInstanceOf(Blob)
    expect({ size: blob.size, type: blob.type, text: await blob.text() }).toEqual({ size: real.size, type: real.type, text: await real.text() })
    expect((await fs.openAsBlob(at('b.ts'))).type).toBe('')
    expect((await failure(() => fs.openAsBlob(at('nope')))).code).toBe('ENOENT')
    expect((await failure(() => fs.openAsBlob(at('a.js'), { type: 5 }))).code).toBe('ERR_INVALID_ARG_TYPE')
  })

  it('exports what was added, on the module object and fs/promises alike', () => {
    for (const name of ['cp', 'cpSync', 'opendir', 'opendirSync', 'Dir', 'readv', 'readvSync', 'writev', 'writevSync', 'glob', 'globSync', 'openAsBlob', 'FileReadStream', 'FileWriteStream']) {
      expect(fs.default[name], name).toBe(fs[name])
      expect(typeof fs[name], name).toBe(typeof nodeFs[name])
    }
    for (const name of ['cp', 'opendir', 'glob']) expect(fsPromises[name], name).toBe(fs.promises[name])
    // Added in wave E (D4's leftovers), with Node's shapes.
    for (const name of ['fchmod', 'fchmodSync', 'fchown', 'fchownSync', 'futimes', 'futimesSync', 'lchown', 'lchownSync', 'lutimes', 'lutimesSync', 'statfs', 'statfsSync', 'link', 'linkSync', 'chown', 'chownSync']) {
      expect(fs.default[name], name).toBe(fs[name])
      expect(typeof fs[name], name).toBe(typeof nodeFs[name])
    }
    for (const name of ['link', 'chown', 'lchown', 'lutimes', 'statfs']) expect(fsPromises[name], name).toBe(fs.promises[name])
  })
})

describe('v8, cluster, inspector: shims instead of stubs', () => {
  const v8 = nodeModules.v8
  const cluster = nodeModules.cluster
  const inspector = nodeModules.inspector
  const realV8 = realRequire('node:v8')
  const realCluster = realRequire('node:cluster')
  const realInspector = realRequire('node:inspector')

  it('are registered for require() and listed as built-ins', async () => {
    const { installNodeLayer } = await import('../src/node/install.js')
    installNodeLayer({ timers: false })
    for (const name of ['v8', 'cluster', 'inspector', 'inspector/promises']) {
      expect(requireShim(name), name).toBe(nodeModules[name])
      expect(requireShim(`node:${name}`), name).toBe(nodeModules[name])
      expect(Module.builtinModules).toContain(name)
      expect(Module.isBuiltin(`node:${name}`)).toBe(true)
      expect(NODE_BUILTINS[name], name).toBeNull() // implemented: no "use … instead" hint
      for (const key of Object.keys(realRequire(`node:${name}`)).filter((k) => !k.startsWith('_'))) expect(nodeModules[name], `${name}.${key}`).toHaveProperty(key)
    }
    // http2, wasi and repl are still stubs that explain themselves when used.
    expect(() => requireShim('http2').connect()).toThrow(expect.objectContaining({ name: 'NotImplementedError', reason: 'unsupported' }))
    expect(() => requireShim('wasi')).toThrow(expect.objectContaining({ name: 'NotImplementedError' }))
    expect((await import('../src/node/v8.js')).default).toBe(v8)
    expect((await import('../src/node/cluster.js')).default).toBe(cluster)
    expect((await import('../src/node/inspector-promises.js')).default).toBe(nodeModules['inspector/promises'])
  })

  it('v8.serialize / deserialize round-trip what structured clone copies', () => {
    const value = {
      text: 'héllo €', lone: '\ud800', numbers: [0, -0, NaN, Infinity, 2 ** 53, -1.5e300], big: -(2n ** 70n), nothing: [undefined, null], flags: [true, false],
      date: new Date(86400000), regexp: /x+/gi, map: new Map([[1, { k: 2 }], ['set', new Set([1, 'two'])]]), sparse: [, 1, , 2],
      error: new RangeError('boom', { cause: 'why' }), boxed: [new Number(3), new String('s')], bytes: new Uint8Array([1, 2, 255]),
      words: new Uint16Array([1, 65535]), floats: new Float64Array([1.5]), bigs: new BigInt64Array([-1n]), raw: new Uint8Array([9, 8]).buffer,
      view: new DataView(new Uint8Array([1, 2, 3]).buffer), long: 'x'.repeat(5000),
    }
    value.self = value
    value.shared = value.map
    const bytes = v8.serialize(value)
    expect(Buffer.isBuffer(bytes)).toBe(true)
    const copy = v8.deserialize(bytes)
    // The same as V8's own round trip, value by value.
    const real = realV8.deserialize(realV8.serialize(value))
    for (const key of Object.keys(value).filter((k) => k !== 'self' && k !== 'shared')) expect(nodeUtil.isDeepStrictEqual(copy[key], real[key]), key).toBe(true)
    expect(copy.self).toBe(copy)
    expect(copy.shared).toBe(copy.map)
    expect(copy.error).toBeInstanceOf(RangeError)
    expect(copy.error.cause).toBe('why')
    expect(1 in copy.sparse && !(0 in copy.sparse)).toBe(true)
    expect(Buffer.isBuffer(v8.deserialize(v8.serialize(Buffer.from('hi'))))).toBe(true)
    expect(v8.deserialize(v8.serialize(new (class Point { x = 1 })()))).toEqual({ x: 1 })
    const list = Array.from({ length: 5000 }, (_, i) => ({ i, name: `item ${i}` }))
    expect(v8.deserialize(v8.serialize(list))).toEqual(list)
    for (const bad of [() => {}, Symbol('s'), { f() {} }, new WeakMap(), Promise.resolve()]) {
      let message
      try {
        realV8.serialize(bad)
      } catch (error) {
        message = error.message
      }
      expect(() => v8.serialize(bad)).toThrow(message)
    }
  })

  it("v8's format is its own: V8's data is refused, as V8 refuses this one", () => {
    const invalid = 'Unable to deserialize cloned data due to invalid or unsupported version.'
    expect(() => v8.deserialize(realV8.serialize({ a: 1 }))).toThrow(invalid)
    expect(() => realV8.deserialize(v8.serialize({ a: 1 }))).toThrow(invalid)
    expect(() => v8.deserialize('x')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE', message: 'buffer must be a TypedArray or a DataView' }))
    expect(() => v8.deserialize(v8.serialize({ a: [1, 2, 3] }).subarray(0, 8))).toThrow('Unable to deserialize cloned data.')
  })

  it('v8.Serializer / Deserializer write and read values and raw data in order', () => {
    const serializer = new v8.Serializer()
    serializer.writeHeader()
    serializer.writeValue({ a: 1 })
    serializer.writeUint32(4000000000)
    serializer.writeUint64(1, 2)
    serializer.writeDouble(1.5)
    serializer.writeRawBytes(Buffer.from('xy'))
    const transferred = new ArrayBuffer(4)
    serializer.transferArrayBuffer(3, transferred)
    serializer.writeValue({ transferred })
    const deserializer = new v8.Deserializer(serializer.releaseBuffer())
    const theirs = new ArrayBuffer(4)
    deserializer.transferArrayBuffer(3, theirs)
    expect(deserializer.readHeader()).toBe(true)
    expect(deserializer.getWireFormatVersion()).toBe(new realV8.Deserializer(realV8.serialize(1)).readHeader() && 15)
    expect(deserializer.readValue()).toEqual({ a: 1 })
    expect(deserializer.readUint32()).toBe(4000000000)
    expect(deserializer.readUint64()).toEqual([1, 2])
    expect(deserializer.readDouble()).toBe(1.5)
    expect(deserializer.readRawBytes(2).toString()).toBe('xy')
    expect(deserializer.readValue().transferred).toBe(theirs)
    expect(new v8.DefaultSerializer()).toBeInstanceOf(v8.Serializer)
    expect(new v8.DefaultDeserializer(new Uint8Array(3))).toBeInstanceOf(v8.Deserializer)
    expect(() => new v8.Deserializer('x')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
  })

  it("v8's statistics have Node's keys; the rest is inert or says why not", () => {
    expect(Object.keys(v8.getHeapStatistics())).toEqual(Object.keys(realV8.getHeapStatistics()))
    for (const value of Object.values(v8.getHeapStatistics())) expect(Number.isFinite(value)).toBe(true)
    const memory = Object.getOwnPropertyDescriptor(globalThis.performance, 'memory')
    Object.defineProperty(globalThis.performance, 'memory', { configurable: true, value: { totalJSHeapSize: 30, usedJSHeapSize: 20, jsHeapSizeLimit: 100 } })
    expect(v8.getHeapStatistics()).toMatchObject({ total_heap_size: 30, used_heap_size: 20, heap_size_limit: 100, total_available_size: 80 })
    if (memory) Object.defineProperty(globalThis.performance, 'memory', memory)
    else delete globalThis.performance.memory
    expect(Object.keys(v8.getHeapCodeStatistics())).toEqual(Object.keys(realV8.getHeapCodeStatistics()))
    expect(Object.keys(v8.getCppHeapStatistics())).toEqual(Object.keys(realV8.getCppHeapStatistics()))
    expect(v8.getHeapSpaceStatistics()).toEqual([])
    expect(typeof v8.cachedDataVersionTag()).toBe('number')
    expect(v8.setFlagsFromString('--no-opt')).toBeUndefined()
    expect(() => v8.setFlagsFromString(1)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    for (const text of ['abc', 'é', '€', '']) expect(v8.isStringOneByteRepresentation(text), text).toBe(realV8.isStringOneByteRepresentation(text))
    expect(() => v8.isStringOneByteRepresentation(1)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    for (const name of ['writeHeapSnapshot', 'getHeapSnapshot', 'queryObjects']) {
      expect(() => v8[name]()).toThrow(expect.objectContaining({ name: 'NotImplementedError', reason: 'unsupported' }))
    }
    expect(v8.startupSnapshot.isBuildingSnapshot()).toBe(false)
    expect(() => v8.startupSnapshot.addSerializeCallback(() => {})).toThrow(expect.objectContaining({ code: 'ERR_NOT_BUILDING_SNAPSHOT' }))
    expect(Object.keys(v8.promiseHooks).sort()).toEqual(Object.keys(realV8.promiseHooks).sort())
    expect(typeof v8.promiseHooks.createHook({ init() {} })).toBe('function')
    expect(() => v8.promiseHooks.onInit(1)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    const profiler = new v8.GCProfiler()
    profiler.start()
    expect(profiler.stop()).toMatchObject({ version: 1, statistics: [] })
    expect(v8.takeCoverage()).toBeUndefined()
  })

  it('cluster is a primary without workers', async () => {
    expect(cluster).toBeInstanceOf((await import('../src/events.js')).default)
    for (const key of ['isPrimary', 'isMaster', 'isWorker', 'workers', 'settings', 'SCHED_NONE', 'SCHED_RR', 'schedulingPolicy']) {
      expect(cluster[key], key).toEqual(realCluster[key])
    }
    expect(cluster.setupMaster).toBe(cluster.setupPrimary)
    const setup = new Promise((resolve) => cluster.once('setup', resolve))
    cluster.setupPrimary({ exec: 'worker.js', args: ['--x'], silent: true })
    expect(cluster.settings).toMatchObject({ exec: 'worker.js', args: ['--x'], silent: true, execArgv: expect.any(Array) })
    expect(await setup).toBe(cluster.settings)
    cluster.setupPrimary({ silent: false })
    expect(cluster.settings).toMatchObject({ exec: 'worker.js', silent: false })
    expect((await import('../src/node/cluster.js')).settings).toBe(cluster.settings)
    const error = await failure(() => cluster.fork())
    expect(error).toMatchObject({ name: 'NotImplementedError', reason: 'unsupported' })
    expect(error.hint).toMatch(/child_process\.fork.*worker_threads/)
    await new Promise((resolve) => cluster.disconnect(resolve))
    expect(new cluster.Worker().isConnected()).toBe(false)
  })

  it('inspector is never active', async () => {
    expect(inspector.url()).toBe(realInspector.url())
    expect(inspector.url()).toBeUndefined()
    expect(inspector.console).toBe(console)
    expect(inspector.close()).toBeUndefined()
    inspector.open()
    const [ours, real] = [await failure(() => inspector.waitForDebugger()), await failure(() => realInspector.waitForDebugger())]
    expect({ code: ours.code, message: ours.message }).toEqual({ code: real.code, message: real.message })
    const session = new inspector.Session()
    const connect = await failure(() => session.connect())
    expect(connect).toMatchObject({ name: 'NotImplementedError', reason: 'unsupported' })
    expect(connect.hint).toMatch(/developer tools/)
    const post = await failure(() => session.post('Runtime.evaluate'))
    const realPost = await failure(() => new realInspector.Session().post('Runtime.evaluate'))
    expect({ code: post.code, message: post.message }).toEqual({ code: realPost.code, message: realPost.message })
    session.disconnect()
    expect(Object.keys(inspector.Network).sort()).toEqual(Object.keys(realInspector.Network).sort())
    expect(inspector.Network.requestWillBeSent({})).toBeUndefined()
    const promises = nodeModules['inspector/promises']
    expect(promises.url).toBe(inspector.url)
    expect(new promises.Session()).toBeInstanceOf(inspector.Session)
    expect((await failure(() => new promises.Session().post('x'))).code).toBe('ERR_INSPECTOR_NOT_CONNECTED')
  })
})

describe('util fillers', () => {
  const util = nodeModules.util
  const attempt = (run) => {
    try {
      return run()
    } catch (error) {
      return { threw: error.name, code: error.code, message: error.message }
    }
  }

  it("parseArgs parses like Node's", () => {
    const options = {
      verbose: { type: 'boolean', short: 'v' }, file: { type: 'string', short: 'f' }, include: { type: 'string', multiple: true, short: 'I' },
      color: { type: 'boolean', default: true }, level: { type: 'string', default: 'info' }, flag: { type: 'boolean', multiple: true },
    }
    const lists = [
      [], ['-v'], ['--verbose'], ['-f', 'a.txt'], ['--file=a.txt'], ['--file', 'a.txt'], ['-fa.txt'], ['-vf', 'x'], ['-vfx'], ['-I', 'a', '-I', 'b', '--include=c'],
      ['--', '-v', 'x'], ['pos'], ['-v', 'pos', '--file', 'x', 'pos2'], ['--unknown'], ['--file'], ['--verbose=1'], ['--file', '-x'], ['-f', '-x'], ['--file=-x'],
      ['-f-x'], ['--no-color'], ['--no-verbose'], ['--no-file'], ['--no-unknown'], ['-x'], ['-vx'], ['--flag', '--flag'], ['--__proto__=1'], ['-'], ['--='],
      ['--file='], ['---x'], ['-f'], ['-vvv'], ['--level', 'debug', '--level', 'warn'], ['-v', '--', '--file'],
    ]
    const variants = [{}, { allowPositionals: true }, { strict: false }, { allowNegative: true }, { strict: false, allowNegative: true }, { tokens: true, strict: false }, { tokens: true, allowPositionals: true }]
    for (const args of lists) {
      for (const extra of variants) {
        const config = { args, options, ...extra }
        expect(attempt(() => util.parseArgs(config)), `${JSON.stringify(args)} ${JSON.stringify(extra)}`).toEqual(attempt(() => nodeUtil.parseArgs(config)))
      }
    }
    for (const config of [
      { args: 'x' }, { options: 5 }, { options: { a: 5 } }, { options: { a: {} } }, { options: { a: { type: 'number' } } }, { options: { a: { type: 'string', short: 'ab' } } },
      { options: { a: { type: 'string', short: 1 } } }, { options: { a: { type: 'string', multiple: 1 } } }, { options: { a: { type: 'string', default: 1 } } },
      { options: { a: { type: 'boolean', default: 'x' } } }, { options: { a: { type: 'string', multiple: true, default: 'x' } } },
      { options: { a: { type: 'string', multiple: true, default: ['x', 1] } } }, { strict: 1 }, { args: [], tokens: 'x' },
    ]) {
      expect(attempt(() => util.parseArgs(config)), JSON.stringify(config)).toEqual(attempt(() => nodeUtil.parseArgs(config)))
    }
    expect(Object.getPrototypeOf(util.parseArgs({ args: [] }).values)).toBeNull()
  })

  it("MIMEType and MIMEParams parse and serialize like Node's", () => {
    const describeMime = (U, text) =>
      attempt(() => {
        const mime = new U.MIMEType(text)
        return [mime.type, mime.subtype, mime.essence, String(mime), [...mime.params], JSON.stringify(mime), [...mime.params.keys()], mime.params.get('a'), mime.params.has('zz'), mime.params.get('zz')]
      })
    for (const text of [
      'text/html', 'TEXT/HTML; Charset=UTF-8', ' text/plain ;a=1;b="x y";c="q\\"q";d;e=;f="unterminated', 'text/html;charset=utf-8;charset=ascii',
      'application/json; a="";b=\ttab', 'x', 'x/', '/y', 'a b/c', 'a/b c', 'text/html;;;a=1', 'text/html; a = 1', 'text/html;a="\\\\"', 'text/html;a="x\\',
      'image/svg+xml', 'text/html;é=1;b=é', '', 'a/b;c="d";e=f g',
    ]) {
      expect(describeMime(util, text), text).toEqual(describeMime(nodeUtil, text))
    }
    const mutate = (U) => {
      const mime = new U.MIMEType('text/plain;a=1')
      mime.type = 'IMAGE'
      mime.subtype = 'PNG'
      mime.params.set('b', 'x y')
      mime.params.set('c', '')
      mime.params.set('d', 'q"q\\')
      mime.params.delete('a')
      const params = new U.MIMEParams()
      params.set('x', 1)
      return [
        String(mime), [...mime.params.values()], String(params), [...params],
        ...[() => (mime.type = ''), () => (mime.subtype = 'a b'), () => mime.params.set('', 'x'), () => mime.params.set('a b', 'x'), () => mime.params.set('a', '\u0100')].map(attempt),
      ]
    }
    expect(mutate(util)).toEqual(mutate(nodeUtil))
  })

  it('knows the system errors, parses .env text, lists call sites', () => {
    expect([...util.getSystemErrorMap()].sort((a, b) => a[0] - b[0])).toEqual([...nodeUtil.getSystemErrorMap()].sort((a, b) => a[0] - b[0]))
    for (const errno of [-2, -13, -98, -110, -4095, -99999]) {
      expect(util.getSystemErrorName(errno)).toBe(nodeUtil.getSystemErrorName(errno))
      expect(util.getSystemErrorMessage(errno)).toBe(nodeUtil.getSystemErrorMessage(errno))
    }
    expect(util.getSystemErrorName(-4058)).toBe('ENOENT') // libuv's number on Windows
    for (const bad of [2, 1.5, 'x', null]) {
      expect(attempt(() => util.getSystemErrorMessage(bad))).toEqual(attempt(() => nodeUtil.getSystemErrorMessage(bad)))
      expect(attempt(() => util.getSystemErrorName(bad))).toEqual(attempt(() => nodeUtil.getSystemErrorName(bad)))
    }
    for (const text of [
      'A=1\nB=2', 'A=1\n# comment\nexport B = two words # trailing\nC="multi\\nline"\nD=\'single # not\'\nE=`back\ntick`\n F = spaced \nG=\nH=a=b',
      'A="x"\nB=\'y\' # c\nC=z', 'EMPTY=\n\n\nX=1\n', 'A = "quoted" \nB= \'s\'', 'K\nL=1', '  # indented comment\nA=1', 'A="unterminated\nB=2', 'A=1\r\nB=2\r\n',
      '', '\n\n', 'A', 'A=', 'A=#x', 'A=a#b', 'A=a #b', '=nokey\nB=1', 'A="multi\nline"\nB=2', 'export A=1', 'A=1 # c\n#B=2\nC=3', 'A="a" "b"\nB=1', 'A=x\n\n  B=y  \n\n',
    ]) {
      expect(util.parseEnv(text), JSON.stringify(text)).toEqual(nodeUtil.parseEnv(text))
    }
    expect(attempt(() => util.parseEnv(5))).toEqual(attempt(() => nodeUtil.parseEnv(5)))

    function caller() { return [util.getCallSites(2), nodeUtil.getCallSites(2)] } // prettier-ignore
    const [ours, real] = caller()
    expect(ours).toHaveLength(2)
    expect(Object.keys(ours[0])).toEqual(Object.keys(real[0]))
    // (Positions are not compared: vitest maps Error().stack back to the source, V8's own call sites are of the transformed file.)
    expect([ours[0].functionName, ours[0].scriptName, ours[1].scriptName]).toEqual([real[0].functionName, real[0].scriptName, real[1].scriptName])
    expect(ours[0].functionName).toBe('caller')
    expect(ours[0].lineNumber).toBeGreaterThan(0)
    expect(ours[0].columnNumber).toBeGreaterThan(0)
    expect(ours[0].column).toBe(ours[0].columnNumber)
    expect(util.getCallSite).toBe(util.getCallSites)
    expect(util.getCallSites({ sourceMap: false }).length).toBe(nodeUtil.getCallSites({ sourceMap: false }).length)
    for (const args of [[0], ['x'], [201]]) expect(attempt(() => util.getCallSites(...args))).toEqual(attempt(() => nodeUtil.getCallSites(...args)))

    expect(util.transferableAbortController()).toBeInstanceOf(AbortController)
    const signal = AbortSignal.abort()
    expect(util.transferableAbortSignal(signal)).toBe(signal)
    expect(attempt(() => util.transferableAbortSignal({}))).toEqual(attempt(() => nodeUtil.transferableAbortSignal({})))
    for (const name of ['styleText', 'stripVTControlCharacters', 'toUSVString', 'aborted', 'debuglog', 'getSystemErrorName']) expect(typeof util[name], name).toBe('function')
    // inspect({ sorted: true }) with symbol keys (what assert's diffs use).
    expect(util.inspect({ b: 1, a: 2, [Symbol.for('s')]: 3 }, { sorted: true })).toBe(nodeUtil.inspect({ b: 1, a: 2, [Symbol.for('s')]: 3 }, { sorted: true }))
  })
})

describe('events, url, path, stream, assert and the other fillers', () => {
  it('events: getMaxListeners, EventEmitterAsyncResource, once with a signal or an EventTarget', async () => {
    const events = (await import('../src/events.js')).default
    expect(Object.keys(nodeEvents).filter((key) => !(key in events))).toEqual([])
    expect(requireShim('events')).toBe(events)
    expect(events.getMaxListeners(new EventTarget())).toBe(nodeEvents.getMaxListeners(new EventTarget()))
    expect(events.getMaxListeners(new events.EventEmitter())).toBe(Infinity) // tauri-electron's emitters have no limit
    expect(() => events.getMaxListeners({})).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    expect(events.usingDomains).toBe(false)
    const shape = (E) => {
      const emitter = new E.EventEmitterAsyncResource({ name: 'Database' })
      const seen = []
      emitter.on('query', function (sql) {
        seen.push(sql, this === emitter)
      })
      const delivered = emitter.emit('query', 'select 1')
      class Sub extends E.EventEmitterAsyncResource {}
      let code
      try {
        new E.EventEmitterAsyncResource()
      } catch (error) {
        code = error.code
      }
      return [seen, delivered, typeof emitter.asyncId, typeof emitter.triggerAsyncId, emitter.asyncResource.eventEmitter === emitter, emitter.emitDestroy(), code, new Sub() instanceof E.EventEmitter]
    }
    expect(shape(events)).toEqual(shape(nodeEvents))

    const controller = new AbortController()
    const waiting = [events.once(new events.EventEmitter(), 'never', { signal: controller.signal }), nodeEvents.once(new nodeEvents(), 'never', { signal: controller.signal })]
    controller.abort()
    const [ours, real] = await Promise.all(waiting.map((promise) => promise.catch((error) => error)))
    expect({ name: ours.name, code: ours.code, message: ours.message }).toEqual({ name: real.name, code: real.code, message: real.message })
    const target = new EventTarget()
    const event = events.once(target, 'ping')
    target.dispatchEvent(new Event('ping'))
    expect((await event)[0].type).toBe('ping')
    // As before for emitters: the arguments, the 'error' rejection, no listener left behind.
    const emitter = new events.EventEmitter()
    const values = events.once(emitter, 'value')
    emitter.emit('value', 1, 2)
    expect(await values).toEqual([1, 2])
    expect([emitter.listenerCount('value'), emitter.listenerCount('error')]).toEqual([0, 0])
    const failed = events.once(emitter, 'value')
    emitter.emit('error', new Error('boom'))
    await expect(failed).rejects.toThrow('boom')
  })

  it('url: domainToASCII / domainToUnicode, urlToHttpOptions, Url, resolveObject, fileURLToPathBuffer', async () => {
    const url = await import('../src/url.js')
    expect(Object.keys(nodeUrl).filter((key) => !(key in url.default))).toEqual([])
    for (const domain of [
      'español.com', 'xn--espaol-zwa.com', 'EXAMPLE.com', '中文.com', 'xn--fiq228c.com', 'xn--iñvalid.com', '', 'a b.com', 'x', 'X', 'bücher.example',
      'xn--bcher-kva.example', 'faß.de', '☃.net', 'xn--n3h.net', 'a/b', 'a:80', '[::1]', '1.2.3.4', 'münchen.de', 'ドメイン.テスト',
    ]) {
      expect(url.domainToASCII(domain), domain).toBe(nodeUrl.domainToASCII(domain))
      expect(url.domainToUnicode(domain), domain).toBe(nodeUrl.domainToUnicode(domain))
    }
    for (const href of ['https://user:p%40ss@example.com:8080/a/b?x=1#h', 'http://[::1]:3000/', 'https://example.com', 'file:///a/b']) {
      expect(url.urlToHttpOptions(new URL(href)), href).toEqual(nodeUrl.urlToHttpOptions(new URL(href)))
    }
    for (const href of ['file:///a/b%20c', 'file:///a/%ff%fe/x', 'file:///caf%C3%A9/é/😀']) {
      expect([...url.fileURLToPathBuffer(new URL(href))], href).toEqual([...nodeUrl.fileURLToPathBuffer(new URL(href))])
    }
    for (const [from, to] of [['http://a.com/x/y', '../z'], ['http://a.com/x/y?q=1', 'z?r=2#h'], ['http://example.com/', '/one'], ['http://example.com/one', 'http://other.com/two']]) {
      expect({ ...url.resolveObject(from, to) }, `${from} ${to}`).toEqual({ ...nodeUrl.resolveObject(from, to) })
      expect(url.resolveObject(url.parse(from), to).href).toBe(nodeUrl.resolveObject(nodeUrl.parse(from), to).href)
    }
    expect(Object.keys(new url.Url())).toEqual(Object.keys(new nodeUrl.Url()))
    const [ours, real] = [new url.Url(), new nodeUrl.Url()]
    ours.parse('http://u:p@a.com:8/x/y?q=1#z')
    real.parse('http://u:p@a.com:8/x/y?q=1#z')
    expect({ ...ours }).toEqual({ ...real })
    expect([ours.format(), ours.resolve('../w'), ours.resolveObject('v').href]).toEqual([real.format(), real.resolve('../w'), real.resolveObject('v').href])
    // parse() still returns the plain object it always did.
    expect(Object.getPrototypeOf(url.parse('http://a.com/'))).toBe(Object.prototype)
  })

  it('path.matchesGlob, posix and win32', async () => {
    const path = (await import('../src/path.js')).default
    const cases = [
      ['a.js', '*.js'], ['.a.js', '*.js'], ['src/a.js', '*.js'], ['src/a.js', '**/*.js'], ['a.js', '**/*.js'], ['src/.a.js', '**/*.js'], ['.git/a.js', '**/*.js'],
      ['src/a.js', 'src/**'], ['src', 'src/**'], ['src/', 'src/**'], ['src/a/b', 'src/**/b'], ['src/b', 'src/**/b'], ['/abs/a.js', '/abs/*.js'], ['a.js', '{a,b}.js'],
      ['c.js', '{a,b}.js'], ['a.js', '?.js'], ['ab.js', '?.js'], ['a.js', '[a-c].js'], ['d.js', '[!a-c].js'], ['d.js', '[^a-c].js'], ['A.js', 'a.js'],
      ['src/a.js', 'src\\a.js'], ['a/b/c', 'a/*/c'], ['a/b/d/c', 'a/*/c'], ['a/c', 'a/**/c'], ['./a.js', '*.js'], ['src/../a.js', '*.js'], ['a.js', 'a.js/'],
      ['a/', 'a'], ['ab', '+(a|b)'], ['c', '!(a|b)'], ['a', '!(a|b)'], ['a.js', '*.+(js|ts)'], ['x1', 'x{1..3}'], ['a*b', 'a\\*b'], ['', '*'], ['a', '**'],
      ['.a', '**'], ['a/.b/c', 'a/**/c'], ['[x]', '[[]x]'], ['a.js', '*.[[:alpha:]]s'], ['foo/bar', 'foo/bar/**'], ['foo/bar/baz', '{foo,baz}/**/*z'],
      ['a', '@(a|b)'], ['', '?(a)'], ['aaa', '*(a)'], ['a//b', 'a/b'], ['a.js', '!*.ts'], ['a/b/c.d/e', 'a/**/*.d/*'], ['foo.test.js', '!(*.test).js'],
      ['foo.js', '!(*.test).js'], ['.x', '.*'], ['..', '.*'], ['x/z', 'x/**/**/z'], ['a{b}c', 'a{b}{c,d}'], ['x01', 'x{01..03}'], ['xc', 'x{a..e..2}'],
      ['a/c', 'a/b/../c'], ['a.d.ts', '*.!(d).ts'], ['a.x.ts', '*.!(d).ts'], ['é.js', '?.js'], ['a]c', 'a[]]c'],
    ]
    for (const [file, pattern] of cases) {
      expect(path.matchesGlob(file, pattern), `${file} ~ ${pattern}`).toBe(nodePath.matchesGlob(file, pattern))
      expect(path.win32.matchesGlob(file, pattern), `win32 ${file} ~ ${pattern}`).toBe(nodePath.win32.matchesGlob(file, pattern))
    }
    for (const [file, pattern] of [['C:\\a\\b.js', 'C:\\a\\*.js'], ['C:\\a\\b.js', 'C:/a/*.js'], ['a\\b\\c', '**/c'], ['a\\b', 'a/c']]) {
      expect(path.win32.matchesGlob(file, pattern), file).toBe(nodePath.win32.matchesGlob(file, pattern))
    }
    expect(path.posix.matchesGlob('a/b.js', 'a/*.js')).toBe(true)
    expect(() => path.matchesGlob(1, '*')).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }))
    expect(() => path.matchesGlob('a')).toThrow(TypeError)
    expect(() => path.win32.matchesGlob('a', 1)).toThrow(TypeError)
  })

  it('stream.duplexPair connects two Duplex streams', async () => {
    const stream = nodeModules.stream
    const [a, b] = stream.duplexPair()
    expect(a).toBeInstanceOf(stream.Duplex)
    expect((await import('../src/node/stream.js')).duplexPair).toBe(stream.duplexPair)
    const received = []
    b.on('data', (chunk) => received.push(`b:${chunk}`))
    a.on('data', (chunk) => received.push(`a:${chunk}`))
    const ended = Promise.all([new Promise((resolve) => b.on('end', resolve)), new Promise((resolve) => a.on('end', resolve))])
    a.write('hello')
    b.write('world')
    a.end('!')
    b.end()
    await ended
    expect(received.sort()).toEqual(['a:world', 'b:!', 'b:hello'])
    const [x, y] = stream.duplexPair({ objectMode: true })
    x.write({ n: 1 })
    expect(await new Promise((resolve) => y.once('data', resolve))).toEqual({ n: 1 })
  })

  it('assert.partialDeepStrictEqual accepts what Node accepts', () => {
    const assert = nodeModules.assert
    class Point {
      x = 1
    }
    const cases = [
      [{ a: 1, b: 2 }, { a: 1 }], [{ a: 1 }, { a: 1, b: 2 }], [[1, 2, 3], [1, 2]], [[1, 2, 3], [1, 3]], [[1, 2, 3], [3, 1]], [[1, 2], [1, 2, 3]],
      [{ a: { b: 1, c: 2 } }, { a: { b: 1 } }], [new Map([[1, { a: 1, b: 2 }], [2, 3]]), new Map([[1, { a: 1 }]])], [new Set([1, 2, 3]), new Set([1, 2])],
      [new Set([{ a: 1, b: 2 }]), new Set([{ a: 1 }])], [1, 1], [1, '1'], ['abc', 'ab'], [new Date(0), new Date(0)], [new Date(0), new Date(1)],
      [{ a: [1, 2, { x: 1, y: 2 }] }, { a: [{ x: 1 }] }], [{ a: 1 }, {}], [{}, { a: undefined }], [{ a: undefined }, { a: undefined }], [[1, [2, 3]], [[2]]],
      [null, null], [{ a: 1 }, null], [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])], [/a/g, /a/g], [/a/g, /a/], [{ a: 1 }, [1]], [[1, 1, 2], [1, 1]],
      [[1, 2], [1, 1]], [new Error('x'), new Error('x')], [new Error('x'), new Error('y')], [new Error('x'), new TypeError('x')],
      [{ a: new Map([[1, 2]]) }, { a: new Map() }], [[{ a: 1, b: 2 }, { a: 3 }], [{ a: 3 }]], [Object.assign(() => {}, { a: 1 }), { a: 1 }],
      [{ a: 1, [Symbol.for('s')]: 2 }, { [Symbol.for('s')]: 2 }], [{ a: 1, [Symbol.for('s')]: 2 }, { [Symbol.for('s')]: 3 }], [new Point(), { x: 1 }],
      [[1, 2, 3], []], [new ArrayBuffer(2), new ArrayBuffer(2)], [new ArrayBuffer(2), new ArrayBuffer(3)], [NaN, NaN], [-0, 0], [{ a: -0 }, { a: 0 }],
      [new Map([[{ k: 1 }, 1]]), new Map([[{ k: 1 }, 1]])], [new Set([1]), new Set([2])], [new Uint8Array([1, 2]), new Uint16Array([1, 2])],
      [new Map([[1, 1]]), new Map([[1, 1], [2, 2]])], [new Number(1), new Number(2)], ['a', new String('a')], [new Set([1, 2]), new Set([1, 2, 3])],
    ]
    const verdicts = (A) =>
      cases.map(([actual, expected]) => {
        try {
          A.partialDeepStrictEqual(actual, expected)
          return true
        } catch (error) {
          return error.code
        }
      })
    expect(verdicts(assert)).toEqual(verdicts(nodeAssert))
    const failed = (A, ...args) => {
      try {
        A.partialDeepStrictEqual(...args)
      } catch (error) {
        return { code: error.code, message: error.message, operator: error.operator, generatedMessage: error.generatedMessage }
      }
      return null
    }
    for (const args of [[{ a: 1, b: 2 }, { a: 2 }], [{ a: 1, b: 2 }, { a: 2 }, 'custom'], [{ a: 1 }], [[1, 2], [3]]]) {
      expect(failed(assert, ...args)).toEqual(failed(nodeAssert, ...args))
    }
    expect(assert.strict.partialDeepStrictEqual).toBe(assert.partialDeepStrictEqual)
    expect(nodeModules['assert/strict'].partialDeepStrictEqual).toBe(assert.partialDeepStrictEqual)
  })

  it('constants, timers, buffer, util/types, worker_threads, vm', async () => {
    const constants = nodeModules.constants
    const skipped = /^(SSL_OP_|ENGINE_|RSA_|DH_|TLS1_|POINT_CONVERSION_|OPENSSL_VERSION_NUMBER$|default(Core)?CipherList$)/ // crypto's
    for (const [name, value] of Object.entries(nodeConstants)) {
      if (!skipped.test(name)) expect(constants[name], name).toBe(value)
    }
    for (const name of ['UV_DIRENT_DIR', 'UV_DIRENT_LINK', 'O_NOATIME', 'O_DIRECT', 'UV_FS_O_FILEMAP']) expect(fs.constants[name], name).toBe(nodeFs.constants[name])

    const timers = nodeModules.timers
    const fired = await new Promise((resolve) => {
      const item = { _onTimeout: () => resolve('fired') }
      timers.enroll(item, 5)
      expect(item._idleTimeout).toBe(5)
      timers.active(item)
    })
    expect(fired).toBe('fired')
    const cancelled = { _onTimeout: vi.fn() }
    timers.enroll(cancelled, 1)
    timers.active(cancelled)
    timers.unenroll(cancelled)
    expect(cancelled._idleTimeout).toBe(-1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cancelled._onTimeout).not.toHaveBeenCalled()

    expect(nodeModules.buffer.resolveObjectURL('blob:nodedata:missing')).toBe(realRequire('node:buffer').resolveObjectURL('blob:nodedata:missing'))
    const types = nodeModules['util/types']
    expect(types.isFloat16Array(new Float32Array(1))).toBe(false)
    if (typeof Float16Array === 'function') expect(types.isFloat16Array(new Float16Array(1))).toBe(true)
    expect(nodeModules.worker_threads.markAsUncloneable({})).toBeUndefined()
    const vm = nodeModules.vm
    expect(vm.createScript('1 + 1')).toBeInstanceOf(vm.Script)
    for (const [name, keys] of Object.entries({ timers: ['active', 'enroll', 'unenroll'], buffer: ['resolveObjectURL'], vm: ['createScript'], worker_threads: ['markAsUncloneable'], stream: ['duplexPair'] })) {
      for (const key of keys) expect(typeof nodeModules[name][key], `${name}.${key}`).toBe(typeof realRequire(`node:${name}`)[key])
    }
  })
})
