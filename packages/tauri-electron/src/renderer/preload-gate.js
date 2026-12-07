/**
 * Per-window preloads (docs/ROADMAP.md E19). The bundler plugin puts every
 * preload of its `preload` option in every renderer page, and wraps each one
 * so that its code runs only when this page's window asked for it: its
 * `webPreferences.preload`, or a preload of its session
 * (`session.setPreloads` / `registerPreloadScript`), as in Electron.
 *
 * Paths are matched loosely, as the main process names the built file
 * (`path.join(__dirname, 'preload.js')`) and the plugin the source
 * (`src/preload.ts`): by path without the extension, else by file name.
 */
const strip = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^file:\/\//, '').replace(/[?#].*$/, '').replace(/\.(m?[jt]sx?|c[jt]s)$/, '').replace(/\/(index)$/, '')
const base = (file) => file.slice(file.lastIndexOf('/') + 1)

/** Whether `wanted` (a path the main process gave) names `file` (a preload path the plugin has). */
function names(wanted, file, all) {
  const w = strip(wanted)
  const f = strip(file).replace(/^\/+/, '')
  if (w === f || w.endsWith('/' + f)) return true
  // By file name only when no preload of the plugin's matches the path itself.
  if (all.some((other) => { const o = strip(other).replace(/^\/+/, ''); return w === o || w.endsWith('/' + o) })) return false
  return base(w) === base(f)
}

const warned = new Set()

/**
 * Whether the preload `file` (one of `all`, the plugin's preloads) runs in
 * this page. `config` is the window's (./window-config.js): without one (a
 * page tauri-electron did not open as a window) every preload runs, as before.
 */
export function preloadRuns(file, all, config) {
  const wanted = config?.preloads
  if (!Array.isArray(wanted)) return true
  if (!wanted.length) return false
  if (wanted.some((w) => names(w, file, all))) return true
  // A preload the plugin does not have: say so once, and run them all rather than none.
  const unknown = wanted.filter((w) => !all.some((f) => names(w, f, all)))
  if (unknown.length === wanted.length) {
    const key = unknown.join('|')
    if (!warned.has(key)) {
      warned.add(key)
      console.warn(`[tauri-electron] The preload ${unknown.map((u) => `"${u}"`).join(', ')} is not one of the bundler plugin's \`preload\` scripts (${all.join(', ')}); running those instead.`)
    }
    return true
  }
  return false
}
