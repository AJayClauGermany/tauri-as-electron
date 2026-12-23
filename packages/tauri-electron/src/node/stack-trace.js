/**
 * V8's stack trace API, for Node libraries written against it: `depd` (in
 * Express and most of its middleware) reads its callers from
 * `Error.captureStackTrace()` with a custom `Error.prepareStackTrace`, and
 * calls `getFileName()` on what it gets. WebKit has `captureStackTrace` but
 * no `prepareStackTrace`, and a different stack text.
 *
 * Only `captureStackTrace(object)` is covered: the `stack` of a `new Error()`
 * is made by the engine and stays text.
 */

/** V8's `CallSite`, as far as a stack's text tells. */
class CallSite {
  constructor({ name, file, line, column }) {
    this._name = name || null
    this._file = file || null
    this._line = line ?? null
    this._column = column ?? null
  }
  getThis() {}
  getTypeName() {
    return null
  }
  getFunction() {}
  getFunctionName() {
    return this._name
  }
  getMethodName() {
    return null
  }
  getFileName() {
    return this._file
  }
  getLineNumber() {
    return this._line
  }
  getColumnNumber() {
    return this._column
  }
  getEvalOrigin() {}
  getScriptNameOrSourceURL() {
    return this._file
  }
  getScriptHash() {
    return ''
  }
  getEnclosingLineNumber() {
    return this._line
  }
  getEnclosingColumnNumber() {
    return this._column
  }
  getPosition() {
    return 0
  }
  getPromiseIndex() {
    return null
  }
  isToplevel() {
    return true
  }
  isEval() {
    return false
  }
  isNative() {
    return this._file === null
  }
  isConstructor() {
    return false
  }
  isAsync() {
    return false
  }
  isPromiseAll() {
    return false
  }
  toString() {
    const where = this._file === null ? 'native' : [this._file, this._line, this._column].filter((v) => v !== null).join(':')
    return this._name ? `${this._name} (${where})` : where
  }
}

/** The frames of a stack in WebKit's (`name@url:1:2`) or V8's (`at name (url:1:2)`) form. */
export function parseStack(stack) {
  const sites = []
  for (const line of String(stack ?? '').split('\n')) {
    const v8 = /^\s*at (?:(.*?) \()?(.*?)\)?$/.exec(line)
    const webkit = v8 ? null : /^(.*?)@(.*)$/.exec(line)
    if (!v8 && !webkit) continue
    const [, name, location] = v8 ?? webkit
    const at = /^(.*?):(\d+)(?::(\d+))?$/.exec(location)
    const file = at ? at[1] : /^\[?native/.test(location) ? null : location
    sites.push(new CallSite({ name, file, line: at ? Number(at[2]) : null, column: at?.[3] ? Number(at[3]) : null }))
  }
  return sites
}

/** Make `Error.captureStackTrace` honour `Error.prepareStackTrace` where the engine does not. */
export function installStackTraces(ErrorClass = Error) {
  const probe = {}
  const before = ErrorClass.prepareStackTrace
  const original = ErrorClass.captureStackTrace
  if (original) {
    ErrorClass.prepareStackTrace = () => 'prepared'
    original.call(ErrorClass, probe)
    const supported = probe.stack === 'prepared'
    if (before === undefined) delete ErrorClass.prepareStackTrace
    else ErrorClass.prepareStackTrace = before
    if (supported) return
  }
  ErrorClass.stackTraceLimit ??= 10
  ErrorClass.captureStackTrace = function captureStackTrace(target, above) {
    if (original) original.call(ErrorClass, target, above ?? captureStackTrace)
    else Object.defineProperty(target, 'stack', { value: new ErrorClass().stack?.split('\n').slice(1).join('\n'), writable: true, configurable: true })
    const prepare = ErrorClass.prepareStackTrace
    if (typeof prepare !== 'function') return
    const sites = parseStack(target.stack)
    Object.defineProperty(target, 'stack', { value: prepare.call(ErrorClass, target, sites), writable: true, configurable: true, enumerable: false })
  }
}
