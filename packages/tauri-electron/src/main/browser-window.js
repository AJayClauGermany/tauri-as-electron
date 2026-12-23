/**
 * BrowserWindow and webContents, implemented with Tauri's WebviewWindow.
 *
 * Each BrowserWindow owns one Tauri WebviewWindow labelled
 * `electron-window-<id>`. Electron exposes many window getters synchronously
 * (getSize, isMaximized, getTitle, ...) while Tauri's are async, so the state
 * is cached here and refreshed from Tauri window events.
 *
 * Page-side behaviour (context menus, link clicks, window.open, console
 * messages, keyboard input, find-in-page) is reported by the renderer
 * bootstrap (src/renderer/bootstrap.js). Navigation events for every page,
 * remote ones included, come from tauri-plugin-electron's page-load hook.
 */
import { emitTo } from '@tauri-apps/api/event'
import { LogicalPosition, LogicalSize } from '@tauri-apps/api/dpi'
import { Menu as TauriMenu } from '@tauri-apps/api/menu'
import { UserAttentionType, ProgressBarStatus } from '@tauri-apps/api/window'
import { EventEmitter, createEvent } from '../internal/emitter.js'
import { bus } from '../internal/bus.js'
import { TO_RENDERER, deferred, report, warnOnce, NotImplementedError, deserializeError } from '../internal/runtime.js'
import { encode, decode } from '../internal/serialize.js'
import { native, hasNativePlugin, processInfo } from '../internal/native.js'
import { platform } from '../process.js'
import { toProjectPath, resolveAppPath } from '../internal/app-files.js'
import { resolveImage } from './native-image.js'
import { IpcMain } from './ipc-main.js'
import { transferPorts, closePortsAt } from './message-ports.js'
import { session as sessionModule } from './session.js'
import { isHandledPage, toNativeSchemeUrl } from './protocol.js'
import { createWebviewWindow } from './native-window.js'
import { downloadURL } from './downloads.js'
import { printToPDF, capturePage } from './capture.js'
import { trustedOriginOf, registerTrustedRenderer, trustedRendererRegistered } from './trusted-origins.js'
import { remoteChromeScript } from '../renderer/remote-chrome.js'
import { runBeforeUnload } from '../renderer/before-unload.js'
import { originOf } from '../renderer/window-proxy.js'
import { setUpPersistence, clearPersistedState } from './window-state.js'
import { screen } from './screen.js'

const windows = new Map()

// Menu.setApplicationMenu gives every window the new menu: hide it again where the bar is hidden.
bus.on('application-menu-set', () => {
  for (const win of windows.values()) if (win._menuBarHidden()) win._applyMenuBarVisibility()
})
const contentsById = new Map()
const contentsByLabel = new Map()
let nextId = 1
let focusedId = null

const SCHEME = /^[a-z][a-z0-9+.-]*:/i
const isMac = platform === 'darwin'

/** Events the renderer bootstrap only reports while the main process listens for them. */
// `menu-bar-alt` is internal: Alt pressed alone, for autoHideMenuBar.
const RENDERER_EVENTS = new Set([
  'context-menu', 'before-input-event', 'console-message', 'will-navigate', 'will-frame-navigate', 'zoom-changed', 'menu-bar-alt',
  // Reported by the renderer bootstrap only while something listens.
  'page-favicon-updated', 'update-target-url', 'media-started-playing', 'media-paused', 'audio-state-changed',
])

/** Whether a page refused to evaluate code because of its Content-Security-Policy (see views.js). */
function isCspEvalError(error) {
  return error?.name === 'EvalError' || /unsafe-eval|Content Security Policy/i.test(String(error?.message ?? ''))
}

/**
 * Turn a loadFile() path into an app-relative URL Tauri understands. Real
 * paths under the app root (`path.join(app.getAppPath(), 'index.html')`)
 * become project-relative first.
 */
export function fileToUrl(filePath, options = {}) {
  let p = String(toProjectPath(String(filePath))).replace(/\\/g, '/')
  if (p.startsWith('file://')) p = p.slice('file://'.length)
  p = p.replace(/^\/+/, '')
  // Electron Forge's Vite plugin packages renderer `name` at `.vite/renderer/<name>/`, and its
  // main process loads `path.join(__dirname, '../renderer/<name>/index.html')`.
  const forge = globalThis.__TAURI_ELECTRON_APP__?.forgeRenderers
  const renderer = forge && /^(?:\.vite\/)?renderer\/([^/]+)\/(.*)$/.exec(p)
  if (renderer && Object.hasOwn(forge, renderer[1])) p = (forge[renderer[1]] ? `${forge[renderer[1]]}/` : '') + renderer[2]
  let url = encodeURI(p)
  if (options.query && Object.keys(options.query).length) url += `?${new URLSearchParams(options.query)}`
  else if (options.search) url += options.search.startsWith('?') ? options.search : `?${options.search}`
  if (options.hash) url += options.hash.startsWith('#') ? options.hash : `#${options.hash}`
  return url
}

/**
 * `loadURL('file:///…/index.html')` → the app page at that path. There are no
 * local files to load in Tauri; with __dirname rewritten to project-relative
 * paths, `file://${__dirname}/index.html` names the page in the build.
 */
