/**
 * Electron's (experimental) window state persistence (docs/ROADMAP.md E8):
 * `new BrowserWindow({ name, windowStatePersistence: true | { bounds, displayMode } })`
 * restores the window's bounds and display mode (maximized, full screen,
 * kiosk) from its last run and emits 'persisted-state-restored';
 * `BaseWindow.clearPersistedState(name)` forgets them.
 *
 * The state is kept in the main process page's localStorage (one entry per
 * name), saved whenever the window is moved, resized, maximized or put in
 * full screen, and when it closes. Restored bounds are fitted to the
 * displays there are now: a window that would end up off every display is
 * moved onto the nearest one (and shrunk to its work area).
 */
import { warnOnce } from '../internal/runtime.js'
import { screen } from './screen.js'

const PREFIX = 'tauri-electron:window-state:'
const names = new Set()

function storage() {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** `windowStatePersistence` → `{ bounds, displayMode }`, or null when off. */
export function persistenceOptions(options = {}) {
  const value = options.windowStatePersistence
  if (!value || typeof options.name !== 'string' || !options.name) return null
  const config = value === true ? {} : value
  return { bounds: config.bounds !== false, displayMode: config.displayMode !== false }
}

export function readState(name) {
  try {
    const text = storage()?.getItem(PREFIX + name)
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

function overlap(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return width > 0 && height > 0 ? width * height : 0
}

/**
 * Saved bounds fitted to `displays`: kept when enough of the window (a
 * quarter, and its top strip) is on a work area; otherwise moved onto the
 * display nearest to it, shrunk to fit.
 */
export function fitBounds(bounds, displays) {
  const areas = displays.map((d) => d.workArea ?? d.bounds).filter(Boolean)
  if (!areas.length || !(bounds.width > 0) || !(bounds.height > 0)) return null
  const titleBar = { x: bounds.x, y: bounds.y, width: bounds.width, height: Math.min(32, bounds.height) }
  const visible = areas.some((area) => overlap(bounds, area) >= (bounds.width * bounds.height) / 4 && overlap(titleBar, area) > 0)
  if (visible) return { ...bounds }
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
  const distance = (area) => {
    const dx = Math.max(area.x - center.x, 0, center.x - (area.x + area.width))
    const dy = Math.max(area.y - center.y, 0, center.y - (area.y + area.height))
    return dx * dx + dy * dy
  }
  const area = [...areas].sort((a, b) => distance(a) - distance(b))[0]
  const width = Math.min(bounds.width, area.width)
  const height = Math.min(bounds.height, area.height)
  return {
    x: Math.round(Math.min(Math.max(bounds.x, area.x), area.x + area.width - width)),
    y: Math.round(Math.min(Math.max(bounds.y, area.y), area.y + area.height - height)),
    width,
    height,
  }
}

/**
 * Called by the BrowserWindow constructor, before the native window exists:
 * applies the saved state to `win._options` / `win._state` and keeps saving it.
 */
export function setUpPersistence(win) {
  const options = win._options
  if (typeof options.name === 'string' && options.name) {
    if (names.has(options.name)) throw new Error(`Window name "${options.name}" is already in use`)
    names.add(options.name)
    win.once('closed', () => names.delete(options.name))
  }
  const persist = persistenceOptions(options)
  if (!persist) return
  const displays = screen.getAllDisplays()
  // Electron: "Automatically disabled when there is no available display."
  if (!displays.length || !storage()) return
  const name = options.name
  const saved = readState(name)
  let restored = false
  if (saved) {
    const bounds = persist.bounds && saved.bounds ? fitBounds(saved.bounds, displays) : null
    if (bounds) {
      Object.assign(options, { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, center: false })
      Object.assign(win._state, bounds, { contentWidth: bounds.width, contentHeight: bounds.height })
      restored = true
    }
    if (persist.displayMode) {
      if (saved.kiosk) win._state.kiosk = true
      if (saved.fullscreen || saved.kiosk) {
        win._state.fullscreen = true
        restored = true
      } else if (saved.maximized) {
        options.tauri = { ...options.tauri, maximized: true }
        win._state.maximized = true
        restored = true
      }
    }
  }
  // The state is in place now (the native window is created with it), so listeners added
  // right after the constructor hear the event, without waiting for the native window,
  // which can take seconds on a loaded machine.
  if (restored) setTimeout(() => win.isDestroyed() || win.emit('persisted-state-restored'), 0)

  let timer = null
  const save = () => {
    clearTimeout(timer)
    timer = null
    if (!persistenceOptions(win._options)) return
    // Sizes as the constructor takes them (width / height become the page's size here): the
    // window's normal bounds without its frame, so a restored window is as large as it was.
    const s = win._state
    const normal = win.getNormalBounds()
    const frameWidth = Math.max(0, s.width - s.contentWidth)
    const frameHeight = Math.max(0, s.height - s.contentHeight)
    const bounds = win.isNormal()
      ? { x: s.x, y: s.y, width: Math.max(1, s.contentWidth), height: Math.max(1, s.contentHeight) }
      : { x: normal.x, y: normal.y, width: Math.max(1, normal.width - frameWidth), height: Math.max(1, normal.height - frameHeight) }
    const state = {
      bounds,
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen() && !win.isKiosk(),
      kiosk: win.isKiosk(),
      workArea: screen.getDisplayMatching?.(win.getBounds())?.workArea ?? null,
    }
    try {
      storage()?.setItem(PREFIX + name, JSON.stringify(state))
    } catch {
      /* storage full or unavailable */
    }
  }
  const later = () => {
    clearTimeout(timer)
    timer = setTimeout(save, 100)
  }
  for (const event of ['resized', 'moved', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(event, later)
  win.on('close', save)
}

/** `BaseWindow.clearPersistedState(name)`. */
export function clearPersistedState(name) {
  const key = PREFIX + String(name ?? '')
  if (!name || storage()?.getItem(key) == null) {
    warnOnce(`clearPersistedState:${name}`, `BaseWindow.clearPersistedState(): no persisted state for "${name ?? ''}".`)
    return
  }
  storage().removeItem(key)
}
