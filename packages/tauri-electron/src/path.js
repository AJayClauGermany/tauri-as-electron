/**
 * Node's `path` module.
 *
 * Electron main-process code usually builds file locations with
 * `path.join(__dirname, 'index.html')`. The bundler plugins replace
 * `__dirname` with the module's directory relative to the project root (for
 * example `/src`), and BrowserWindow#loadFile resolves the result against the
 * app's own URL, so those paths are POSIX on every platform (`sep` is `/`).
 *
 * On Windows, real paths (`C:\Users\me`, `\\server\share`), as `app.getPath()`,
 * `os.homedir()` and dialogs return them, follow Windows' rules instead.
 */
import posixPath from './node/path-posix.js'
import win32Path from './node/path-win32.js'

/** Starts with a drive or a UNC root, on Windows (elsewhere those are ordinary file names). */
const isWindowsPath = (p) => globalThis.process?.platform === 'win32' && typeof p === 'string' && /^(?:[a-zA-Z]:|\\\\)/.test(p)

const rulesFor = (...paths) => (paths.some(isWindowsPath) ? win32Path : posixPath)

export const sep = posixPath.sep
export const delimiter = posixPath.delimiter

export const isAbsolute = (p) => rulesFor(p).isAbsolute(p)
export const normalize = (p) => rulesFor(p).normalize(p)
export const dirname = (p) => rulesFor(p).dirname(p)
export const basename = (p, ext) => rulesFor(p).basename(p, ext)
export const extname = (p) => rulesFor(p).extname(p)
export const parse = (p) => rulesFor(p).parse(p)
export const relative = (from, to) => rulesFor(from, to).relative(from, to)
export const toNamespacedPath = (p) => rulesFor(p).toNamespacedPath(p)
export const matchesGlob = (path, pattern) => rulesFor(path).matchesGlob(path, pattern)

/** The first part that is not empty decides. */
export const join = (...parts) => rulesFor(parts.find((part) => part !== '' && part != null)).join(...parts)

/** The last absolute part decides: `resolve('C:\\x', '/src')` is the app's `/src`. */
export const resolve = (...parts) => rulesFor(parts.findLast((part) => isWindowsPath(part) || posixPath.isAbsolute(part ?? ''))).resolve(...parts)

export const format = (obj) => rulesFor(obj?.dir || obj?.root).format(obj)

export const posix = posixPath
export const win32 = win32Path

export default {
  sep,
  delimiter,
  isAbsolute,
  normalize,
  join,
  resolve,
  dirname,
  basename,
  extname,
  relative,
  parse,
  format,
  toNamespacedPath,
  matchesGlob,
  posix,
  win32,
}