export function fileUrlToAppUrl(url) {
  if (!/^file:\/\//i.test(url)) return url
  const parsed = new URL(url)
  return fileToUrl(decodeURIComponent(parsed.pathname)) + parsed.search + parsed.hash
}

/**
 * URLs served by our own frontend get the renderer bootstrap; remote pages do
 * not, except those of trusted origins (see `BrowserWindow#_hasBootstrap`).
 */
function isAppUrl(url) {
  if (!SCHEME.test(url)) return true
  return typeof location !== 'undefined' && url.startsWith(location.origin)
}

function absoluteAppUrl(url) {
  if (SCHEME.test(url)) return url
  return new URL(url.replace(/^\/*/, '/'), location.origin).href
}

function toPhysicalToLogical(value, scale) {
  return Math.round(value / (scale || 1))
}

/** window.open() features string → BrowserWindow options (Electron's subset). */
export function parseWindowFeatures(features = '') {
  const options = {}
  for (const part of String(features).split(',')) {
    const [rawKey, rawValue = 'yes'] = part.split('=').map((s) => s.trim())
    if (!rawKey) continue
    const key = rawKey.toLowerCase()
    const value = rawValue.toLowerCase()
    const flag = value === 'yes' || value === '1' || value === 'true'
    const number = Number(rawValue)
    if (key === 'width' || key === 'innerwidth') options.width = number
    else if (key === 'height' || key === 'innerheight') options.height = number
    else if (key === 'left' || key === 'screenx') options.x = number
    else if (key === 'top' || key === 'screeny') options.y = number
    else if (key === 'resizable') options.resizable = flag
    else if (key === 'show') options.show = flag
    else if (key === 'frame') options.frame = flag
    else if (key === 'title') options.title = rawValue
  }
  return options
}

// ---------------------------------------------------------------------------
// webContents
// ---------------------------------------------------------------------------

/** Electron's webContents.navigationHistory, tracked from navigation events. */
class NavigationHistory {
  constructor(contents) {
    this._contents = contents
    this._entries = []
    this._index = -1
    this._pendingOffset = 0
  }

  _onNavigate(url, title) {
    if (this._pendingOffset) {
      this._index = Math.max(0, Math.min(this._entries.length - 1, this._index + this._pendingOffset))
      this._pendingOffset = 0
      if (this._entries[this._index]) this._entries[this._index].url = url
      return
    }
    if (this._entries[this._index]?.url === url) return
    this._entries.splice(this._index + 1)
    this._entries.push({ url, title: title ?? '' })
    this._index = this._entries.length - 1
  }

  _setTitle(title) {
    if (this._entries[this._index]) this._entries[this._index].title = title
  }

  canGoBack() { return this._index > 0 }
  canGoForward() { return this._index < this._entries.length - 1 }
  canGoToOffset(offset) { const i = this._index + offset; return i >= 0 && i < this._entries.length }
  getActiveIndex() { return this._index }
  length() { return this._entries.length }
  getEntryAtIndex(index) { const e = this._entries[index]; return e ? { ...e } : null }
  getAllEntries() { return this._entries.map((e) => ({ ...e })) }
  clear() { this._entries = this._entries.slice(this._index, this._index + 1); this._index = this._entries.length - 1 }
  removeEntryAtIndex(index) {
    if (index === this._index || !this._entries[index]) return false
    this._entries.splice(index, 1)
    if (index < this._index) this._index--
    return true
  }
  goBack() { this.goToOffset(-1) }
  goForward() { this.goToOffset(1) }
  goToIndex(index) { this.goToOffset(index - this._index) }
  goToOffset(offset) {
    if (!offset || !this.canGoToOffset(offset)) return
    this._pendingOffset = offset
    this._contents._pageCommand('history-go', { offset }, `history.go(${Number(offset)})`)
  }
}

/** Electron's WebFrameMain for the (only) main frame of a webContents. */
class WebFrameMain {
  constructor(contents) {
    this._contents = contents
    this.routingId = contents.id
    this.frameTreeNodeId = contents.id
    this.name = ''
    this.parent = null
    this.frames = []
    this.detached = false
  }

  get url() { return this._contents.getURL() }
  get origin() {
    try {
      const url = new URL(this.url)
      return url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin
    } catch {
      return ''
    }
  }
  get top() { return this }
  get framesInSubtree() { return [this] }
  get processId() { return this._contents.getProcessId() }
  get osProcessId() { return this._contents.getOSProcessId() }
  get visibilityState() { return this._contents._win.isVisible() ? 'visible' : 'hidden' }
  isDestroyed() { return this._contents.isDestroyed() }
  send(channel, ...args) { this._contents.send(channel, ...args) }
  postMessage(channel, message, transfer) { this._contents.postMessage(channel, message, transfer) }
  executeJavaScript(code) { return this._contents.executeJavaScript(code) }
  reload() { this._contents.reload(); return true }
  collectJavaScriptCallStack() { return Promise.resolve(undefined) }
  toJSON() { return { url: this.url, origin: this.origin, routingId: this.routingId, processId: this.processId } }
}


// Electron's vibrancy types → Tauri's (NSVisualEffectView materials).
const VIBRANCY = {
  titlebar: 'titlebar', selection: 'selection', menu: 'menu', popover: 'popover', sidebar: 'sidebar', header: 'headerView',
  sheet: 'sheet', window: 'windowBackground', hud: 'hudWindow', 'fullscreen-ui': 'fullScreenUI', tooltip: 'tooltip',
  content: 'contentBackground', 'under-window': 'underWindowBackground', 'under-page': 'underPageBackground',
  // Removed from Electron, still found in older apps.
  'appearance-based': 'appearanceBased', light: 'light', dark: 'dark', 'medium-light': 'mediumLight', 'ultra-dark': 'ultraDark',
}
const MATERIAL = { mica: 'mica', acrylic: 'acrylic', tabbed: 'tabbed' }
const EFFECT_STATE = { followWindow: 'followsWindowActiveState', active: 'active', inactive: 'inactive' }

/**
 * `vibrancy` (macOS) / `backgroundMaterial` (Windows 11) → Tauri's window
 * effects, or null for none. The page must leave its background transparent
 * for the material to show, as in Electron.
 */
export function windowEffects(vibrancy, material, state) {
  const effect = VIBRANCY[vibrancy] ?? MATERIAL[material]
  if (!effect) return null
  const effects = { effects: [effect] }
  if (EFFECT_STATE[state]) effects.state = EFFECT_STATE[state]
  return effects
}

/**
 * Runs in the page for webContents.sendInputEvent (serialized with
 * Function#toString, so it must not use anything from this module).
 */
function dispatchInputEvent(input) {
  const has = (name) => (input.modifiers ?? []).some((m) => String(m).toLowerCase() === name)
  const modifiers = { shiftKey: has('shift'), ctrlKey: has('control') || has('ctrl'), altKey: has('alt'), metaKey: has('meta') || has('cmd') || has('command') }
  const type = String(input.type)
  if (type === 'keyDown' || type === 'rawKeyDown' || type === 'keyUp' || type === 'char') {
    const target = document.activeElement ?? document.body
    const key = String(input.keyCode ?? '')
    if (type === 'char') {
      // Typing: the text goes where the caret is.
      if (!document.execCommand('insertText', false, key)) target.dispatchEvent(new InputEvent('input', { data: key, inputType: 'insertText', bubbles: true }))
      return
    }
    const named = { enter: 'Enter', return: 'Enter', tab: 'Tab', space: ' ', backspace: 'Backspace', delete: 'Delete', escape: 'Escape', esc: 'Escape', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown' }
    const value = named[key.toLowerCase()] ?? key
    const code = /^[a-z]$/i.test(value) ? `Key${value.toUpperCase()}` : /^[0-9]$/.test(value) ? `Digit${value}` : value === ' ' ? 'Space' : value
    target.dispatchEvent(new KeyboardEvent(type === 'keyUp' ? 'keyup' : 'keydown', { key: value, code, bubbles: true, cancelable: true, composed: true, ...modifiers }))
    return
  }
  const names = { mouseDown: 'mousedown', mouseUp: 'mouseup', mouseMove: 'mousemove', mouseEnter: 'mouseover', mouseLeave: 'mouseout', contextMenu: 'contextmenu', mouseWheel: 'wheel' }
  const name = names[type]
  if (!name) return
  const x = Number(input.x) || 0
  const y = Number(input.y) || 0
  const target = document.elementFromPoint(x, y) ?? document.body
  const button = { left: 0, middle: 1, right: 2 }[input.button ?? 'left'] ?? 0
  const init = { clientX: x, clientY: y, screenX: input.globalX ?? x, screenY: input.globalY ?? y, button, buttons: name === 'mousedown' ? 1 << button : 0, detail: input.clickCount ?? 1, bubbles: true, cancelable: true, composed: true, view: window, ...modifiers }
  if (name === 'wheel') {
    target.dispatchEvent(new WheelEvent('wheel', { ...init, deltaX: -(input.deltaX ?? 0), deltaY: -(input.deltaY ?? 0) }))
    return
  }
  target.dispatchEvent(new MouseEvent(name, init))
  const state = (window.__tauriElectronInput ??= {})
  if (name === 'mousedown') {
    state.down = target
    if (typeof target.focus === 'function') target.focus()
  } else if (name === 'mouseup') {
    if (state.down === target && button === 0) target.dispatchEvent(new MouseEvent('click', init))
    state.down = null
  }
}

export class WebContents extends EventEmitter {
  constructor(win) {
    super()
    this.id = win.id
    this._win = win
    this._url = ''
    this._title = ''
    this._zoomFactor = 1
    this._alive = false // the renderer bootstrap has reported did-finish-load
    this._loading = false
    this._queue = []
    this._pending = new Map()
    this._page = 0 // counts the pages gone for good (_pageEnded: destroyed, a view's window gone); not navigations
    this._nextRequest = 1
    this._css = new Map()
    this._windowOpenHandler = null
    this._subscriptions = new Set()
    this._devToolsOpened = false
    this._audioMuted = false
    this._userAgent = ''
    this._findRequest = 0
    this.ipc = new IpcMain()
    this.navigationHistory = new NavigationHistory(this)
    this.mainFrame = new WebFrameMain(this)
    this.session = win._session
    this.hostWebContents = null
    this.devToolsWebContents = null
    this.opener = null
    this.debugger = {
      attach() { throw new NotImplementedError('webContents.debugger.attach', { reason: 'unsupported', hint: 'The Chrome DevTools Protocol is not reachable from a Tauri webview.' }) },
      detach() {},
      isAttached: () => false,
      sendCommand: () => Promise.reject(new NotImplementedError('webContents.debugger.sendCommand', { reason: 'unsupported' })),
      on() { return this },
      once() { return this },
      removeListener() { return this },
      off() { return this },
    }
    contentsById.set(this.id, this)
    // When the main process starts listening for a page-side event, tell the page.
    this._newListener = (name) => {
      if (!RENDERER_EVENTS.has(name) || this._subscriptions.has(name)) return
      this._subscriptions.add(name)
      if (this._label) this._sendSubscriptions()
    }
  }

  get _label() {
    return this._win._label
  }

  _post(message) {
    const { transferred, ...rest } = message
    const label = this._label
    const page = this._page
    if (transferred) rest.ports = transferred.map((port) => port._transferred.id)
    const sent = emitTo(label, TO_RENDERER, { ...rest, to: label })
    if (!transferred) return sent.catch(report('webContents message'))
    // The ports postMessage() transferred live at `label` now; what reached
    // them meanwhile goes after this message, which creates them there.
    return sent.then(
      () => {
        // The page ended while the message was on its way: the ports went with it.
        const gone = this.isDestroyed() || this._page !== page
        for (const port of transferred) gone ? port._destinationGone(label) : port._flushTransferred(label)
      },
      (error) => {
        report('webContents message')(error)
        // Not sent: unless the webContents is gone, its page may still be there, so a port it gave us is told too.
        const goneLabel = this.isDestroyed() ? label : null
        for (const port of transferred) port._destinationGone(goneLabel)
      },
    )
  }

  /**
   * The page at `label` is gone for good: the webContents was destroyed, or
   * a view's window went away (the view gets a new page in its next window).
   * Ports that lived there or were on their way close, executeJavaScript()
   * calls waiting for it fail and their queued commands go. Other queued
   * messages drop with a destroyed webContents, and otherwise
   * (`keepQueue`) wait for the next page. (Navigations and reloads keep
   * their behaviour: what was sent for the next page waits for it.)
   */
  _pageEnded(label = this._label, { keepQueue = false } = {}) {
    this._page++
    this._alive = false
    // Everything this page owned is taken before any event below is emitted
    // (their listeners may send or execute again, for the next page).
    const dropped = []
    const kept = []
    for (const message of this._queue.splice(0)) {
      const execute = message.type === 'command' && message.name === 'execute'
      if (keepQueue && !execute) kept.push(message)
      else dropped.push(message)
    }
    const pending = [...this._pending.values()]
    this._pending.clear()
    this._queue.push(...kept)
    const reason = this.isDestroyed() ? 'Object has been destroyed' : 'The page was unloaded'
    for (const { reject } of pending) reject(new Error(reason))
    for (const message of dropped) for (const port of message.transferred ?? []) port._destinationGone(label)
    closePortsAt(label)
  }

  _postWhenAlive(message) {
    if (this._alive) this._post(message)
    // Nothing will be sent for a destroyed webContents: its ports close.
    else if (this.isDestroyed()) for (const port of message.transferred ?? []) port._destinationGone()
    else this._queue.push(message)
  }

  _command(name, data = {}) {
    this._postWhenAlive({ type: 'command', name, ...data })
  }

  /** Whether the page shown now has no renderer bootstrap (a remote or blank page): it is driven from Rust. */
  _withoutBootstrap() {
    return !this._alive && hasNativePlugin() && Boolean(this._win._native) && !this._win._creating && !this._win._hasBootstrap(this._url)
  }

  /** A command for the page: through the bootstrap, or as `script` evaluated natively in a page without it. */
  _pageCommand(name, data, script) {
    if (this._withoutBootstrap()) {
      import('./views.js').then(({ evaluateNatively }) => evaluateNatively(this, script)).catch(report(name))
      return
    }
    this._command(name, data)
  }

  _sendSubscriptions() {
    this._post({ type: 'command', name: 'subscribe', events: [...this._subscriptions] })
  }

  /** Called by the IPC bridge for messages from the renderer bootstrap. */
  _onLifecycle(name, data = {}) {
    switch (name) {
      case 'dom-ready':
        this._url = data.url ?? this._url
        if (this._subscriptions.size) this._sendSubscriptions()
        this.emit('dom-ready', createEvent())
        break
      case 'did-finish-load': {
        this._url = data.url ?? this._url
        this._title = data.title ?? this._title
        this._alive = true
        const queue = this._queue.splice(0)
        for (const message of queue) this._post(message)
        if (!hasNativePlugin()) this.navigationHistory._onNavigate(this._url, this._title)
        this.emit('did-frame-finish-load', createEvent(), true, this.getProcessId(), this.mainFrame.routingId)
        this.emit('did-finish-load', createEvent())
        this._win._onDidFinishLoad()
        break
      }
      case 'page-favicon-updated':
        this.emit('page-favicon-updated', createEvent(), data.favicons ?? [])
        break
      case 'update-target-url':
        this.emit('update-target-url', createEvent(), data.url ?? '')
        break
      case 'media-started-playing':
      case 'media-paused':
        this.emit(name, createEvent())
        break
      case 'audio-state-changed':
        this._audible = Boolean(data.audible)
        this.emit('audio-state-changed', createEvent({ audible: this._audible }))
        break
      case 'html-full-screen': {
        // element.requestFullscreen() in the page; also a window event in Electron.
        const which = data.entered ? 'enter-html-full-screen' : 'leave-html-full-screen'
        this.emit(which, createEvent())
        this._win.emit(which, createEvent())
        break
      }
      case 'page-title-updated': {
        this._title = data.title
        this.navigationHistory._setTitle(data.title)
        const event = createEvent()
        this.emit('page-title-updated', event, data.title, true)
        this._win._onPageTitleUpdated(data.title)
        break
      }
      case 'unload':
        this._alive = false
        break
      case 'before-unload-result': {
        const pending = this._pending.get(data.id)
        if (!pending) return
        this._pending.delete(data.id)
        pending.resolve(Boolean(data.cancelled))
        break
      }
      case 'exec-result': {
        const pending = this._pending.get(data.id)
        if (!pending) return
        this._pending.delete(data.id)
        if (data.ok) pending.resolve(decode(data.result))
        else pending.reject(deserializeError(data.error))
        break
      }
      case 'did-navigate-in-page':
        this._url = data.url
        this.navigationHistory._onNavigate(data.url, this._title)
        this.emit('did-navigate-in-page', createEvent({ url: data.url }), data.url, true, this.getProcessId(), this.mainFrame.routingId)
        break
      case 'will-navigate': {
        const event = createEvent({ url: data.url, isMainFrame: true, isSameDocument: false, frame: this.mainFrame, initiator: this.mainFrame })
        this.emit('will-frame-navigate', event)
        if (!event.defaultPrevented) this.emit('will-navigate', event, data.url)
        if (!event.defaultPrevented) this._post({ type: 'command', name: 'navigate', url: data.url })
        break
      }
      case 'window-open':
        this._onWindowOpen(data)
        break
      case 'opened-window':
        this._onOpenedWindow(data)
        break
      case 'context-menu':
        this.emit('context-menu', createEvent(), { ...data, frame: this.mainFrame, pageURL: data.pageURL ?? this._url })
        break
      case 'menu-bar-alt':
        this._win._onMenuBarAlt()
        break
      case 'before-input-event':
        // Without the synchronous bridge the page reports the key after the
        // fact: preventDefault() cannot keep it from the page then.
        this._onBeforeInput(data)
        break
      case 'console-message': {
        const levels = { verbose: 0, debug: 0, info: 1, log: 1, warning: 2, warn: 2, error: 3 }
        const event = createEvent({ level: data.level, message: data.message, lineNumber: data.lineNumber ?? 0, sourceId: data.sourceId ?? '', frame: this.mainFrame })
        this.emit('console-message', event, levels[data.level] ?? 1, data.message, data.lineNumber ?? 0, data.sourceId ?? '')
        break
      }
      case 'found-in-page':
        this.emit('found-in-page', createEvent(), data)
        break
      case 'zoom-changed':
        this.emit('zoom-changed', createEvent(), data.direction)
        break
      case 'drop-files':
        // Files dropped on the page (paths from Tauri's drag & drop event).
        break
      case 'webview-attach':
      case 'webview-detach':
      case 'webview-call':
      case 'guest-close':
        // <webview> elements of this page, window.close() in a guest (./views.js).
        bus.emit('guest-lifecycle', this, name, data)
        break
    }
  }

  /**
   * A key event the page is about to handle (asked synchronously by the
   * renderer bootstrap). True when a listener called preventDefault(): the
   * page then never sees the key, as in Electron.
   */
  _onBeforeInput(input) {
    const event = createEvent()
    this.emit('before-input-event', event, input)
    return event.defaultPrevented
  }

  /** Page loads reported by tauri-plugin-electron (every page, including remote ones). */
  _onPageLoad(kind, url) {
    if (kind === 'started') {
      this._crashed = false
      // A new load: whatever failed before is over (its error page may never have loaded).
      if (this._failedLoad !== undefined && this._failedLoad !== url) this._failedLoad = undefined
      this._loading = true
      this._url = url
      this.emit('did-start-loading', createEvent())
      this.emit('did-start-navigation', createEvent({ url, isSameDocument: false, isMainFrame: true, frame: this.mainFrame }), url, false, true)
      return
    }
    this._loading = false
    if (this._failedLoad !== undefined) {
      // The webview's error page for a load that failed ('did-fail-load' was
      // emitted, see ./tls-auth.js): not a page of the app's, and no load.
      this._failedLoad = undefined
      this._alive = false
      this.emit('did-stop-loading', createEvent())
      return
    }
    this._url = url
    this.navigationHistory._onNavigate(url, this._title)
    this.emit('did-frame-navigate', createEvent({ url }), url, 200, 'OK', true, this.getProcessId(), this.mainFrame.routingId)
    this.emit('did-navigate', createEvent({ url }), url, 200, 'OK')
    if (!this._win._hasBootstrap(url)) {
      // Nothing to talk to on this page (the last one's `unload` can be lost
      // while it goes away): loadURL() replaces the window instead.
      this._alive = false
      this._win._onDidFinishLoad(true)
    }
    this.emit('did-stop-loading', createEvent())
  }

  /** What a page does with the WindowProxy of a window it opened, or with its `window.opener`. */
  _onOpenedWindow({ action, id, url, message, targetOrigin }) {
    const origin = originOf(this._url)
    if (action === 'opener-post' || action === 'opener-focus') {
      const opener = this._win._openerContents
      if (!opener || opener.isDestroyed()) return
      if (action === 'opener-focus') opener.focus()
      else opener._command('window-message', { message, targetOrigin, origin, fromId: this._win._openerProxyId })
      return
    }
    const child = this._openedWindows?.get(id)
    if (!child || child.isDestroyed()) return
    if (action === 'close') child.close()
    else if (action === 'focus') child.focus()
    else if (action === 'navigate') child.loadURL(new URL(String(url), this._url || location.href).href).catch(() => {})
    else if (action === 'post') child.webContents._command('window-message', { message, targetOrigin, origin, fromOpener: true })
  }

  _onWindowOpen(data) {
    const proxyId = data.proxyId
    // The page holds a WindowProxy: tell it when the window is gone (or was never opened).
    const closed = () => {
      if (proxyId && !this.isDestroyed()) this._command('opened-window-state', { id: proxyId, closed: true })
    }
    const details = {
      url: data.url,
      frameName: data.frameName ?? '',
      features: data.features ?? '',
      disposition: data.disposition ?? 'new-window',
      referrer: { url: this._url, policy: 'strict-origin-when-cross-origin' },
      postBody: undefined,
    }
    let result = { action: 'allow' }
    if (this._windowOpenHandler) {
      try {
        result = this._windowOpenHandler(details) ?? { action: 'deny' }
      } catch (error) {
        report('setWindowOpenHandler handler')(error)
        closed()
        return
      }
    }
    if (result.action !== 'allow') {
      closed()
      return
    }
    // Like Electron, the child inherits the opener's webPreferences.
    const options = {
      ...parseWindowFeatures(details.features),
      ...(result.overrideBrowserWindowOptions ?? {}),
    }
    options.webPreferences = { ...this._win._options.webPreferences, ...options.webPreferences }
    const child = new BrowserWindow(options)
    child.webContents.opener = this.mainFrame
    // Electron closes child windows with their opener unless `outlivesOpener: true`.
    if (!result.outlivesOpener) {
      const closeChild = () => child.isDestroyed() || child.close()
      this.once('destroyed', closeChild)
      child.once('closed', () => this.removeListener('destroyed', closeChild))
    }
    if (proxyId) {
      // The opened page gets `window.opener` (../renderer/window-proxy.js).
      child._openerContents = this
      child._openerProxyId = proxyId
      ;(this._openedWindows ??= new Map()).set(proxyId, child)
      child.once('closed', () => {
        this._openedWindows?.delete(proxyId)
        closed()
      })
    }
    let url = details.url
    try {
      url = new URL(details.url, this._url || location.href).href
    } catch {
      /* keep as is */
    }
    child.loadURL(url)
    this.emit('did-create-window', child, { ...details, options })
  }

  send(channel, ...args) {
    if (this.isDestroyed()) throw new Error('Object has been destroyed')
    this._postWhenAlive({ type: 'send', channel: String(channel), args: encode(args) })
  }

  /** Transfers MessagePortMain objects; the page receives DOM MessagePorts in event.ports. */
  postMessage(channel, message, transfer = []) {
    if (this.isDestroyed()) throw new Error('Object has been destroyed')
    const args = encode([message])
    // Transferred (neutered) now, as in Electron, even if the message waits
    // for the page; the label is the page's when the message is sent.
    const ports = transferPorts(transfer, null, { deferQueue: true })
    this._postWhenAlive({ type: 'send', channel: String(channel), args, ...(ports ? { transferred: [...transfer] } : {}) })
  }

  /** Runs `code` in the page and resolves with the (structured-cloneable) result. */
  executeJavaScript(code, _userGesture) {
    if (this.isDestroyed()) return Promise.reject(new Error('Object has been destroyed'))
    // Remote pages have no bootstrap to run it: evaluate natively, once the page has loaded.
    if (this._withoutBootstrap()) return this._afterLoad().then(() => import('./views.js')).then(({ evaluateInView }) => evaluateInView(this, code))
    const id = this._nextRequest++
    const { promise, resolve, reject } = deferred()
    this._pending.set(id, { resolve, reject })
    this._command('execute', { id, code: String(code) })
    // A page whose CSP forbids eval (Electron's recommended policy does) refuses the bootstrap's
    // eval; Electron's executeJavaScript is not subject to it: evaluate natively instead.
    return promise.catch((error) => {
      if (!hasNativePlugin() || !isCspEvalError(error)) throw error
      return import('./views.js').then(({ evaluateNatively }) => evaluateNatively(this, code))
    })
  }

  executeJavaScriptInIsolatedWorld(_worldId, scripts) {
    return Promise.all(scripts.map((script) => this.executeJavaScript(script.code))).then((results) => results.at(-1))
  }

  loadURL(url, options) {
    return this._win.loadURL(url, options)
  }

  loadFile(filePath, options) {
    return this._win.loadFile(filePath, options)
  }

  reload() {
    if (this._alive) {
      this._alive = false
      this._post({ type: 'command', name: 'reload' })
    } else if (this._crashed || this._withoutBootstrap()) {
      native('view_navigate', { label: this._label, reload: true }).catch(report('reload'))
    }
  }

  reloadIgnoringCache() {
    this.reload()
  }

  stop() {
    this._pageCommand('stop', {}, 'window.stop()')
  }

  /**
   * Before the window closes, the page's `beforeunload` handlers run; when
   * they cancel, `will-prevent-unload` is emitted and the window stays open
   * unless a listener calls `preventDefault()` (Electron's behaviour, without
   * a dialog). Resolves with true when the close is cancelled.
   */
  async _beforeUnloadCancelled() {
    let cancelled = false
    try {
      if (this._alive) {
        const id = this._nextRequest++
        const { promise, resolve, reject } = deferred()
        this._pending.set(id, { resolve, reject })
        this._post({ type: 'command', name: 'before-unload', id })
        // A page that does not answer (busy, or gone) does not keep its window open.
        const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 1000))
        cancelled = await Promise.race([promise, timeout])
        this._pending.delete(id)
      } else if (this._withoutBootstrap() && !this._crashed) {
        const { evaluateNatively } = await import('./views.js')
        const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 1000))
        cancelled = await Promise.race([evaluateNatively(this, `(${runBeforeUnload})()`), timeout])
      }
    } catch {
      cancelled = false
    }
    if (cancelled !== true) return false
    const event = createEvent()
    this.emit('will-prevent-unload', event)
    return !event.defaultPrevented
  }

  /** The page's web process ended (`event: 'gone'`) or hangs (`'unresponsive'`), from tauri-plugin-electron. */
  _onRenderProcess(event, details = {}) {
    if (event === 'unresponsive') {
      this._win.emit?.('unresponsive', createEvent())
      this.emit('unresponsive', createEvent())
      return
    }
    if (event !== 'gone' || this.isDestroyed()) return
    this._crashed = true
    this._loading = false
    // What waited for this page (executeJavaScript) fails; messages wait for the reloaded page.
    this._pageEnded(this._label, { keepQueue: true })
    const info = { reason: details.reason ?? 'crashed', exitCode: details.exitCode ?? -1 }
    this.emit('render-process-gone', createEvent(), info)
    bus.emit('render-process-gone', this, info)
  }

  /** Resolves once the page that is loading now (if any) has loaded. */
  _afterLoad() {
    if (!this._loading) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        this.removeListener('did-stop-loading', done)
        this.removeListener('destroyed', done)
        resolve()
      }
      this.on('did-stop-loading', done)
      this.on('destroyed', done)
    })
  }

  // Deprecated (Electron 32) aliases of navigationHistory.
  canGoBack() { return this.navigationHistory.canGoBack() }
  canGoForward() { return this.navigationHistory.canGoForward() }
  canGoToOffset(offset) { return this.navigationHistory.canGoToOffset(offset) }
  goBack() { this.navigationHistory.goBack() }
  goForward() { this.navigationHistory.goForward() }
  goToIndex(index) { this.navigationHistory.goToIndex(index) }
  goToOffset(offset) { this.navigationHistory.goToOffset(offset) }
  clearHistory() { this.navigationHistory.clear() }

  getURL() {
    return this._url
  }

  getTitle() {
    return this._title || this._win._state.title
  }

  isLoading() {
    return this._loading || !this._alive
  }

  isLoadingMainFrame() {
    return this.isLoading()
  }

  isWaitingForResponse() {
    return false
  }

  isDestroyed() {
    return this._win.isDestroyed()
  }

  isCrashed() {
    return Boolean(this._crashed)
  }

  /** Ends the page's web process (Linux); 'render-process-gone' follows with reason 'killed'. */
  forcefullyCrashRenderer() {
    if (!hasNativePlugin() || this.isDestroyed()) return
    native('crash_renderer', { label: this._label }).then((done) => {
      if (!done) warnOnce('forcefullyCrashRenderer', 'webContents.forcefullyCrashRenderer() only works on Linux in tauri-electron.')
    }, report('forcefullyCrashRenderer'))
  }

  isFocused() {
    return this._win.isFocused()
  }

  focus() {
    this._win.focus()
  }

  getType() {
    return 'window'
  }

  isOffscreen() {
    return false
  }

  // --- zoom --------------------------------------------------------------------

  setZoomFactor(factor) {
    if (!(factor > 0)) throw new Error("'zoomFactor' must be a double greater than 0.0")
    this._zoomFactor = factor
    this._win._call((n) => n.setZoom(factor), 'setZoomFactor')
  }

  getZoomFactor() {
    return this._zoomFactor
  }

  get zoomFactor() {
    return this.getZoomFactor()
  }

  set zoomFactor(factor) {
    this.setZoomFactor(factor)
  }

  setZoomLevel(level) {
    this.setZoomFactor(Math.pow(1.2, level))
  }

  getZoomLevel() {
    return Math.log(this._zoomFactor) / Math.log(1.2)
  }

  get zoomLevel() {
    return this.getZoomLevel()
  }

  set zoomLevel(level) {
    this.setZoomLevel(level)
  }

  setVisualZoomLevelLimits() {
    return Promise.resolve()
  }

  // --- page content ------------------------------------------------------------

  insertCSS(css) {
    const key = `tauri-electron-css-${this._nextRequest++}`
    this._css.set(key, css)
    return this.executeJavaScript(
      `(() => { const s = document.createElement('style'); s.id = ${JSON.stringify(key)}; s.textContent = ${JSON.stringify(String(css))}; document.head.appendChild(s); })()`,
    ).then(() => key)
  }

  removeInsertedCSS(key) {
    this._css.delete(key)
    return this.executeJavaScript(`document.getElementById(${JSON.stringify(key)})?.remove()`).then(() => undefined)
  }

  _execCommand(command, value) {
    const args = value === undefined ? JSON.stringify(command) : `${JSON.stringify(command)}, false, ${JSON.stringify(value)}`
    this.executeJavaScript(`document.execCommand(${args})`).catch(report(command))
  }

  undo() { this._execCommand('undo') }
  redo() { this._execCommand('redo') }
  cut() { this._execCommand('cut') }
  copy() { this._execCommand('copy') }
  paste() { this._execCommand('paste') }
  pasteAndMatchStyle() { this._execCommand('paste') }
  delete() { this._execCommand('delete') }
  selectAll() { this._execCommand('selectAll') }
  unselect() { this.executeJavaScript('window.getSelection()?.removeAllRanges()').catch(report('unselect')) }
  insertText(text) { this._execCommand('insertText', String(text)); return Promise.resolve() }
  replace(text) { this._execCommand('insertText', String(text)) }
  replaceMisspelling(text) { this._execCommand('insertText', String(text)) }
  centerSelection() {}
  scrollToTop() { this.executeJavaScript('window.scrollTo(0, 0)').catch(report('scrollToTop')) }
  scrollToBottom() { this.executeJavaScript('window.scrollTo(0, document.documentElement.scrollHeight)').catch(report('scrollToBottom')) }
  copyImageAt() { warnOnce('copyImageAt', 'webContents.copyImageAt() is a no-op in tauri-electron.') }

  /** Uses window.find(); emits 'found-in-page' with the match count. */
  findInPage(text, options = {}) {
    const requestId = ++this._findRequest
    this._command('find', { requestId, text: String(text), options })
    return requestId
  }

  stopFindInPage(action = 'clearSelection') {
    this._command('stop-find', { action })
  }

  print(_options, callback) {
    this.executeJavaScript('window.print()').then(() => callback?.(true, ''), (error) => callback?.(false, String(error)))
  }

  getPrintersAsync() {
    return Promise.resolve([])
  }

  // --- devtools (tauri-plugin-electron; debug builds or its `devtools` feature) ---

  openDevTools() {
    if (this._win._options.webPreferences?.devTools === false) return
    // Apps call this right after `new BrowserWindow()` (Forge's templates do): wait for the webview.
    const created = this._win._nativeReady?.promise ?? Promise.resolve()
    created.then(() => native('open_devtools', { label: this._label })).then((opened) => {
      if (!opened) {
        warnOnce('devtools', 'webContents.openDevTools() needs a debug build (or the `devtools` feature of tauri-plugin-electron).')
        return
      }
      this._devToolsOpened = true
      this.emit('devtools-opened')
    }, () => warnOnce('devtools', 'webContents.openDevTools() needs tauri-plugin-electron.'))
  }

  closeDevTools() {
    if (!this._devToolsOpened) return
    this._devToolsOpened = false
    native('close_devtools', { label: this._label }).catch(report('closeDevTools'))
    this.emit('devtools-closed')
  }

  toggleDevTools() {
    if (this._devToolsOpened) this.closeDevTools()
    else this.openDevTools()
  }

  isDevToolsOpened() {
    return this._devToolsOpened
  }

  isDevToolsFocused() {
    return false
  }

  inspectElement() {
    this.openDevTools()
  }

  // --- misc ------------------------------------------------------------------

  setWindowOpenHandler(handler) {
    this._windowOpenHandler = typeof handler === 'function' ? handler : null
  }

  setAudioMuted(muted) {
    this._audioMuted = Boolean(muted)
    this.executeJavaScript(`document.querySelectorAll('audio,video').forEach((m) => { m.muted = ${this._audioMuted} })`).catch(report('setAudioMuted'))
  }

  isAudioMuted() {
    return this._audioMuted
  }

  get audioMuted() { return this._audioMuted }
  set audioMuted(value) { this.setAudioMuted(value) }

  /** From the page's media elements (the renderer bootstrap reports them while 'audio-state-changed' is listened to). */
  isCurrentlyAudible() {
    return Boolean(this._audible)
  }

  setUserAgent(userAgent) {
    this._userAgent = String(userAgent)
    warnOnce('setUserAgent', 'webContents.setUserAgent() applies to windows created afterwards (Tauri sets the user agent at creation).')
  }

  getUserAgent() {
    return this._userAgent || this.session?.getUserAgent?.() || (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  }

  get userAgent() { return this.getUserAgent() }
  set userAgent(value) { this.setUserAgent(value) }

  setBackgroundThrottling(allowed) {
    this._win._options.webPreferences = { ...this._win._options.webPreferences, backgroundThrottling: Boolean(allowed) }
  }

  getBackgroundThrottling() {
    return this._win._options.webPreferences?.backgroundThrottling !== false
  }

  get backgroundThrottling() { return this.getBackgroundThrottling() }
  set backgroundThrottling(value) { this.setBackgroundThrottling(value) }

  /**
   * Synthesized input: DOM events dispatched in the page (keyboard events on
   * the focused element, mouse events on the element at `x`, `y`; `char`
   * inserts its text). They are not trusted events, so default actions that
   * need a real user gesture do not happen; 'mouseUp' after 'mouseDown' on
   * the same element also clicks it, and focuses it as a real click does.
   */
  sendInputEvent(input) {
    if (!input || typeof input.type !== 'string') throw new TypeError('Invalid event object')
    this.executeJavaScript(`(${dispatchInputEvent})(${JSON.stringify(input)})`).catch(report('webContents.sendInputEvent'))
  }

  /** One frame per page: a message for the main frame is `send()`; other frames do not exist here. */
  sendToFrame(frameId, channel, ...args) {
    const id = Array.isArray(frameId) ? frameId[1] : frameId
    if (id === this.mainFrame.routingId) this.send(channel, ...args)
  }

  get focusedFrame() { return this.mainFrame }
  setZoomMode(mode) { this._zoomMode = mode }
  getZoomMode() { return this._zoomMode ?? 'default' }
  get zoomMode() { return this.getZoomMode() }
  set zoomMode(mode) { this.setZoomMode(mode) }
  isBeingCaptured() { return false }
  isPainting() { return false }
  startPainting() {}
  stopPainting() {}
  setImageAnimationPolicy() {}
  showDefinitionForSelection() {}
  getAllSharedWorkers() { return [] }
  inspectSharedWorker() {}
  inspectSharedWorkerById() {}
  inspectServiceWorker() {}
  setDevToolsWebContents() {}
  setDevToolsTitle() {}
  getDevToolsTitle() { return '' }
  addWorkSpace() {}
  removeWorkSpace() {}
  setCaretBrowsingEnabled(enabled) { this._caretBrowsing = Boolean(enabled) }
  isCaretBrowsingEnabled() { return Boolean(this._caretBrowsing) }
  get caretBrowsingEnabled() { return this.isCaretBrowsingEnabled() }
  set caretBrowsingEnabled(enabled) { this.setCaretBrowsingEnabled(enabled) }
  setWebRTCUDPPortRange(range) { this._webRTCUDPPortRange = range }
  getWebRTCUDPPortRange() { return this._webRTCUDPPortRange ?? { min: 0, max: 0 } }
  get frameRate() { return this.getFrameRate() }
  set frameRate(fps) { this.setFrameRate(fps) }
  setIgnoreMenuShortcuts() {}
  setWebRTCIPHandlingPolicy(policy) { this._webRTCIPHandlingPolicy = policy }
  getWebRTCIPHandlingPolicy() { return this._webRTCIPHandlingPolicy ?? 'default' }
  setFrameRate() {}
  getFrameRate() { return 60 }
  invalidate() {}
  /**
   * Drags files out of the window (feature `start-drag` of
   * tauri-plugin-electron). Call it from the page's `dragstart`, through IPC,
   * as in Electron's native-file-drag-drop tutorial.
   */
  startDrag(item = {}) {
    const files = Array.isArray(item.files) ? item.files : item.file ? [item.file] : []
    if (!files.length) throw new TypeError("Must specify either 'file' or 'files' option")
    if (item.icon === undefined || item.icon === null) throw new TypeError("Must specify non-empty 'icon' option")
    if (!hasNativePlugin()) return warnOnce('startDrag', 'webContents.startDrag() needs tauri-plugin-electron.')
    const label = this._label
    resolveImage(item.icon)
      .catch(() => null)
      .then((icon) => native('start_drag', { label, files: files.map((file) => resolveAppPath(String(file)).path), icon: icon ? [...new Uint8Array(icon)] : null }))
      .catch(report('webContents.startDrag'))
  }
  beginFrameSubscription() { throw new NotImplementedError('webContents.beginFrameSubscription', { reason: 'unsupported' }) }
  endFrameSubscription() {}
  getMediaSourceId() { throw new NotImplementedError('webContents.getMediaSourceId', { reason: 'unsupported', hint: 'Sources cannot be chosen by the app: getUserMedia({ chromeMediaSource: \'desktop\' }) opens the webview\'s screen picker.' }) }

  /** Single native process: the app's pid (from tauri-plugin-electron). */
  getOSProcessId() {
    return processInfo()?.pid ?? 0
  }

  getProcessId() {
    return this.id
  }

  /** The visible page as a NativeImage (./capture.js). */
  capturePage(rect, opts) {
    return capturePage(this, rect, opts)
  }

  /** A PDF of the page (./capture.js). */
  printToPDF(options) {
    return printToPDF(this, options)
  }

  savePage() {
    return Promise.reject(new NotImplementedError('webContents.savePage', { reason: 'unsupported' }))
  }

  /** Emits the session's 'will-download' (./downloads.js). */
  downloadURL(url, options) {
    downloadURL(this.session, this, url, options)
  }

  close() {
    this._win.close()
  }
}

