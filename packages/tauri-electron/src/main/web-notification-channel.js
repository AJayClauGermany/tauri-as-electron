/**
 * The IPC handler behind the web `Notification` of renderer pages
 * (../renderer/web-notification.js): an Electron `Notification` per page
 * notification, its events sent back to the page. Imported last by
 * src/index.js, like ./desktop-capture-channel.js.
 */
import { isMainProcess } from '../internal/runtime.js'
import { WEB_NOTIFICATION_CHANNEL, WEB_NOTIFICATION_EVENT } from '../internal/channels.js'
import { ipcMain } from './ipc-main.js'
import { Notification } from './notification.js'

const shown = new Map()
let nextId = 1

function handle(event, request) {
  if (request?.op === 'close') {
    shown.get(request.id)?.close()
    return null
  }
  const sender = event.sender
  const id = nextId++
  const notification = new Notification({
    title: String(request?.title ?? ''),
    body: String(request?.body ?? ''),
    silent: Boolean(request?.silent),
    // Page-relative icon URLs mean nothing to the system; keep absolute paths and names only.
    icon: typeof request?.icon === 'string' && !/^(?:https?:|data:|blob:|\.|\/\/)/.test(request.icon) && request.icon ? request.icon : undefined,
  })
  shown.set(id, notification)
  const forward = (type, message) => {
    if (type === 'close' || type === 'error') shown.delete(id)
    if (!sender?.isDestroyed?.()) sender?.send?.(WEB_NOTIFICATION_EVENT, { id, type, message })
  }
  notification.on('show', () => forward('show'))
  // Like Chromium: a click brings the page's window forward.
  notification.on('click', () => {
    forward('click')
    sender?._win?.focus?.()
  })
  notification.on('close', () => forward('close'))
  notification.on('failed', (_event, error) => forward('error', error))
  notification.show()
  return id
}

if (isMainProcess) ipcMain._handlers.set(WEB_NOTIFICATION_CHANNEL, handle)
