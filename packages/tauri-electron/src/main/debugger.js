/**
 * webContents.debugger: the Chrome DevTools Protocol of a window's browser.
 *
 * Only the CEF runtime has one (tauri-plugin-electron's `cef` feature, on the
 * experimental/cef branch): commands go to the browser's DevTools agent
 * (src/cef.rs) and its events come back as `tauri-electron:debugger`. On the
 * system webview (wry) `attach()` throws and `sendCommand()` rejects with a
 * NotImplementedError, as before.
 *
 * Differences from Electron: there is one flat session (`sessionId` is passed
 * through to the agent but `Target.attachToTarget` sessions are not routed
 * separately), `detach` is emitted with reason 'target closed' when the window
 * goes away, and opening the DevTools window does not detach the debugger.
 */
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { EventEmitter, createEvent } from '../internal/emitter.js'
import { native, webviewRuntime } from '../internal/native.js'
import { NotImplementedError, report } from '../internal/runtime.js'

const EVENT = 'tauri-electron:debugger'

export { webviewRuntime }

const attached = new Map() // label → Debugger
let listening = null

function listen() {
  listening ??= getCurrentWebviewWindow().listen(EVENT, ({ payload }) => {
    const target = attached.get(payload?.label)
    if (target) target.emit('message', createEvent(), payload.method, payload.params ?? {}, '')
  })
  return listening
}

function unsupported(member) {
  return new NotImplementedError(`webContents.debugger.${member}`, {
    reason: 'unsupported',
    hint: 'The Chrome DevTools Protocol is not reachable from the system webview. It is on the CEF runtime: the `cef` feature of tauri-plugin-electron (experimental/cef branch, docs/CEF.md).',
  })
}

export class Debugger extends EventEmitter {
  /**
   * @param {{ _label: string, isDestroyed(): boolean }} contents
   * @param {{ call?: Function, runtime?: () => string, subscribe?: Function }} [io] for tests
   */
  constructor(contents, io = {}) {
    super()
    this._contents = contents
    this._attached = false
    this._call = io.call ?? native
    this._runtime = io.runtime ?? webviewRuntime
    this._subscribe = io.subscribe ?? listen
  }

  /** Synchronous, like Electron's: throws when already attached or unsupported. */
  attach(_protocolVersion) {
    if (this._runtime() !== 'cef') throw unsupported('attach')
    if (this._attached) throw new Error('Debugger is already attached to the target')
    if (this._contents.isDestroyed()) throw new Error('Object has been destroyed')
    this._attached = true
    this._label = this._contents._label
    attached.set(this._label, this)
    // Events start once the native side knows; commands sent meanwhile wait for it.
    this._ready = Promise.resolve(this._subscribe())
      .then(() => this._call('debugger_attach', { label: this._label, attached: true }))
      .catch((error) => {
        this._detached('target closed')
        throw error
      })
    this._ready.catch(report('debugger.attach'))
  }

  isAttached() {
    return this._attached
  }

  detach() {
    if (!this._attached) return
    const label = this._label
    this._detached('detach')
    Promise.resolve(this._call('debugger_attach', { label, attached: false })).catch(() => {})
  }

  /** The window went away, or `detach()`: emits Electron's 'detach' event once. */
  _detached(reason) {
    if (!this._attached) return
    this._attached = false
    if (attached.get(this._label) === this) attached.delete(this._label)
    this.emit('detach', createEvent(), reason)
  }

  async sendCommand(method, commandParams, sessionId) {
    if (this._runtime() !== 'cef') throw unsupported('sendCommand')
    if (!this._attached) throw new Error('No target available')
    if (typeof method !== 'string' || !method) throw new TypeError('method must be a String')
    await this._ready
    const params = { ...(commandParams ?? {}) }
    try {
      return await this._call('debugger_send', { label: this._label, method, params, ...(sessionId ? { sessionId } : {}) })
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error?.message ?? error))
    }
  }
}