export const webContents = {
  getAllWebContents: () => [...contentsById.values()],
  getFocusedWebContents: () => BrowserWindow.getFocusedWindow()?.webContents ?? null,
  fromId: (id) => contentsById.get(id),
  fromFrame: (frame) => frame?._contents,
  fromDevToolsTargetId: () => undefined,
}

export function webContentsFromLabel(label) {
  return contentsByLabel.get(label)
}

/**
 * For ./views.js: the webContents of views and `<webview>` guests share the
 * ids, IPC routing (by webview label) and page-load events of windows.
 */
export const guests = {
  nextId: () => nextId++,
  all: () => [...contentsById.values()],
  register(contents, label) {
    contentsById.set(contents.id, contents)
    contentsByLabel.set(label, contents)
  },
  forgetLabel(label) {
    contentsByLabel.delete(label)
  },
  unregister(contents, label) {
    contentsById.delete(contents.id)
    if (label && contentsByLabel.get(label) === contents) contentsByLabel.delete(label)
  },
  absoluteAppUrl: (url) => absoluteAppUrl(url),
}

/** webFrameMain module: only main frames exist in tauri-electron. */
export const webFrameMain = {
  fromId: (_processId, routingId) => contentsById.get(routingId)?.mainFrame,
  fromFrameToken: () => undefined,
}

