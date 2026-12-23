/**
 * Electron's `app` module.
 *
 * Electron's `app` getters (getPath, getVersion, getLocale, ...) are
 * synchronous, while Tauri's equivalents are async. tauri-electron resolves
 * all of them *before* emitting `ready`, so they can be read synchronously
 * from the `ready` handler onwards - exactly where Electron code uses them.
 */
import * as tauriApp from '@tauri-apps/api/app'
import * as tauriPath from '@tauri-apps/api/path'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { getCurrentWebviewWindow, getAllWebviewWindows } from '@tauri-apps/api/webviewWindow'
import { locale as osLocale } from '@tauri-apps/plugin-os'
import { exit as processExit, relaunch as processRelaunch } from '@tauri-apps/plugin-process'
import * as deepLink from '@tauri-apps/plugin-deep-link'
import * as autostart from '@tauri-apps/plugin-autostart'
import { EventEmitter, createEvent } from '../internal/emitter.js'
import { bus } from '../internal/bus.js'
import { deferred, inTauri, isMainProcess, isPackagedBuild, report, warnOnce, NotImplementedError, explainError } from '../internal/runtime.js'
import { join as joinPath } from '../path.js'
import processShim, { applyProcessInfo, emitProcessExit, platform } from '../process.js'
import { loadProcessInfo, processInfo, hasFeature, hasNativePlugin, native, syncRequest } from '../internal/native.js'
import { addRealRoots, appRoot } from '../internal/app-files.js'
import { BrowserWindow, onPageLoad, onRenderProcess, onNativeNewWindow } from './browser-window.js'
import { defaultSession } from './session.js'
import { configureDownloads, onDownloadEvent } from './downloads.js'
import { onPermissionRequest } from './permissions.js'
import { listenTlsAuthEvents } from './tls-auth.js'
import { Menu } from './menu.js'
import { nativeImage } from './native-image.js'
import { startMainBridge } from './ipc-main.js'
import { initNativeTheme } from './native-theme.js'
import { initScreen } from './screen.js'

/** Electron path name -> Tauri path resolver. */
const PATH_RESOLVERS = {
  home: tauriPath.homeDir,
  appData: tauriPath.configDir,
  userData: tauriPath.appConfigDir,
  sessionData: tauriPath.appConfigDir,
  temp: tauriPath.tempDir,
  exe: tauriPath.resourceDir,
  module: tauriPath.resourceDir,
  desktop: tauriPath.desktopDir,
  documents: tauriPath.documentDir,
  downloads: tauriPath.downloadDir,
  music: tauriPath.audioDir,
  pictures: tauriPath.pictureDir,
  videos: tauriPath.videoDir,
  logs: tauriPath.appLogDir,
  crashDumps: tauriPath.appLogDir,
  cache: tauriPath.cacheDir,
}

const HOME_FALLBACKS = {
  desktop: 'Desktop',
  documents: 'Documents',
  downloads: 'Downloads',
  music: 'Music',
  pictures: 'Pictures',
  videos: 'Videos',
}

/**
 * When the main page reloads (Vite HMR during development), windows created
 * by the previous run are orphaned and their labels would clash. Electron
 * tooling restarts the whole app in that case; closing them is the analogue.
 */
async function closeStaleWindows() {
  try {
    const stale = (await getAllWebviewWindows()).filter((w) => w.label.startsWith('electron-window-'))
    await Promise.all(stale.map((w) => w.destroy()))
  } catch (error) {
    report('closing stale windows')(error)
  }
}

