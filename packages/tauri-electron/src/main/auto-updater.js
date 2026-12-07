/**
 * autoUpdater, implemented with @tauri-apps/plugin-updater.
 *
 * Electron's flow (check -> download automatically -> 'update-downloaded'
 * -> quitAndInstall()) maps directly onto Tauri's check() / download() /
 * install(). The update server and signing key come from `plugins.updater`
 * in tauri.conf.json (and the `updater` feature of tauri-plugin-electron must be on).
 * setFeedURL({ url }) checks that URL instead of the configured endpoints
 * (a Tauri update endpoint: a `latest.json`, or a server answering Tauri's
 * format; `{{target}}`, `{{arch}}` and `{{current_version}}` are filled in);
 * the public key still comes from tauri.conf.json.
 */
import { check, Update } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'
import { EventEmitter, createEvent } from '../internal/emitter.js'
import { warnOnce } from '../internal/runtime.js'
import { hasFeature, featureError, hasNativePlugin, native } from '../internal/native.js'

class AutoUpdater extends EventEmitter {
  constructor() {
    super()
    this._feedURL = ''
    this._headers = {}
    this._update = null
    this._checking = false
  }

  setFeedURL(options) {
    const opts = typeof options === 'string' ? { url: options } : options ?? {}
    this._feedURL = String(opts.url ?? '')
    this._headers = { ...(opts.headers ?? {}) }
    if (opts.serverType === 'default' || /update\.electronjs\.org/.test(this._feedURL)) {
      warnOnce('autoUpdater.setFeedURL:squirrel', `autoUpdater.setFeedURL('${this._feedURL}'): Squirrel feeds (update.electronjs.org, RELEASES) are not Tauri update endpoints. Point it at a latest.json (tauri-action publishes one with each GitHub release), see docs/MIGRATING.md.`)
    }
  }

  /** Tauri's check(), against the feed URL when one was set. */
  async _check() {
    if (this._feedURL && hasNativePlugin()) {
      const metadata = await native('check_update_feed', { endpoints: [this._feedURL], headers: Object.entries(this._headers).map(([k, v]) => [k, String(v)]) })
      return metadata ? new Update(metadata) : null
    }
    return check({ headers: this._headers })
  }

  getFeedURL() {
    return this._feedURL
  }

  _error(error) {
    const err = error instanceof Error ? error : new Error(String(error))
    if (this.listenerCount('error') > 0) this.emit('error', err, err.message)
    else console.error('[tauri-electron] autoUpdater:', err)
  }

  async checkForUpdates() {
    if (this._checking) return
    this._checking = true
    this.emit('checking-for-update', createEvent())
    try {
      if (!hasFeature('updater')) throw featureError('autoUpdater', 'updater')
      const update = await this._check()
      if (!update) {
        this.emit('update-not-available', createEvent())
        return
      }
      this.emit('update-available', createEvent())
      await update.download()
      this._update = update
      this.emit(
        'update-downloaded',
        createEvent(),
        update.body ?? '',
        update.version,
        update.date ? new Date(update.date) : new Date(),
        this._feedURL,
      )
    } catch (error) {
      this._error(error)
    } finally {
      this._checking = false
    }
  }

  async quitAndInstall() {
    if (!this._update) {
      this._error(new Error('No update available, can\'t quit and install'))
      return
    }
    this.emit('before-quit-for-update', createEvent())
    try {
      await this._update.install()
      await relaunch()
    } catch (error) {
      this._error(error)
    }
  }
}

export const autoUpdater = new AutoUpdater()