// ---------------------------------------------------------------------------
// BrowserWindow
// ---------------------------------------------------------------------------

/** Escape hatch: `new BrowserWindow({ tauri: { ...WebviewWindow options } })`. */
export class BrowserWindow extends EventEmitter {
  constructor(options = {}) {
    super()
    this.id = nextId++
    this._options = { ...options }
    this._generation = 0
    this._label = ''
    this._native = null
    this._creating = false
    this._nativeReady = deferred()
    this._nativeReady.promise.catch(() => {})
    this._destroyed = false
    this._shownOnce = false
    this._readyToShowEmitted = false
    this._loadWaiters = []
    this._parent = options.parent ?? null
    const prefs = options.webPreferences ?? {}
    this._session = prefs.session ?? (prefs.partition ? sessionModule.fromPartition(prefs.partition) : sessionModule.defaultSession)
    const width = options.width ?? 800
    const height = options.height ?? 600
    this._state = {
      title: options.title ?? (typeof document !== 'undefined' ? document.title : '') ?? '',
      x: options.x ?? 0,
      y: options.y ?? 0,
      width,
      height,
      contentWidth: width,
      contentHeight: height,
      minWidth: options.minWidth ?? 0,
      minHeight: options.minHeight ?? 0,
      maxWidth: options.maxWidth ?? 0,
      maxHeight: options.maxHeight ?? 0,
      visible: options.show !== false,
      focused: false,
      maximized: false,
      minimized: false,
      fullscreen: Boolean(options.fullscreen || options.kiosk),
      resizable: options.resizable !== false,
      movable: options.movable !== false,
      minimizable: options.minimizable !== false,
      maximizable: options.maximizable !== false,
      closable: options.closable !== false,
      focusable: options.focusable !== false,
      fullscreenable: options.fullscreenable !== false,
      enabled: true,
      alwaysOnTop: Boolean(options.alwaysOnTop),
      skipTaskbar: Boolean(options.skipTaskbar),
      kiosk: Boolean(options.kiosk),
      backgroundColor: options.backgroundColor ?? '#FFFFFF',
      scaleFactor: 1,
      menuBarVisible: !options.autoHideMenuBar,
      // Like Electron, frameless windows (and a hidden title bar on Windows / Linux) show no menu bar.
      frameless: options.frame === false || (!isMac && ['hidden', 'hiddenInset', 'customButtonsOnHover'].includes(options.titleBarStyle)),
      autoHideMenuBar: Boolean(options.autoHideMenuBar),
      opacity: options.opacity ?? 1,
      documentEdited: false,
      representedFilename: '',
      aspectRatio: 0,
    }
    // `name` + `windowStatePersistence`: bounds and display mode from the last run (./window-state.js).
    setUpPersistence(this)
    this.webContents = new WebContents(this)
    if (options.autoHideMenuBar) this.webContents._newListener('menu-bar-alt')
    windows.set(this.id, this)
    bus.emit('browser-window-created', this)
    bus.emit('web-contents-created', this.webContents)
    if (options.modal && this._parent && !isMac) {
      // Electron on Windows/Linux disables the parent while a modal child is open.
      this._parent.setEnabled(false)
      this.once('closed', () => this._parent?.isDestroyed() || this._parent.setEnabled(true))
    }

    // Electron windows exist (and are shown) as soon as they are constructed.
    // Tauri needs the URL up front, so creation waits until the first
    // loadURL()/loadFile() - which virtually always happens synchronously
    // right after the constructor. Fall back to a blank window otherwise.
    setTimeout(() => {
      if (!this._native && !this._creating && !this._destroyed) this._createNative('about:blank')
    }, 0)
  }

