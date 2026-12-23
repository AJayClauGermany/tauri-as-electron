/**
 * `update-electron-app` (tutorial part 6), aliased by the bundler plugins:
 * `updateElectronApp()` checks for updates at start and then every
 * `updateInterval`, downloads them with `autoUpdater` and asks the user to
 * restart (`notifyUser`), as the package does.
 *
 * Where it looks (docs/ROADMAP.md E14): update.electronjs.org serves Squirrel
 * feeds, which Tauri's updater does not read. Instead:
 *  - `ElectronPublicUpdateService` (the default): the `latest.json` of the
 *    repository's latest GitHub release (`repo`, else package.json's
 *    `repository`), which tauri-action uploads;
 *  - `StaticStorage`: `<baseUrl>/latest.json`.
 * The release must be signed with the key whose public half is in
 * `plugins.updater.pubkey` (tauri.conf.json), and tauri-plugin-electron needs
 * its `updater` feature.
 */
import { app } from './app.js'
import { autoUpdater } from './auto-updater.js'
import { dialog } from './dialog.js'

export const UpdateSourceType = Object.freeze({ ElectronPublicUpdateService: 0, StaticStorage: 1 })

const MINUTE = 60 * 1000
const UNITS = { s: 1000, sec: 1000, second: 1000, seconds: 1000, m: MINUTE, min: MINUTE, minute: MINUTE, minutes: MINUTE, h: 60 * MINUTE, hour: 60 * MINUTE, hours: 60 * MINUTE, d: 24 * 60 * MINUTE, day: 24 * 60 * MINUTE, days: 24 * 60 * MINUTE }

/** '10 minutes', '1 hour', '5m' → milliseconds (the `ms` package's formats update-electron-app takes). */
export function parseInterval(value) {
  if (typeof value === 'number') return value
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)?\s*$/i.exec(String(value ?? ''))
  if (!match) return NaN
  const unit = match[2] ? UNITS[match[2].toLowerCase()] : 1
  return unit ? Number(match[1]) * unit : NaN
}

/** The feed URL for update-electron-app's options. */
export function feedURL(options = {}, repository = globalThis.__TAURI_ELECTRON_APP__?.repository) {
  const source = options.updateSource ?? { type: UpdateSourceType.ElectronPublicUpdateService, repo: options.repo }
  if (source.type === UpdateSourceType.StaticStorage) {
    if (!source.baseUrl) throw new Error('updateElectronApp: updateSource.baseUrl is required for StaticStorage')
    return `${String(source.baseUrl).replace(/\/+$/, '')}/latest.json`
  }
  const repo = source.repo ?? options.repo ?? repository
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error("updateElectronApp: no GitHub repository. Pass { repo: 'owner/name' } or set `repository` in package.json.")
  }
  return `https://github.com/${repo}/releases/latest/download/latest.json`
}

/** update-electron-app's default prompt, or one with other texts. */
export function makeUserNotifier(dialogProps = {}) {
  const { title = 'Application Update', detail = 'A new version has been downloaded. Restart the application to apply the updates.', restartButtonText = 'Restart', laterButtonText = 'Later' } = dialogProps
  return (info) => {
    const { releaseName, releaseNotes } = info
    dialog
      .showMessageBox({ type: 'info', buttons: [restartButtonText, laterButtonText], title, message: process.platform === 'win32' ? releaseNotes || releaseName : releaseName, detail })
      .then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall()
      })
  }
}

export function updateElectronApp(options = {}) {
  const logger = options.logger ?? console
  const interval = parseInterval(options.updateInterval ?? '10 minutes')
  if (!(interval >= 5 * MINUTE)) throw new Error('updateElectronApp: updateInterval must be 5 minutes or more')
  const url = feedURL(options)
  const start = () => {
    if (!app.isPackaged || globalThis.__TAURI_ELECTRON_APP__?.packaged) {
      logger.log?.('update-electron-app: the app is not packaged; not checking for updates.')
      return
    }
    autoUpdater.setFeedURL({ url, headers: { 'User-Agent': `update-electron-app (${app.getName()} ${app.getVersion()})` } })
    autoUpdater.on('error', (error) => logger.error?.('updater error', error))
    autoUpdater.on('checking-for-update', () => logger.log?.('checking-for-update'))
    autoUpdater.on('update-available', () => logger.log?.('update-available; downloading...'))
    autoUpdater.on('update-not-available', () => logger.log?.('update-not-available'))
    if (options.notifyUser !== false) {
      const notify = options.onNotifyUser ?? makeUserNotifier()
      autoUpdater.on('update-downloaded', (event, releaseNotes, releaseName, releaseDate, updateURL) => {
        logger.log?.('update-downloaded', [event, releaseNotes, releaseName, releaseDate, updateURL])
        notify({ event, releaseNotes, releaseName, releaseDate, updateURL })
      })
    }
    autoUpdater.checkForUpdates()
    setInterval(() => autoUpdater.checkForUpdates(), interval)
  }
  app.isReady() ? start() : app.whenReady().then(start)
}

export default updateElectronApp
