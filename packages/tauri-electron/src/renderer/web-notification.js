/**
 * The web `Notification` API in renderer pages, as Electron has it: granted
 * without asking, shown as a system notification, `click` / `show` /
 * `close` / `error` reported to the page.
 *
 * tauri-plugin-notification puts its own `window.Notification` in every
 * webview, but renderer windows have IPC permissions only (like sandboxed
 * Electron renderers), so it fails there. Here the page asks the main process,
 * which shows an Electron `Notification` (src/main/web-notification-channel.js).
 */
import { WEB_NOTIFICATION_CHANNEL, WEB_NOTIFICATION_EVENT } from '../internal/channels.js'

export function installWebNotification(ipcRenderer, target = globalThis) {
  const live = new Map()
  let listening = false
  const listen = () => {
    if (listening) return
    listening = true
    ipcRenderer.on(WEB_NOTIFICATION_EVENT, (_event, { id, type, message }) => {
      const notification = live.get(id)
      if (!notification) return
      if (type === 'close' || type === 'error') live.delete(id)
      notification._dispatch(type, message)
    })
  }

  class Notification extends EventTarget {
    static get permission() {
      return 'granted'
    }

    static requestPermission(callback) {
      callback?.('granted')
      return Promise.resolve('granted')
    }

    static get maxActions() {
      return 0
    }

    constructor(title, options = {}) {
      super()
      if (arguments.length === 0) throw new TypeError("Failed to construct 'Notification': 1 argument required, but only 0 present.")
      this.title = String(title)
      this.body = options.body == null ? '' : String(options.body)
      this.icon = options.icon == null ? '' : String(options.icon)
      this.tag = options.tag == null ? '' : String(options.tag)
      this.data = options.data ?? null
      this.silent = options.silent ?? null
      this.requireInteraction = Boolean(options.requireInteraction)
      this.dir = options.dir ?? 'auto'
      this.lang = options.lang ?? ''
      this.badge = options.badge ?? ''
      this.image = options.image ?? ''
      this.onclick = this.onshow = this.onclose = this.onerror = null
      listen()
      this._id = null
      this._closeRequested = false
      ipcRenderer
        .invoke(WEB_NOTIFICATION_CHANNEL, { op: 'show', title: this.title, body: this.body, icon: this.icon, silent: Boolean(this.silent), tag: this.tag })
        .then((id) => {
          this._id = id
          live.set(id, this)
          if (this._closeRequested) this.close()
        })
        .catch((error) => this._dispatch('error', String(error?.message ?? error)))
    }

    close() {
      this._closeRequested = true
      if (this._id != null) ipcRenderer.invoke(WEB_NOTIFICATION_CHANNEL, { op: 'close', id: this._id }).catch(() => {})
    }

    _dispatch(type, message) {
      const event = new Event(type, { cancelable: type === 'click' })
      if (message) event.message = message
      this.dispatchEvent(event)
      const handler = this[`on${type}`]
      if (typeof handler === 'function') handler.call(this, event)
    }
  }

  target.Notification = Notification
  return Notification
}