  // --- native window lifecycle ---------------------------------------------

  /** Electron webPreferences / options → Tauri WebviewWindow options. */
  _nativeOptions(url) {
    const o = this._options
    const s = this._state
    const prefs = o.webPreferences ?? {}
    const hasPosition = o.x !== undefined && o.y !== undefined
    const native = {
      url,
      title: s.title,
      width: s.width,
      height: s.height,
      center: o.center ?? !hasPosition,
      resizable: s.resizable,
      maximizable: s.maximizable,
      minimizable: s.minimizable,
      closable: s.closable,
      alwaysOnTop: s.alwaysOnTop,
      fullscreen: s.fullscreen,
      skipTaskbar: s.skipTaskbar,
      decorations: o.frame !== false,
      transparent: Boolean(o.transparent),
      visible: s.visible,
      focus: s.visible && s.focusable && o.focusable !== false,
      focusable: s.focusable,
      contentProtected: Boolean(o.contentProtection),
      visibleOnAllWorkspaces: Boolean(o.visibleOnAllWorkspaces),
      shadow: o.hasShadow !== false,
      // Electron enables DevTools unless webPreferences.devTools is false.
      devtools: prefs.devTools !== false,
      ...this._session?._tauriWebviewOptions?.(),
    }
    if (hasPosition) Object.assign(native, { x: o.x, y: o.y })
    if (o.minWidth || o.minHeight) Object.assign(native, { minWidth: o.minWidth ?? 0, minHeight: o.minHeight ?? 0 })
    if (o.maxWidth || o.maxHeight) Object.assign(native, { maxWidth: o.maxWidth ?? 1e5, maxHeight: o.maxHeight ?? 1e5 })
    if (o.backgroundColor) native.backgroundColor = o.backgroundColor
    if (this._parent?._label) native.parent = this._parent._label
    if (o.titleBarStyle === 'hidden' || o.titleBarStyle === 'hiddenInset' || o.titleBarStyle === 'customButtonsOnHover') {
      // macOS keeps the traffic lights over the content; elsewhere Electron
      // removes the title bar (a frameless window).
      if (isMac) {
        native.titleBarStyle = 'overlay'
        native.hiddenTitle = true
      } else {
        native.decorations = false
      }
    }
    if (o.trafficLightPosition) native.trafficLightPosition = new LogicalPosition(o.trafficLightPosition.x, o.trafficLightPosition.y)
    if (o.tabbingIdentifier) native.tabbingIdentifier = o.tabbingIdentifier
    const effects = windowEffects(isMac ? o.vibrancy : null, isMac ? null : o.backgroundMaterial, o.visualEffectState)
    if (effects) native.windowEffects = effects
    if (prefs.backgroundThrottling === false) native.backgroundThrottling = 'disabled'
    if (prefs.javascript === false) native.javascriptDisabled = true
    if (prefs.zoomFactor) this.webContents._zoomFactor = prefs.zoomFactor
    const userAgent = this.webContents._userAgent || this._session?._userAgent
    if (userAgent) native.userAgent = userAgent
    return { ...native, ...o.tauri }
  }

  /** What the renderer bootstrap reads synchronously before the preload runs. */
  _rendererConfig() {
    const prefs = this._options.webPreferences ?? {}
    const info = processInfo()
    // Electron's defaults: contextIsolation and sandbox on, nodeIntegration
    // off. Before Electron 20, preloads were not sandboxed by default.
    const contextIsolation = prefs.contextIsolation !== false
    const nodeIntegration = Boolean(prefs.nodeIntegration)
    const electronMajor = globalThis.__TAURI_ELECTRON_APP__?.electron
    const sandbox = prefs.sandbox ?? !(nodeIntegration || (typeof electronMajor === 'number' && electronMajor < 20))
    // Node built-ins for the page (nodeIntegration) or its unsandboxed preload,
    // which share one world here. tauri-plugin-electron grants the window.
    const node = !sandbox
    return {
      id: this.webContents.id,
      argv: [info?.execPath ?? '', ...(prefs.additionalArguments ?? []).map(String)],
      execPath: info?.execPath ?? '',
      pid: info?.pid ?? 0,
      // A context-isolated preload's `process.env` is not reachable from the
      // page in Electron. tauri-electron has no isolated world, so the
      // environment is only exposed when isolation is off anyway, or when
      // the window has Node (and can read it from the system anyway).
      env: contextIsolation && !node ? {} : info?.env ?? {},
      contextIsolation,
      nodeIntegration,
      sandbox,
      node,
      appEntries: globalThis.__TAURI_ELECTRON_APP__?.entries ?? [],
      // Web Workers with Node (../renderer/node-workers.js); Rust grants the window for them.
      nodeInWorker: Boolean(prefs.nodeIntegrationInWorker),
      zoomFactor: this.webContents._zoomFactor,
      titleBarOverlay: this._titleBarOverlayConfig(),
      // process.versions in the page: electron / chrome as the main process has them, and the runtime's.
      versions: Object.fromEntries(['electron', 'chrome', 'tauri', 'webview'].filter((k) => globalThis.process?.versions?.[k]).map((k) => [k, globalThis.process.versions[k]])),
      // The page may use <webview> (./views.js, ../renderer/webview-tag.js).
      webviewTag: Boolean(prefs.webviewTag),
      // Opened by window.open() from a page that holds its WindowProxy: `window.opener`.
      opener: Boolean(this._openerContents),
      // The preloads this window runs: its own and its session's (../renderer/preload-gate.js).
      preloads: [prefs.preload, ...(this._session?.getPreloads?.() ?? [])].filter((file) => typeof file === 'string' && file),
    }
  }

  /**
   * The window controls the renderer bootstrap draws for `titleBarStyle:
   * 'hidden'` + `titleBarOverlay` (Windows and Linux; macOS keeps its own
   * traffic lights), or null.
   */
  _titleBarOverlayConfig() {
    const o = this._options
    const hidden = o.titleBarStyle === 'hidden' || o.titleBarStyle === 'hiddenInset' || o.titleBarStyle === 'customButtonsOnHover'
    if (isMac || !hidden || !o.titleBarOverlay) return null
    const overlay = o.titleBarOverlay === true ? {} : { ...o.titleBarOverlay }
    return { ...overlay, minimizable: this._state.minimizable, maximizable: this._state.maximizable, closable: this._state.closable }
  }

  /** Frameless (or a hidden title bar): pages drag the window by `-webkit-app-region`, as in Electron. */
  _framelessChrome() {
    const o = this._options
    return o.frame === false || ['hidden', 'hiddenInset', 'customButtonsOnHover'].includes(o.titleBarStyle)
  }

