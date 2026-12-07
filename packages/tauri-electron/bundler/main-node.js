// First module of the hidden main-process page under the webpack / rspack
// plugin: the Node built-ins tauri-electron implements (fs, buffer, …) and
// where the app's own files are, like the Vite plugin's main entry.
// __TAURI_ELECTRON_APP__ is defined by the plugin (DefinePlugin).
// --inspect / --inspect-brk: the main process' devtools, before anything else runs.
import '../src/main/inspect.js'
import '../src/node/index.js'
import { installWorkerRegistry } from './worker-registry.js'
import { applyAppVersions } from '../src/process.js'

installWorkerRegistry()

// eslint-disable-next-line no-undef
globalThis.__TAURI_ELECTRON_APP__ = typeof __TAURI_ELECTRON_APP__ === 'undefined' ? null : __TAURI_ELECTRON_APP__
// process.versions.electron before the main script runs.
applyAppVersions(globalThis.__TAURI_ELECTRON_APP__)
