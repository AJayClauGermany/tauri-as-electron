/**
 * Node's `inspector`, for a process without Node's inspector: the main
 * process is a webview here, and what inspects it is the webview's own
 * developer tools (`webContents.openDevTools()`, or the context menu in a
 * debug build). So the inspector is never active: `url()` is undefined,
 * `open()` / `close()` do nothing, `waitForDebugger()` throws as in a Node
 * started without `--inspect`, and a `Session` cannot connect.
 */
import { EventEmitter } from '../internal/emitter.js'
import { NotImplementedError } from '../internal/runtime.js'

function inspectorError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** A disposable, as Node's `open()` returns; nothing listens. */
export function open() {
  return { [Symbol.dispose ?? Symbol.for('nodejs.dispose')]() {} }
}

export function close() {}

export function url() {
  return undefined
}

export function waitForDebugger() {
  throw inspectorError('ERR_INSPECTOR_NOT_ACTIVE', 'Inspector is not active')
}

/** Node's inspector console sends to the debugger only; here it is the console. */
const inspectorConsole = globalThis.console
export { inspectorConsole as console }

function cannotConnect(api) {
  return new NotImplementedError(api, {
    reason: 'unsupported',
    hint: "There is no Node.js inspector in a webview: use the webview's developer tools (webContents.openDevTools()) to debug and profile.",
  })
}

/** inspector.Session: constructs (libraries create one at load), never connects. */
export class Session extends EventEmitter {
  connect() {
    throw cannotConnect('inspector.Session#connect')
  }

  connectToMainThread() {
    throw cannotConnect('inspector.Session#connectToMainThread')
  }

  /** As in Node for a session that is not connected: throws ERR_INSPECTOR_NOT_CONNECTED. */
  post(method, params, callback) {
    if (typeof method !== 'string') {
      const error = new TypeError(`The "method" argument must be of type string. Received ${method === null ? 'null' : typeof method}`)
      error.code = 'ERR_INVALID_ARG_TYPE'
      throw error
    }
    throw inspectorError('ERR_INSPECTOR_NOT_CONNECTED', 'Session is not connected')
  }

  disconnect() {}
}

/** Node's `inspector.Network` events reach an attached debugger only: there is none, so they go nowhere. */
export const Network = {
  requestWillBeSent() {},
  responseReceived() {},
  loadingFinished() {},
  loadingFailed() {},
  dataSent() {},
  dataReceived() {},
}

export const NetworkResources = {
  put() {},
}

const inspector = { open, close, url, waitForDebugger, console: inspectorConsole, Session, Network, NetworkResources }

export default inspector