  _createNative(url) {
    const generation = ++this._generation
    const label = `electron-window-${this.id}${generation > 1 ? `-${generation}` : ''}`
    this._label = label
    this._creating = true
    contentsByLabel.set(label, this.webContents)
    url = toNativeSchemeUrl(url)
    this.webContents._url = url
    this.webContents._alive = false
    // With trusted origins, the renderer script for their pages is handed to
    // tauri-plugin-electron before the first window is created.
    const configured = hasNativePlugin()
      ? Promise.all([native('set_window_config', { label, config: this._rendererConfig() }).catch(report('window config')), registerTrustedRenderer()])
      : Promise.resolve()
    configured.then(() => {
      if (this._destroyed || this._label !== label) return
      this._spawnNative(label, url)
    })
  }

  _spawnNative(label, url) {
    // Created with the trusted origins' renderer script (an initialization script).
    this._trustedRenderer = trustedRendererRegistered()
    const native = createWebviewWindow(label, this._nativeOptions(url), {
      permissionHandler: typeof this._session?._handlers?.permissionRequest === 'function',
      // The session chose its proxy (setProxy), so a window without one goes direct.
      proxyConfigured: Boolean(this._session?._proxyConfigured),
      // The session.webRequest events with a listener (http(s) requests of the page).
      webRequest: this._session?.webRequest?._events?.() ?? [],
      // Frameless windows: drag regions and titleBarOverlay controls in remote pages too.
      remoteChrome: this._framelessChrome() ? remoteChromeScript({ titleBarOverlay: this._titleBarOverlayConfig() }) : null,
    })
    const previous = this._native
    this._native = native
    this._creating = false
    if (previous) {
      this._nativeReady = deferred()
      this._nativeReady.promise.catch(() => {})
      previous.destroy().catch(report('replace window'))
    }
    const isCurrent = () => this._native === native && !this._destroyed

    native.once('tauri://created', () => {
      if (!isCurrent()) return
      this._nativeReady.resolve(native)
      this._attachNativeListeners(native, isCurrent)
      this._refreshGeometry()
      if (this.webContents._zoomFactor !== 1) native.setZoom(this.webContents._zoomFactor).catch(report('setZoom'))
      if (this._options.icon) this.setIcon(this._options.icon)
      if (this._menuBarHidden()) this._applyMenuBarVisibility()
      if (!this._hasBootstrap(url)) {
        // No bootstrap in remote/blank pages: tauri-plugin-electron reports
        // the load; synthesize it if that does not happen in time.
        this._syntheticLoad = setTimeout(() => isCurrent() && this._onDidFinishLoad(true), hasNativePlugin() ? 3000 : 300)
      }
    })
    native.once('tauri://error', (event) => {
      if (!isCurrent()) return
      const error = new Error(`Failed to create window: ${JSON.stringify(event.payload)}`)
      this._nativeReady.reject(error)
      for (const waiter of this._loadWaiters.splice(0)) waiter.reject(error)
      this.webContents.emit('did-fail-load', createEvent(), -2, error.message, url, true, 0, 0)
      console.error('[tauri-electron]', error)
    })
  }

  _attachNativeListeners(native, isCurrent) {
    native.onResized(() => isCurrent() && this._scheduleRefresh('resize'))
    native.onMoved(() => isCurrent() && this._scheduleRefresh('move'))
    native.onScaleChanged(({ payload }) => {
      if (isCurrent()) this._state.scaleFactor = payload.scaleFactor
    })
    native.onFocusChanged(({ payload: focused }) => {
      if (!isCurrent() || this._state.focused === focused) return
      this._state.focused = focused
      if (focused) focusedId = this.id
      else if (focusedId === this.id) focusedId = null
      this.emit(focused ? 'focus' : 'blur', createEvent())
      this.webContents.emit(focused ? 'focus' : 'blur')
      bus.emit(focused ? 'browser-window-focus' : 'browser-window-blur', this)
    })
    native.onCloseRequested(async (tauriEvent) => {
      if (!isCurrent()) return
      const event = createEvent()
      this.emit('close', event)
      // Then the page's beforeunload, which may keep the window open too ("unsaved changes").
      if (event.defaultPrevented || (await this.webContents._beforeUnloadCancelled())) {
        tauriEvent.preventDefault()
        bus.emit('window-close-prevented', this)
      }
    })
    native.listen('tauri://destroyed', () => {
      if (isCurrent()) this._onDestroyed()
    })
  }

  _onDestroyed() {
    if (this._destroyed) return
    this._destroyed = true
    clearTimeout(this._syntheticLoad)
    this.webContents._pageEnded()
    windows.delete(this.id)
    contentsById.delete(this.id)
    contentsByLabel.delete(this._label)
    if (hasNativePlugin()) native('set_window_config', { label: this._label, config: null }).catch(() => {})
    if (focusedId === this.id) focusedId = null
    this.webContents.emit('destroyed', createEvent())
    this.emit('closed')
    bus.emit('browser-window-closed', this)
  }

  _call(fn, what) {
    if (this._destroyed) return Promise.resolve()
    return this._nativeReady.promise.then(fn).catch(report(`BrowserWindow.${what}`))
  }

  _scheduleRefresh(reason) {
    clearTimeout(this._refreshTimer)
    this._refreshTimer = setTimeout(() => this._refreshGeometry(reason), 16)
  }

  async _refreshGeometry(reason) {
    const native = this._native
    if (!native || this._destroyed) return
    try {
      const [scale, position, outer, inner, maximized, minimized, fullscreen, visible] = await Promise.all([
        native.scaleFactor(),
        native.outerPosition(),
        native.outerSize(),
        native.innerSize(),
        native.isMaximized(),
        native.isMinimized(),
        native.isFullscreen(),
        native.isVisible(),
      ])
      const s = this._state
      const before = { ...s }
      this._mapped ||= visible
      const requested = this._unmapped() ? { width: s.width, height: s.height, contentWidth: s.contentWidth, contentHeight: s.contentHeight } : null
      Object.assign(s, {
        scaleFactor: scale,
        x: toPhysicalToLogical(position.x, scale),
        y: toPhysicalToLogical(position.y, scale),
        width: toPhysicalToLogical(outer.width, scale),
        height: toPhysicalToLogical(outer.height, scale),
        contentWidth: toPhysicalToLogical(inner.width, scale),
        contentHeight: toPhysicalToLogical(inner.height, scale),
        maximized,
        minimized,
        fullscreen,
        visible,
        ...requested,
      })
      if (!maximized && !minimized && !fullscreen) this._normalBounds = { x: s.x, y: s.y, width: s.width, height: s.height }
      if (reason === 'resize') this.emit('resize', createEvent())
      if (reason === 'move') this.emit('move', createEvent())
      // 'resized' / 'moved': once, when the resize or move has ended.
      if (reason === 'resize' || reason === 'move') {
        const settled = reason === 'resize' ? 'resized' : 'moved'
        clearTimeout(this._settleTimers?.[settled])
        ;(this._settleTimers ??= {})[settled] = setTimeout(() => {
          if (!this._destroyed) this.emit(settled, createEvent())
        }, 250)
      }
      if (maximized !== before.maximized) this.emit(maximized ? 'maximize' : 'unmaximize', createEvent())
      if (minimized !== before.minimized) this.emit(minimized ? 'minimize' : 'restore', createEvent())
      if (fullscreen !== before.fullscreen) this.emit(fullscreen ? 'enter-full-screen' : 'leave-full-screen', createEvent())
      if (visible !== before.visible) this.emit(visible ? 'show' : 'hide', createEvent())
    } catch (error) {
      report('window state refresh')(error)
    }
  }

  /** Never shown yet, on Linux: GTK gives such a window a placeholder size (200×200). */
  _unmapped() {
    return platform === 'linux' && !this._mapped
  }

  /**
   * Whether a page at `url` runs the renderer bootstrap (and reports its
   * lifecycle): the app's own pages, and pages of trusted origins in a window
   * created with their renderer script.
   */
  _hasBootstrap(url) {
    if (url === 'about:blank') return false
    return isAppUrl(url) || isHandledPage(url) || (Boolean(this._trustedRenderer) && trustedOriginOf(url) !== null)
  }

  _onDidFinishLoad(synthetic = false) {
    clearTimeout(this._syntheticLoad)
    if (synthetic) {
      this.webContents._loading = false
      this.webContents.emit('dom-ready', createEvent())
      this.webContents.emit('did-finish-load', createEvent())
    }
    for (const waiter of this._loadWaiters.splice(0)) waiter.resolve()
    if (!this._readyToShowEmitted) {
      this._readyToShowEmitted = true
      this.emit('ready-to-show', createEvent())
    }
  }

  _onPageTitleUpdated(title) {
    const event = createEvent()
    this.emit('page-title-updated', event, title, true)
    // Like Electron, the window title follows <title> unless prevented.
    if (!event.defaultPrevented && title) this.setTitle(title)
  }

  // --- loading -------------------------------------------------------------

  loadURL(url, options) {
    url = fileUrlToAppUrl(String(url))
    if (options?.userAgent) this.webContents._userAgent = options.userAgent
    const { promise, resolve, reject } = deferred()
    this._loadWaiters.push({ resolve, reject })
    if (!this._native && !this._creating) {
      this._createNative(url)
    } else if (this.webContents._alive && this._hasBootstrap(url)) {
      this.webContents._alive = false
      this.webContents._post({ type: 'command', name: 'navigate', url: absoluteAppUrl(toNativeSchemeUrl(url)) })
    } else if (this._hasViews?.() || (hasNativePlugin() && this._native && !this._creating)) {
      // A page without the bootstrap (remote or blank) cannot navigate itself: Rust navigates the
      // webview in place, which keeps its history (and the child views of ./views.js).
      this.webContents._alive = false
      const label = this._label
      const created = this._hasViews?.() ? Promise.resolve() : this._nativeReady.promise
      created.then(() => native('view_navigate', { label, url: absoluteAppUrl(toNativeSchemeUrl(url)) })).catch((error) => {
        for (const waiter of this._loadWaiters.splice(0)) waiter.reject(error)
      })
    } else {
      // The current page has no bootstrap (blank or remote), so it cannot
      // navigate itself: replace the native window, keeping its geometry.
      this._options = { ...this._options, x: this._state.x, y: this._state.y, center: false }
      this._createNative(url)
    }
    return promise
  }

  loadFile(filePath, options) {
    return this.loadURL(fileToUrl(filePath, options))
  }

  reload() {
    this.webContents.reload()
  }

  // --- visibility / focus ----------------------------------------------------

  show() {
    this._state.visible = true
    this._call(async (n) => {
      await n.show()
      // GTK shows every child of a window it shows, a hidden menu bar included.
      if (this._menuBarHidden()) this._applyMenuBarVisibility()
      await n.setFocus()
    }, 'show')
  }

  showInactive() {
    this._state.visible = true
    this._call(async (n) => {
      await n.show()
      if (this._menuBarHidden()) this._applyMenuBarVisibility()
    }, 'showInactive')
  }

  hide() {
    this._state.visible = false
    this._call((n) => n.hide(), 'hide')
  }

  isVisible() {
    return this._state.visible
  }

  focus() {
    this._call((n) => n.setFocus(), 'focus')
  }

  blur() {
    warnOnce('blur', 'BrowserWindow.blur() is a no-op in tauri-electron.')
  }

  isFocused() {
    return this._state.focused
  }

  close() {
    this._call((n) => n.close(), 'close')
  }