function base64Bytes(text) {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** `{ name, path, icon }` of the default application for a URL's scheme, or null (synchronous bridge). */
function protocolApplication(url) {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(String(url))?.[1]
  if (!scheme || !inTauri || !hasNativePlugin()) return null
  try {
    const response = syncRequest(`protocol-application/${scheme.toLowerCase()}`)
    return response.status === 200 ? JSON.parse(response.text) : null
  } catch {
    return null
  }
}

/** `ProcessMetric.memory` (kilobytes) of the app's own process. */
function metricsMemory() {
  const resident = Math.round(processShim.memoryUsage().rss / 1024)
  const peak = typeof processShim.resourceUsage === 'function' ? processShim.resourceUsage().maxRSS : 0
  return { workingSetSize: resident, peakWorkingSetSize: Math.max(peak, resident) }
}

class App extends EventEmitter {
  constructor() {
    super()
    this._ready = false
    this._readyDeferred = deferred()
    this._quitting = false
    this._relaunchOnExit = false
    this._name = ''
    this._version = ''
    this._locale = 'en-US'
    this._paths = {}
    this._appPath = ''
    this._badgeCount = 0
    this._aboutPanelOptions = {}
    this._loginItem = { openAtLogin: false }
    this._protocolClients = new Set()
    this._accessibility = false
    this.userAgentFallback = typeof navigator !== 'undefined' ? navigator.userAgent : ''
    this.runningUnderARM64Translation = false
    this.runningUnderRosettaTranslation = false
    this.commandLine = createCommandLine()
    this.dock = {
      bounce: () => 0,
      cancelBounce() {},
      downloadFinished() {},
      // Any text, as in Electron ('' clears it); a number is also the badge count.
      setBadge: (text) => {
        this._dockBadge = String(text ?? '')
        this._badgeCount = Number(text) || 0
        getCurrentWindow().setBadgeLabel(this._dockBadge || undefined).catch(report('app.dock.setBadge'))
      },
      getBadge: () => this._dockBadge ?? (this._badgeCount ? String(this._badgeCount) : ''),
      hide: () => tauriApp.setDockVisibility(false).catch(report('app.dock.hide')),
      show: () => tauriApp.setDockVisibility(true).catch(report('app.dock.show')),
      isVisible: () => true,
      setMenu() {},
      getMenu: () => null,
      setIcon() {},
    }
  }

  // --- lifecycle -----------------------------------------------------------------

  async _boot() {
    await closeStaleWindows()
    const settle = (promise) => promise.then((value) => ({ ok: true, value }), () => ({ ok: false }))
    const webview = getCurrentWebviewWindow()
    const [info, loginItem, name, version, locale, appPath, ...paths] = await Promise.all([
      loadProcessInfo(),
      settle(autostart.isEnabled()),
      settle(tauriApp.getName()),
      settle(tauriApp.getVersion()),
      settle(osLocale()),
      settle(tauriPath.resourceDir()),
      ...Object.values(PATH_RESOLVERS).map((resolve) => settle(resolve())),
      startMainBridge(),
      // Native events forwarded by tauri-plugin-electron.
      webview.listen('tauri-electron:activate', ({ payload }) => this.emit('activate', createEvent(), Boolean(payload))),
      webview.listen('tauri-electron:page-load', ({ payload }) => onPageLoad(payload)),
      webview.listen('tauri-electron:render-process', ({ payload }) => onRenderProcess(payload)),
      webview.listen('tauri-electron:new-window', ({ payload }) => onNativeNewWindow(payload)),
      webview.listen('tauri-electron:second-instance', ({ payload }) =>
        this.emit('second-instance', createEvent(), payload.argv ?? [], payload.cwd ?? '', {}),
      ),
      webview.listen('tauri-electron:opened', ({ payload }) => this._onOpened(payload)),
      webview.listen('tauri-electron:download', ({ payload }) => onDownloadEvent(payload)),
      webview.listen('tauri-electron:permission-request', ({ payload }) => onPermissionRequest(payload)),
      listenTlsAuthEvents(webview, this),
      initNativeTheme(),
      initScreen(),
    ])
    applyProcessInfo(info, { type: 'browser' })
    if (info?.execPath) Object.assign(this._paths, { exe: info.execPath })
    if (loginItem.ok) this._loginItem.openAtLogin = loginItem.value
    if (name.ok && !this._name) this._name = name.value
    if (version.ok) this._version = version.value
    if (locale.ok && locale.value) this._locale = locale.value
    if (appPath.ok) this._appPath = appPath.value
    Object.keys(PATH_RESOLVERS).forEach((key, index) => {
      if (paths[index]?.ok && !(key in this._paths)) this._paths[key] = paths[index].value
    })
    // Like Electron on Linux, fall back to ~/<Name> when XDG user dirs are unset.
    const home = this._paths.home
    for (const [key, folder] of Object.entries(HOME_FALLBACKS)) {
      if (home && !(key in this._paths)) this._paths[key] = joinPath(home, folder)
    }
    // Paths under these are real ones, never app-relative (see fs).
    addRealRoots([...Object.values(this._paths), info?.resourcesPath, info?.cwd])

    this.emit('will-finish-launching')
    // Electron's default menu (reload, devtools, zoom shortcuts) unless the main script chose one.
    Menu._installDefault({ isPackaged: this.isPackaged, openExternal: (url) => import('./shell.js').then(({ shell }) => shell.openExternal(url)) })
    // macOS delivers the URL that launched the app before 'ready', as open-url.
    if (platform === 'darwin') {
      deepLink.getCurrent().then((urls) => urls && this._onOpened(urls), () => {})
    }
    this._ready = true
    this._readyDeferred.resolve()
    this.emit('ready', createEvent(), {})
  }

  /** macOS open-file / open-url (tauri::RunEvent::Opened). */
  _onOpened(urls) {
    for (const url of urls ?? []) {
      if (url.startsWith('file://')) this.emit('open-file', createEvent(), decodeURIComponent(new URL(url).pathname))
      else this.emit('open-url', createEvent(), url)
    }
  }

  /** True in a build, and with `tauri-electron --packaged` (config of the bundler plugin). */
  get isPackaged() {
    return isPackagedBuild() || Boolean(globalThis.__TAURI_ELECTRON_APP__?.packaged)
  }

  isReady() {
    return this._ready
  }

  whenReady() {
    return this._readyDeferred.promise
  }

  _allWindowsClosed() {
    if (this._quitting) return
    if (this.listenerCount('window-all-closed') > 0) this.emit('window-all-closed')
    else this.quit()
  }

  /** Close every window (honouring `close` preventDefault), then exit. */
  async quit() {
    if (this._quitting) return
    const beforeQuit = createEvent()
    this.emit('before-quit', beforeQuit)
    if (beforeQuit.defaultPrevented) return
    this._quitting = true

    const open = BrowserWindow.getAllWindows()
    const closed = open.map((win) => new Promise((resolve) => {
      if (win.isDestroyed()) return resolve(true)
      const onClosed = () => resolve(true)
      win.once('closed', onClosed)
      const onPrevented = (prevented) => {
        if (prevented !== win) return
        bus.off('window-close-prevented', onPrevented)
        win.off('closed', onClosed)
        resolve(false)
      }
      bus.on('window-close-prevented', onPrevented)
      win.close()
    }))
    const results = await Promise.all(closed)
    if (results.includes(false)) {
      this._quitting = false
      return
    }

    const willQuit = createEvent()
    this.emit('will-quit', willQuit)
    if (willQuit.defaultPrevented) {
      this._quitting = false
      return
    }
    this.emit('quit', createEvent(), 0)
    this.exit(0)
  }

  exit(code = 0) {
    this._quitting = true
    // Node's process 'exit' event; a listener may change process.exitCode.
    code = emitProcessExit(code)
    const run = this._relaunchOnExit ? processRelaunch() : processExit(code)
    run.catch(report('app.exit'))
  }

  relaunch() {
    this._relaunchOnExit = true
  }

  focus() {
    const windows = BrowserWindow.getAllWindows()
    ;(BrowserWindow.getFocusedWindow() ?? windows.find((win) => win.isVisible()) ?? windows[0])?.focus()
  }

  /** Whether one of the app's windows has the focus. */
  isActive() {
    return BrowserWindow.getFocusedWindow() !== null
  }

  hide() {
    tauriApp.hide().catch(report('app.hide'))
  }

  show() {
    tauriApp.show().catch(report('app.show'))
  }

  isHidden() {
    return false
  }

  // --- info --------------------------------------------------------------------------

  getName() {
    return this._name
  }

  setName(name) {
    this._name = String(name)
  }

  get name() {
    return this._name
  }

  set name(value) {
    this.setName(value)
  }

  getVersion() {
    return this._version
  }

  getLocale() {
    return this._locale
  }

  getSystemLocale() {
    return this._locale
  }

  getPreferredSystemLanguages() {
    return [this._locale]
  }

  getLocaleCountryCode() {
    return this._locale.split(/[-_]/)[1] ?? ''
  }

  /**
   * The app's own files, as `fs` sees them: the project folder in
   * development, `<resources>/app` in a build (Electron: the project folder,
   * or `resources/app.asar`). Paths built from it work with `fs` and
   * BrowserWindow#loadFile alike.
   */
  getAppPath() {
    return appRoot() ?? this._appPath
  }

  getPath(name) {
    // Before start-up has fetched the paths (code at the top of the main script, as
    // electron-store's constructor): ask tauri-plugin-electron synchronously.
    if (!(name in this._paths) && !this._ready) this._loadPathsSync()
    if (!(name in this._paths)) {
      if (!this._ready) throw new Error(`app.getPath('${name}') called before the app was ready`)
      throw new Error(`Failed to get '${name}' path`)
    }
    return this._paths[name]
  }

  _loadPathsSync() {
    if (this._pathsSyncTried || !inTauri) return
    this._pathsSyncTried = true
    try {
      const { status, text } = syncRequest('paths')
      if (status !== 200) return
      for (const [key, value] of Object.entries(JSON.parse(text))) if (value && !(key in this._paths)) this._paths[key] = value
      const home = this._paths.home
      for (const [key, folder] of Object.entries(HOME_FALLBACKS)) if (home && !(key in this._paths)) this._paths[key] = joinPath(home, folder)
      addRealRoots(Object.values(this._paths))
    } catch {
      // No bridge (an older tauri-plugin-electron): getPath() throws as before.
    }
  }

  setPath(name, value) {
    this._paths[name] = value
    addRealRoots([value])
  }

  getGPUFeatureStatus() {
    return {}
  }

  getGPUInfo() {
    return Promise.resolve({ auxAttributes: {}, gpuDevice: [] })
  }

  /** One native process hosts every webview. */
  getAppMetrics() {
    return [{
      pid: processInfo()?.pid ?? 0,
      type: 'Browser',
      creationTime: typeof performance !== 'undefined' ? performance.timeOrigin : Date.now(),
      // Of the app's own process, when the Node layer can ask (process.getCPUUsage,
      // process.resourceUsage); the webview's processes are not listed.
      cpu: processShim.getCPUUsage(),
      memory: metricsMemory(),
      sandboxed: false,
    }]
  }

  setAppLogsPath(path) {
    if (path) this._paths.logs = path
  }

  /** The default session's proxy (Electron's app.setProxy also covers utility processes). */
  resolveProxy(url) {
    return defaultSession.resolveProxy(url)
  }

  setProxy(config) {
    return defaultSession.setProxy(config)
  }

  isAccessibilitySupportEnabled() {
    return this._accessibility
  }

  setAccessibilitySupportEnabled(enabled) {
    this._accessibility = Boolean(enabled)
  }

  get accessibilitySupportEnabled() { return this._accessibility }
  set accessibilitySupportEnabled(value) { this.setAccessibilitySupportEnabled(value) }

  get applicationMenu() { return Menu.getApplicationMenu() }
  set applicationMenu(menu) { Menu.setApplicationMenu(menu) }

  get badgeCount() { return this._badgeCount }
  set badgeCount(count) { this.setBadgeCount(count) }

  isInApplicationsFolder() {
    return false
  }

  moveToApplicationsFolder() {
    return false
  }

  isEmojiPanelSupported() {
    return false
  }

  showEmojiPanel() {}

  setActivationPolicy() {}

  isSecureKeyboardEntryEnabled() {
    return false
  }

  setSecureKeyboardEntryEnabled() {}

  startAccessingSecurityScopedResource() {
    return () => {}
  }

  setUserActivity() {}
  getCurrentActivityType() { return '' }
  invalidateCurrentActivity() {}
  resignCurrentActivity() {}
  updateCurrentActivity() {}
  configureHostResolver() {}
  isUnityRunning() { return false }

  /**
   * The application that opens `url`'s scheme (`'https://'`, `'mailto:'`):
   * its name, or '' when there is none. Asked over the synchronous bridge
   * [native: gio on Linux, the shell's associations on Windows].
   */
  getApplicationNameForProtocol(url) {
    return protocolApplication(url)?.name ?? ''
  }

  /** `{ name, path, icon }` of the application that opens `url`'s scheme; rejects when there is none. */
  async getApplicationInfoForProtocol(url) {
    if (platform === 'darwin') throw new NotImplementedError('app.getApplicationInfoForProtocol', { reason: 'unimplemented', hint: 'Not implemented on macOS yet (NSWorkspace).' })
    const found = protocolApplication(url)
    if (!found?.name) throw new Error(`No application is registered for ${url}`)
    let icon = nativeImage.createEmpty()
    if (found.icon) icon = nativeImage.createFromBuffer(base64Bytes(found.icon))
    return { name: found.name, path: found.path ?? '', icon }
  }

  getJumpListSettings() {
    return { minItems: 0, removedItems: [] }
  }

  // --- misc --------------------------------------------------------------------------

  setBadgeCount(count = 0) {
    this._badgeCount = count
    getCurrentWindow().setBadgeCount(count > 0 ? count : undefined).catch(report('app.setBadgeCount'))
    return true
  }

  getBadgeCount() {
    return this._badgeCount
  }

  setAboutPanelOptions(options) {
    this._aboutPanelOptions = { ...options }
  }

  showAboutPanel() {
    warnOnce('showAboutPanel', 'app.showAboutPanel(): use a Menu item with role "about" instead.')
  }

  /**
   * Opt-in, like in Electron: enable the `single-instance` feature of
   * tauri-plugin-electron in src-tauri/Cargo.toml. The lock is then taken at startup - a second launch exits
   * before its main process runs - so the instance that gets here holds it.
   * Without that, there is no lock: this warns and returns true so the usual
   * `if (!app.requestSingleInstanceLock()) app.quit()` keeps working.
   */
  requestSingleInstanceLock() {
    // Usually called at the top of the main script, before the plugin's features are known.
    loadProcessInfo().then(() => {
      if (!hasNativePlugin() || !hasFeature('single-instance')) {
        warnOnce('single-instance', "app.requestSingleInstanceLock(): no lock is taken. Enable the `single-instance` feature of tauri-plugin-electron in src-tauri/Cargo.toml.")
      }
    })
    this._singleInstanceLock = true
    return true
  }

  hasSingleInstanceLock() {
    return Boolean(this._singleInstanceLock)
  }

  releaseSingleInstanceLock() {
    this._singleInstanceLock = false
  }

  setAppUserModelId() {}

  disableHardwareAcceleration() {
    this._hardwareAcceleration = false
  }

  /** What the app asked for: the webview engine decides on its own. */
  isHardwareAccelerationEnabled() {
    return this._hardwareAcceleration !== false
  }

  setDesktopName(name) {
    this._desktopName = String(name)
  }

  setClientCertRequestPasswordHandler() {}
  configureWebAuthn() {}
  getAccessibilitySupportFeatures() { return [] }
  setAccessibilitySupportFeatures() {}
  startAppShimServer() {}
  stopAppShimServer() {}
  setToastActivatorCLSID(id) { this._toastActivatorCLSID = String(id) }
  get toastActivatorCLSID() { return this._toastActivatorCLSID ?? '' }

  disableDomainBlockingFor3DAPIs() {}

  enableSandbox() {}

  /**
   * tauri-plugin-deep-link. Registration happens asynchronously; macOS needs
   * the scheme in tauri.conf.json (plugins.deep-link.desktop.schemes).
   */
  setAsDefaultProtocolClient(protocol) {
    if (platform === 'darwin') {
      warnOnce('protocol-client', 'app.setAsDefaultProtocolClient(): on macOS declare the scheme in tauri.conf.json (plugins.deep-link.desktop.schemes).')
      return this._protocolClients.has(protocol)
    }
    this._protocolClients.add(protocol)
    deepLink.register(protocol).catch((error) => {
      this._protocolClients.delete(protocol)
      report(`app.setAsDefaultProtocolClient(${protocol})`)(error)
    })
    return true
  }

  isDefaultProtocolClient(protocol) {
    deepLink.isRegistered(protocol).then((yes) => (yes ? this._protocolClients.add(protocol) : this._protocolClients.delete(protocol)), () => {})
    return this._protocolClients.has(protocol)
  }

  removeAsDefaultProtocolClient(protocol) {
    const had = this._protocolClients.delete(protocol)
    deepLink.unregister(protocol).catch(report(`app.removeAsDefaultProtocolClient(${protocol})`))
    return had
  }

  // Kept by the app only: the system's recent documents (dock menu, jump
  // list) are not written.
  addRecentDocument(path) {
    const list = (this._recentDocuments ??= [])
    const at = list.indexOf(path)
    if (at !== -1) list.splice(at, 1)
    list.unshift(String(path))
  }

  getRecentDocuments() {
    return [...(this._recentDocuments ?? [])]
  }

  clearRecentDocuments() {
    this._recentDocuments = []
  }

  /** tauri-plugin-autostart. Only `openAtLogin` has an effect. */
  setLoginItemSettings(settings = {}) {
    if (settings.openAtLogin === undefined) return
    const enable = Boolean(settings.openAtLogin)
    this._loginItem.openAtLogin = enable
    ;(enable ? autostart.enable() : autostart.disable()).catch(report('app.setLoginItemSettings'))
  }

  getLoginItemSettings() {
    return {
      openAtLogin: this._loginItem.openAtLogin,
      openAsHidden: false,
      wasOpenedAtLogin: false,
      wasOpenedAsHidden: false,
      restoreState: false,
      executableWillLaunchAtLogin: this._loginItem.openAtLogin,
      launchItems: [],
      status: this._loginItem.openAtLogin ? 'enabled' : 'not-registered',
    }
  }

  setUserTasks() {
    return false
  }

  setJumpList() {}

  /**
   * The icon the system shows for a file, as a NativeImage [native]: the icon
   * theme's icon for the file's type on Linux (as in Electron: per MIME type,
   * not per file), the shell's icon on Windows. `size`: 'small' (16),
   * 'normal' (32, the default) or 'large' (48, Electron's 32 on macOS).
   */
  async getFileIcon(path, options = {}) {
    const api = 'app.getFileIcon'
    if (platform === 'darwin') throw new NotImplementedError(api, { reason: 'unimplemented', hint: 'Not implemented on macOS yet (NSWorkspace iconForFile).' })
    if (!hasNativePlugin()) throw new NotImplementedError(api, { reason: 'plugin', hint: 'File icons need tauri-plugin-electron.' })
    const size = { small: 16, normal: 32, large: 48 }[options.size ?? 'normal'] ?? 32
    let png
    try {
      png = await native('file_icon', { path: String(path), size })
    } catch (error) {
      throw explainError(api, error)
    }
    return png ? nativeImage.createFromBuffer(base64Bytes(png)) : nativeImage.createEmpty()
  }

  importCertificate() {
    throw new NotImplementedError('app.importCertificate', { reason: 'unsupported', hint: 'The webview uses the OS certificate store.' })
  }
}

export const app = new App()

configureDownloads({
  getDownloadsPath: () => {
    try {
      return app.getPath('downloads')
    } catch {
      return ''
    }
  },
})

// Re-emit window lifecycle events on `app`, like Electron does.
bus.on('browser-window-created', (win) => app.emit('browser-window-created', createEvent(), win))
bus.on('web-contents-created', (contents) => app.emit('web-contents-created', createEvent(), contents))
bus.on('render-process-gone', (contents, details) => app.emit('render-process-gone', createEvent(), contents, details))
bus.on('browser-window-focus', (win) => app.emit('browser-window-focus', createEvent(), win))
bus.on('browser-window-blur', (win) => app.emit('browser-window-blur', createEvent(), win))
bus.on('quit-requested', () => app.quit())
bus.on('browser-window-closed', () => {
  if (BrowserWindow.getAllWindows().length === 0) app._allWindowsClosed()
})

if (isMainProcess) {
  // Let the user's main script register its listeners first (it runs
  // synchronously after this module is evaluated), then boot.
  queueMicrotask(() => app._boot().catch(report('app startup')))
}

/** app.commandLine over the real process arguments (tauri-plugin-electron). */
function createCommandLine() {
  const appended = new Map()
  const fromArgv = (name) => {
    const argv = globalThis.process?.argv ?? []
    for (const arg of argv) {
      if (arg === `--${name}`) return ''
      if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3)
    }
    return undefined
  }
  return {
    appendSwitch(name, value = '') {
      appended.set(String(name), String(value))
    },
    appendArgument(arg) {
      appended.set(String(arg), '')
    },
    hasSwitch(name) {
      return appended.has(name) || fromArgv(name) !== undefined
    },
    getSwitchValue(name) {
      return appended.get(name) ?? fromArgv(name) ?? ''
    },
    removeSwitch(name) {
      appended.delete(name)
    },
  }
}