  destroy() {
    if (!this._native && !this._destroyed) {
      this._onDestroyed()
      return
    }
    this._call((n) => n.destroy(), 'destroy')
  }

  isDestroyed() {
    return this._destroyed
  }

  setEnabled(enabled) {
    this._state.enabled = Boolean(enabled)
    this._call((n) => n.setEnabled(Boolean(enabled)), 'setEnabled')
  }

  isEnabled() {
    return this._state.enabled
  }

  // --- state -----------------------------------------------------------------

  minimize() {
    this._state.minimized = true
    this._call((n) => n.minimize(), 'minimize')
  }

  restore() {
    this._state.minimized = false
    this._call(async (n) => {
      await n.unminimize()
      if (!this._state.visible) await n.show()
      await n.setFocus()
    }, 'restore')
  }

  isMinimized() {
    return this._state.minimized
  }

  maximize() {
    this._state.maximized = true
    this._call(async (n) => {
      await n.maximize()
      if (!this._state.visible) {
        this._state.visible = true
        await n.show()
      }
    }, 'maximize')
  }

  unmaximize() {
    this._state.maximized = false
    this._call((n) => n.unmaximize(), 'unmaximize')
  }

  isMaximized() {
    return this._state.maximized
  }

  isNormal() {
    return !this._state.maximized && !this._state.minimized && !this._state.fullscreen
  }

  setFullScreen(flag) {
    this._state.fullscreen = Boolean(flag)
    this._call((n) => n.setFullscreen(Boolean(flag)), 'setFullScreen')
  }

  isFullScreen() {
    return this._state.fullscreen
  }

  get fullScreen() { return this.isFullScreen() }
  set fullScreen(flag) { this.setFullScreen(flag) }

  setSimpleFullScreen(flag) {
    this._state.fullscreen = Boolean(flag)
    this._call((n) => (isMac ? n.setSimpleFullscreen(Boolean(flag)) : n.setFullscreen(Boolean(flag))), 'setSimpleFullScreen')
  }

  isSimpleFullScreen() {
    return this.isFullScreen()
  }

  get simpleFullScreen() { return this.isSimpleFullScreen() }
  set simpleFullScreen(flag) { this.setSimpleFullScreen(flag) }

  setFullScreenable(flag) {
    this._state.fullscreenable = Boolean(flag)
  }

  isFullScreenable() {
    return this._state.fullscreenable
  }

  get fullScreenable() { return this.isFullScreenable() }
  set fullScreenable(flag) { this.setFullScreenable(flag) }

  setKiosk(flag) {
    this._state.kiosk = Boolean(flag)
    this.setFullScreen(flag)
  }

  isKiosk() {
    return this._state.kiosk
  }

  get kiosk() { return this.isKiosk() }
  set kiosk(flag) { this.setKiosk(flag) }

  // --- title -------------------------------------------------------------------

  setTitle(title) {
    this._state.title = String(title)
    this._call((n) => n.setTitle(String(title)), 'setTitle')
  }

  getTitle() {
    return this._state.title
  }

  get title() { return this.getTitle() }
  set title(value) { this.setTitle(value) }

  // --- geometry ------------------------------------------------------------------

  getBounds() {
    const s = this._state
    return { x: s.x, y: s.y, width: s.width, height: s.height }
  }

  setBounds(bounds) {
    const next = { ...this.getBounds(), ...bounds }
    this.setPosition(next.x, next.y)
    this.setSize(next.width, next.height)
  }

  getContentBounds() {
    const s = this._state
    return { x: s.x, y: s.y, width: s.contentWidth, height: s.contentHeight }
  }

  setContentBounds(bounds) {
    const next = { ...this.getContentBounds(), ...bounds }
    this.setPosition(next.x, next.y)
    this.setContentSize(next.width, next.height)
  }

  /** Bounds of the window when it is neither maximized, minimized nor full screen. */
  getNormalBounds() {
    return this.isNormal() ? this.getBounds() : { ...(this._normalBounds ?? this.getBounds()) }
  }

  getSize() {
    return [this._state.width, this._state.height]
  }

  setSize(width, height) {
    Object.assign(this._state, { width, height })
    this._call((n) => n.setSize(new LogicalSize(width, height)), 'setSize')
  }

  getContentSize() {
    return [this._state.contentWidth, this._state.contentHeight]
  }

  setContentSize(width, height) {
    // The outer size follows (same frame) until the native size is read back.
    const s = this._state
    Object.assign(s, { width: width + (s.width - s.contentWidth), height: height + (s.height - s.contentHeight), contentWidth: width, contentHeight: height })
    this._call((n) => n.setSize(new LogicalSize(width, height)), 'setContentSize')
  }

  getPosition() {
    return [this._state.x, this._state.y]
  }

  setPosition(x, y) {
    Object.assign(this._state, { x, y })
    this._call((n) => n.setPosition(new LogicalPosition(x, y)), 'setPosition')
  }

  center() {
    const area = this._unmapped() ? screen.getDisplayMatching(this.getBounds())?.workArea : null
    if (!area) return void this._call((n) => n.center(), 'center')
    const { width, height } = this._state
    this.setPosition(Math.round(area.x + (area.width - width) / 2), Math.round(area.y + (area.height - height) / 2))
  }

  setMinimumSize(width, height) {
    Object.assign(this._state, { minWidth: width, minHeight: height })
    this._call((n) => n.setMinSize(width || height ? new LogicalSize(width, height) : null), 'setMinimumSize')
  }

  getMinimumSize() {
    return [this._state.minWidth, this._state.minHeight]
  }

  setMaximumSize(width, height) {
    Object.assign(this._state, { maxWidth: width, maxHeight: height })
    this._call((n) => n.setMaxSize(width || height ? new LogicalSize(width || 1e5, height || 1e5) : null), 'setMaximumSize')
  }

  getMaximumSize() {
    return [this._state.maxWidth, this._state.maxHeight]
  }

  setAspectRatio(aspectRatio) {
    this._state.aspectRatio = aspectRatio
    warnOnce('setAspectRatio', 'BrowserWindow.setAspectRatio() is a no-op in tauri-electron.')
  }

  // --- behaviour flags -------------------------------------------------------------

  setResizable(flag) {
    this._state.resizable = Boolean(flag)
    this._call((n) => n.setResizable(Boolean(flag)), 'setResizable')
  }

  isResizable() {
    return this._state.resizable
  }

  get resizable() { return this.isResizable() }
  set resizable(flag) { this.setResizable(flag) }

  setMovable(flag) {
    this._state.movable = Boolean(flag)
    warnOnce('setMovable', 'BrowserWindow.setMovable() only updates cached state in tauri-electron.')
  }

  isMovable() {
    return this._state.movable
  }

  get movable() { return this.isMovable() }
  set movable(flag) { this.setMovable(flag) }

  setMinimizable(flag) {
    this._state.minimizable = Boolean(flag)
    this._call((n) => n.setMinimizable(Boolean(flag)), 'setMinimizable')
  }

  isMinimizable() {
    return this._state.minimizable
  }

  get minimizable() { return this.isMinimizable() }
  set minimizable(flag) { this.setMinimizable(flag) }

  setMaximizable(flag) {
    this._state.maximizable = Boolean(flag)
    this._call((n) => n.setMaximizable(Boolean(flag)), 'setMaximizable')
  }

  isMaximizable() {
    return this._state.maximizable
  }

  get maximizable() { return this.isMaximizable() }
  set maximizable(flag) { this.setMaximizable(flag) }

  setClosable(flag) {
    this._state.closable = Boolean(flag)
    this._call((n) => n.setClosable(Boolean(flag)), 'setClosable')
  }

  isClosable() {
    return this._state.closable
  }

  get closable() { return this.isClosable() }
  set closable(flag) { this.setClosable(flag) }

  setFocusable(flag) {
    this._state.focusable = Boolean(flag)
    this._call((n) => n.setFocusable(Boolean(flag)), 'setFocusable')
  }

  isFocusable() {
    return this._state.focusable
  }

  get focusable() { return this.isFocusable() }
  set focusable(flag) { this.setFocusable(flag) }

  setAlwaysOnTop(flag) {
    const changed = this._state.alwaysOnTop !== Boolean(flag)
    this._state.alwaysOnTop = Boolean(flag)
    this._call((n) => n.setAlwaysOnTop(Boolean(flag)), 'setAlwaysOnTop')
    if (changed) this.emit('always-on-top-changed', createEvent(), Boolean(flag))
  }

  isAlwaysOnTop() {
    return this._state.alwaysOnTop
  }

  moveTop() {
    this.focus()
  }

  moveAbove() {}

  setSkipTaskbar(flag) {
    this._state.skipTaskbar = Boolean(flag)
    this._call((n) => n.setSkipTaskbar(Boolean(flag)), 'setSkipTaskbar')
  }

  setVisibleOnAllWorkspaces(flag) {
    this._state.visibleOnAllWorkspaces = Boolean(flag)
    this._call((n) => n.setVisibleOnAllWorkspaces(Boolean(flag)), 'setVisibleOnAllWorkspaces')
  }

  isVisibleOnAllWorkspaces() {
    return Boolean(this._state.visibleOnAllWorkspaces)
  }

  get visibleOnAllWorkspaces() { return this.isVisibleOnAllWorkspaces() }
  set visibleOnAllWorkspaces(flag) { this.setVisibleOnAllWorkspaces(flag) }

  setContentProtection(flag) {
    this._state.contentProtected = Boolean(flag)
    this._call((n) => n.setContentProtected(Boolean(flag)), 'setContentProtection')
  }

  isContentProtected() {
    return Boolean(this._state.contentProtected)
  }

  /**
   * With `{ forward: true }` the page keeps receiving mouse moves (as
   * synthetic `mousemove` / `mouseenter` / `mouseleave`) while clicks go
   * through: the cursor is followed from here, 30 times a second.
   */
  setIgnoreMouseEvents(ignore, options = {}) {
    this._call((n) => n.setIgnoreCursorEvents(Boolean(ignore)), 'setIgnoreMouseEvents')
    const forwarding = Boolean(this._forwardTimer)
    clearInterval(this._forwardTimer)
    this._forwardTimer = null
    if (forwarding && this.webContents._alive) this.webContents._post({ type: 'command', name: 'forward-mouse', reset: true })
    if (!ignore || !options?.forward) return
    let last = ''
    this._forwardTimer = setInterval(() => {
      if (this._destroyed) {
        clearInterval(this._forwardTimer)
        return
      }
      if (!this.webContents._alive || !this._state.visible) return
      let point
      try {
        point = screen.getCursorScreenPoint()
      } catch {
        return
      }
      const s = this._state
      // The page's top-left corner: under the title bar, if there is one.
      const x = Math.round(point.x - s.x - Math.max(0, (s.width - s.contentWidth) / 2))
      const y = Math.round(point.y - s.y - Math.max(0, s.height - s.contentHeight))
      const inside = x >= 0 && y >= 0 && x < s.contentWidth && y < s.contentHeight
      const key = inside ? `${x},${y}` : 'out'
      if (key === last) return
      last = key
      this.webContents._post({ type: 'command', name: 'forward-mouse', ...(inside ? { x, y } : { leave: true }) })
    }, 33)
  }

  setBackgroundColor(color) {
    this._state.backgroundColor = color
    this._call((n) => n.setBackgroundColor(color), 'setBackgroundColor')
  }

  getBackgroundColor() {
    return this._state.backgroundColor
  }

  /** Windows and macOS, as in Electron (on Linux the opacity stays 1). */
  setOpacity(opacity) {
    const value = Math.min(Math.max(Number(opacity), 0), 1)
    if (Number.isNaN(value) || platform === 'linux') return
    this._state.opacity = value
    if (!hasNativePlugin()) return warnOnce('setOpacity', 'BrowserWindow.setOpacity() needs tauri-plugin-electron.')
    this._call(() => native('set_window_opacity', { label: this._label, opacity: value }), 'setOpacity')
  }

  getOpacity() {
    return platform === 'linux' ? 1 : this._state.opacity ?? 1
  }

  get opacity() { return this.getOpacity() }
  set opacity(value) { this.setOpacity(value) }

  setHasShadow(flag) {
    this._state.hasShadow = Boolean(flag)
    this._call((n) => n.setShadow(Boolean(flag)), 'setHasShadow')
  }

  hasShadow() {
    return this._state.hasShadow !== false
  }

  get shadow() { return this.hasShadow() }
  set shadow(flag) { this.setHasShadow(flag) }

  setProgressBar(progress, options = {}) {
    // options.mode (Windows): 'error' / 'paused' colour the bar; 'indeterminate' / 'none' as progress > 1 / < 0.
    const MODES = { none: ProgressBarStatus.None, normal: ProgressBarStatus.Normal, indeterminate: ProgressBarStatus.Indeterminate, error: ProgressBarStatus.Error, paused: ProgressBarStatus.Paused }
    const status = progress < 0 ? ProgressBarStatus.None : progress > 1 ? ProgressBarStatus.Indeterminate : (MODES[options?.mode] ?? ProgressBarStatus.Normal)
    const value = Math.max(0, Math.min(100, Math.round(progress * 100)))
    this._call((n) => n.setProgressBar({ status, progress: value }), 'setProgressBar')
  }

  flashFrame(flag) {
    this._call((n) => n.requestUserAttention(flag ? UserAttentionType.Informational : null), 'flashFrame')
  }

  setIcon(icon) {
    this._call(async (n) => {
      const image = await resolveImage(icon)
      if (image) await n.setIcon(image)
    }, 'setIcon')
  }

  /** Windows taskbar overlay icon. */
  setOverlayIcon(overlay) {
    if (platform !== 'win32') return
    this._call(async (n) => n.setOverlayIcon((await resolveImage(overlay)) ?? undefined), 'setOverlayIcon')
  }

  setDocumentEdited(flag) {
    this._state.documentEdited = Boolean(flag)
  }

  isDocumentEdited() {
    return this._state.documentEdited
  }

  get documentEdited() { return this.isDocumentEdited() }
  set documentEdited(flag) { this.setDocumentEdited(flag) }

  setRepresentedFilename(filename) {
    this._state.representedFilename = filename
  }

  getRepresentedFilename() {
    return this._state.representedFilename
  }

  get representedFilename() { return this.getRepresentedFilename() }
  set representedFilename(flag) { this.setRepresentedFilename(flag) }

  // Platform chrome Tauri does not expose to JavaScript: accepted, no effect.
  /** Restyle the window controls drawn for titleBarOverlay (color, symbolColor, height). */
  setTitleBarOverlay(options = {}) {
    if (!this._options.titleBarOverlay) return
    const current = this._options.titleBarOverlay === true ? {} : this._options.titleBarOverlay
    this._options.titleBarOverlay = { ...current, ...options }
    const overlay = this._titleBarOverlayConfig()
    if (!overlay) return
    if (hasNativePlugin() && this._label) native('set_window_config', { label: this._label, config: this._rendererConfig() }).catch(report('setTitleBarOverlay'))
    this.webContents._command('title-bar-overlay', { overlay })
  }
  setWindowButtonVisibility(visible) { this._windowButtonVisibility = Boolean(visible) }
  setWindowButtonPosition(position) { this._windowButtonPosition = position }
  getWindowButtonPosition() { return this._windowButtonPosition ?? this._options.trafficLightPosition ?? null }
  setTouchBar() {}
  setSheetOffset() {}
  addTabbedWindow() { warnOnce('addTabbedWindow', 'BrowserWindow.addTabbedWindow() is a no-op in tauri-electron.') }
  mergeAllWindows() {}
  moveTabToNewWindow() {}
  toggleTabBar() {}
  selectNextTab() {}
  selectPreviousTab() {}
  showAllTabs() {}
  /** macOS: an NSVisualEffectView material behind the page (Tauri window effects); `null` removes it. */
  setVibrancy(type, options = {}) {
    if (!isMac) return
    const effects = windowEffects(type, null, this._options.visualEffectState)
    this._state.vibrancy = type ?? null
    void options
    this._call((n) => (effects ? n.setEffects(effects) : n.clearEffects()), 'setVibrancy')
  }

  /** Windows 11: `'mica'`, `'acrylic'` or `'tabbed'` behind the page; `'none'` / `'auto'` remove it. */
  setBackgroundMaterial(material) {
    if (platform !== 'win32') return
    const effects = windowEffects(null, material)
    this._state.backgroundMaterial = material
    this._call((n) => (effects ? n.setEffects(effects) : n.clearEffects()), 'setBackgroundMaterial')
  }

  blurWebView() {}
  focusOnWebView() { this.webContents.focus() }
  isSnapped() { return false }
  get snapped() { return false }
  isTabletMode() { return false }
  hookWindowMessage() {}
  unhookWindowMessage() {}
  unhookAllWindowMessages() {}
  isWindowMessageHooked() { return false }
  setHiddenInMissionControl(hidden) { this._hiddenInMissionControl = Boolean(hidden) }
  isHiddenInMissionControl() { return Boolean(this._hiddenInMissionControl) }
  setAutoHideCursor() {}
  showDefinitionForSelection() {}
  get tabbingIdentifier() { return this._options.tabbingIdentifier }
  get accessibleTitle() { return this._accessibleTitle ?? '' }
  set accessibleTitle(title) { this._accessibleTitle = String(title) }
  get excludedFromShownWindowsMenu() { return Boolean(this._excludedFromShownWindowsMenu) }
  set excludedFromShownWindowsMenu(flag) { this._excludedFromShownWindowsMenu = Boolean(flag) }
  setThumbarButtons() { return false }
  setThumbnailClip() { return false }
  setThumbnailToolTip() { return false }
  setAppDetails() {}
  setShape() {}
  previewFile() {}
  closeFilePreview() {}
  invalidateShadow() {}
  setAccentColor() {}
  getAccentColor() { return '' }
  getMediaSourceId() { throw new NotImplementedError('BrowserWindow.getMediaSourceId', { reason: 'unsupported', hint: 'Sources cannot be chosen by the app: getUserMedia({ chromeMediaSource: \'desktop\' }) opens the webview\'s screen picker.' }) }

  // --- menus ---------------------------------------------------------------------------

  setMenu(menu) {
    this._menu = menu ?? null
    // Hidden items' accelerators (./menu.js).
    bus.emit('window-menu-set', this)
    this._call(async (n) => {
      // Tauri has no JS "remove menu" call; an empty menu is the closest match.
      const native = menu ? await menu._build() : await TauriMenu.new({ items: [] })
      await native.setAsWindowMenu(n)
      // A new menu shows: hide it again if the bar is meant to be hidden.
      if (this._menuBarHidden()) this._applyMenuBarVisibility()
    }, 'setMenu')
  }

  removeMenu() {
    this.setMenu(null)
  }

  /** Show or hide the window's menu bar (Windows and Linux; macOS has none per window). */
  _menuBarHidden() {
    return !this._state.menuBarVisible || this._state.frameless
  }

  _applyMenuBarVisibility() {
    if (isMac || !hasNativePlugin() || this._destroyed) return
    const visible = !this._menuBarHidden()
    this._call(() => native('set_menu_visible', { label: this._label, visible }), 'setMenuBarVisibility')
  }

  setMenuBarVisibility(visible) {
    this._state.menuBarVisible = Boolean(visible)
    this._applyMenuBarVisibility()
  }

  isMenuBarVisible() {
    return this._state.menuBarVisible
  }

  get menuBarVisible() { return this.isMenuBarVisible() }
  set menuBarVisible(flag) { this.setMenuBarVisibility(flag) }

  /** Hides the menu bar; Alt (pressed and released alone) toggles it, as in Electron. */
  setAutoHideMenuBar(hide) {
    hide = Boolean(hide)
    if (hide === this._state.autoHideMenuBar) return
    this._state.autoHideMenuBar = hide
    this._state.menuBarVisible = !hide
    if (hide) this.webContents._newListener('menu-bar-alt')
    this._applyMenuBarVisibility()
  }

  _onMenuBarAlt() {
    if (!this._state.autoHideMenuBar) return
    this._state.menuBarVisible = !this._state.menuBarVisible
    this._applyMenuBarVisibility()
  }

  isMenuBarAutoHide() {
    return this._state.autoHideMenuBar
  }

  get autoHideMenuBar() { return this.isMenuBarAutoHide() }
  set autoHideMenuBar(hide) { this.setAutoHideMenuBar(hide) }

  // --- parent / child ---------------------------------------------------------------------

  getParentWindow() {
    return this._parent
  }

  setParentWindow(parent) {
    this._parent = parent
    warnOnce('setParentWindow', 'BrowserWindow.setParentWindow() only takes effect for windows created afterwards.')
  }

  getChildWindows() {
    return BrowserWindow.getAllWindows().filter((win) => win._parent === this)
  }

  isModal() {
    return Boolean(this._options.modal)
  }

  getNativeWindowHandle() {
    throw new NotImplementedError('BrowserWindow.getNativeWindowHandle', { reason: 'unsupported', hint: 'Native handles exist only in Rust (tauri::Window::hwnd / ns_window / gtk_window).' })
  }

  capturePage(rect, opts) {
    return this.webContents.capturePage(rect, opts)
  }

  // --- statics ------------------------------------------------------------------------------

  static getAllWindows() {
    return [...windows.values()]
  }

  static getFocusedWindow() {
    return focusedId != null ? windows.get(focusedId) ?? null : null
  }

  static fromId(id) {
    return windows.get(id) ?? null
  }

  /** Forgets what `windowStatePersistence` saved for windows named `name`. */
  static clearPersistedState(name) {
    clearPersistedState(name)
  }

  static fromWebContents(contents) {
    return contents?._win ?? null
  }

  // contentView, setBrowserView & co. come from ./views.js, which also
  // extends fromWebContents and fromBrowserView to views.
  static fromBrowserView() {
    return null
  }
}

/** Electron 28+ name for a window without web contents; aliased for convenience. */
export const BaseWindow = BrowserWindow

/**
 * `tauri-electron:new-window`: window.open() or a target=_blank link in a page
 * without the renderer bootstrap (a remote page), through setWindowOpenHandler.
 */
export function onNativeNewWindow({ label, url, width, height, x, y }) {
  const features = [width != null && `width=${Math.round(width)}`, height != null && `height=${Math.round(height)}`, x != null && `left=${Math.round(x)}`, y != null && `top=${Math.round(y)}`].filter(Boolean).join(',')
  contentsByLabel.get(label)?._onWindowOpen({ url, frameName: '', features, disposition: features ? 'new-window' : 'foreground-tab' })
}

/** `tauri-electron:render-process` from tauri-plugin-electron: a page's web process ended or hangs. */
export function onRenderProcess({ label, event, reason, exitCode }) {
  contentsByLabel.get(label)?._onRenderProcess(event, { reason, exitCode })
}

/** Route page-load events from tauri-plugin-electron to the right webContents. */
export function onPageLoad({ label, url, event }) {
  contentsByLabel.get(label)?._onPageLoad(event, url)
}
