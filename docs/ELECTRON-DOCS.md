# Electron's own docs on tauri-electron

Most Electron apps start from Electron's tutorial, one of its official
examples (the "fiddles"), or a starter template the docs point to. If those
run unchanged, a developer who learned Electron from its docs has nothing new
to learn. This page records how far that holds. It is the basis for
[wave E of the roadmap](ROADMAP.md#wave-e-electrons-own-docs).

It was built in December 2026 from Electron's `docs/` folder at `main`
(Electron 45) in three steps:

1. All 78 tutorial pages were read, and every API, option, helper package and
   workflow they teach was checked against this repository.
2. All 34 official fiddles (`docs/fiddles`) were scaffolded with
   `npx github:AJayClauGermany/tauri-as-electron --into .`, without changing
   their code, and run on Linux (WebKitGTK) in `tauri dev`.
3. The starter templates the docs recommend were generated the same way and
   run: Electron Forge's `base`, `vite` and `vite-typescript`, and electron-vite's
   `vanilla`.

Windows and macOS were not run (see [verification](ROADMAP.md#what-is-left)).

## Starter templates

| Starter | Where people get it | Status |
| --- | --- | --- |
| The tutorial's app: `main.js`, `preload.js`, `index.html`, `renderer.js`, CommonJS, `"main": "main.js"` | [Tutorial](https://www.electronjs.org/docs/latest/tutorial/tutorial-prerequisites) parts 1 to 4 | ✅ `--into` detects it (Vite) |
| Electron Forge `base` (`npm init electron-app@latest`) | Tutorial part 5, Forge docs | ✅ Includes `require('electron-squirrel-startup')` and `openDevTools()` |
| Electron Forge `vite`, `vite-typescript` | `npm init electron-app@latest -- --template=vite` | ✅ `--into` reads `forge.config.*`: the main and preload entries, the renderer names and their `MAIN_WINDOW_VITE_*` globals |
| Electron Forge `webpack`, `webpack-typescript` | `--template=webpack` | ✅ webpack / rspack ([MIGRATING](MIGRATING.md#webpack-and-rspack)); not re-run this time |
| electron-vite (`npm create @quick-start/electron`) | electron-vite.org | ✅ `vanilla` run. `--into` uses its `src/main`, `src/preload` and `src/renderer` layout and the `renderer` section of `electron.vite.config.*` (framework plugins, aliases). The React, Vue, Svelte and Solid variants use the same mechanism but were not run. |

## The official fiddles

✅ runs as on Electron · 🟡 runs, with a difference listed · 🚫 cannot work in
a system webview.

| Fiddle | | Notes |
| --- | --- | --- |
| `quick-start`, `tutorial-preload` | 🟡 | The Electron and Chrome versions show: Electron's from `package.json`, the system webview's as Chrome's. Node's shows "undefined" in a sandboxed preload ([E11](ROADMAP.md#wave-e-electrons-own-docs)). |
| `tutorial-first-app` | ✅ | Links a `renderer.js` that does not exist. Electron logs a 404; the bundler plugin now leaves such tags alone instead of failing the build. |
| `ipc/pattern-1`, `pattern-2`, `pattern-3` | ✅ | |
| `features/dark-mode` | ✅ | `nativeTheme.themeSource` changes the page's `prefers-color-scheme`. |
| `features/notifications/main` | ✅ | |
| `features/notifications/renderer` | ✅ | The web `Notification` used to fail in renderer windows; it is now shown by the main process. |
| `features/keyboard-shortcuts/web-apis` | ✅ | |
| `features/progress-bar` | ✅ | Windows taskbar; on Linux, the launcher's progress when the desktop shows one. |
| `features/navigation-history` | ✅ | Needs the `child-webviews` feature (it uses `BrowserView`). |
| `features/recent-documents` | 🟡 | The list is kept by the app, not the system's. |
| `features/represented-file` | 🟡 | macOS only, and not applied there yet. |
| `features/drag-and-drop` | ✅ | `webContents.startDrag` with the default `start-drag` feature ([E12](ROADMAP.md#wave-e-electrons-own-docs)); not re-run after the change. |
| `features/offscreen-rendering` | 🚫 | No `paint` events. |
| `features/web-bluetooth`, `web-hid`, `web-serial`, `web-usb` | 🚫 | WebKit has none of these APIs. |
| `features/window-customization/custom-title-bar/*` (local pages) | ✅ | Window controls drawn for `titleBarOverlay`. Before this pass they were missing because of the CSP (see below). |
| `…/safe-area` | ✅ | `env(titlebar-area-*)` is rewritten to the `--titlebar-area-*` variables ([E7](ROADMAP.md#wave-e-electrons-own-docs)). |
| `…/native-window-controls`, `remove-title-bar`, `starter-code`, `custom-window-styles/frameless-windows` | ✅ | They load `https://example.com`: remote pages get the drawn window controls and drag regions too ([E6](ROADMAP.md#wave-e-electrons-own-docs)); checked in the kitchen sink, the fiddles not re-run. |
| `features/window-customization/custom-window-styles/transparent-windows` | ✅ | Linux. macOS needs Tauri's `macOSPrivateApi` ([E17](ROADMAP.md#wave-e-electrons-own-docs)). |
| `menus/context-menu/dom`, `web-contents` | ✅ | |
| `menus/tray-menu` | ✅ | |
| `menus/dock-menu` | 🟡 | `app.dock.setMenu` does nothing on macOS yet. |
| `screen/fit-screen` | ✅ | |
| `system/protocol-handler/launch-app-from-URL-in-another-app` | 🟡 | Needs the `single-instance` feature. On macOS the scheme is also declared in `tauri.conf.json`. |

## What running them changed

The bugs below were found by running the fiddles and templates and are fixed
in wave E. Most of them affected every app that follows the tutorial.

- **Electron's recommended Content-Security-Policy.** The tutorial puts
  `<meta http-equiv="Content-Security-Policy" content="default-src 'self';
  script-src 'self'">` in every page, and so do all the fiddles. That policy
  blocked tauri-plugin-electron's synchronous bridge and Tauri's IPC scheme.
  Pages lost their window settings (overlay controls, `sendSync`, the sandbox
  flags), and IPC fell back to `postMessage`. The bundler plugins now add those
  two schemes to `connect-src`, as Tauri does for the CSP it manages. The same
  policy (no `'unsafe-eval'`) made `webContents.executeJavaScript()` fail. It
  now falls back to native evaluation, which page CSP does not apply to, as in
  Electron.
- **`require()` in `tauri dev`.** In development, `require('./menu')`,
  `require('./config.json')` and `require('electron-squirrel-startup')`
  threw, while builds worked. Static requires now become imports in dev, and
  files that assign `module.exports` become ES modules.
- **Packages that `require('electron')`**, such as electron-store,
  electron-log and electron-squirrel-startup. In dev, Vite's dependency
  pre-bundling gave each of them a second copy of tauri-electron, with its own
  `app`. They now share the app's copy.
- **The first `tauri dev`** showed `require is not defined` while Vite
  re-optimized dependencies and reloaded. tauri-electron's own dependencies are
  now declared up front.
- **Electron's default menu.** Without `Menu.setApplicationMenu`, Electron
  shows File, Edit, View, Window and Help, with reload, devtools and zoom
  shortcuts. tauri-electron now installs the same menu. Frameless windows show
  no menu bar, as in Electron, and a window with `autoHideMenuBar` keeps its
  bar hidden after `show()` (GTK showed it again).
- **`webContents.openDevTools()` called right after `new BrowserWindow()`**,
  as Forge's templates do, now opens devtools. Before, it warned that a debug
  build was needed.
- **`app.getPath()` before `ready`.** It threw. electron-store calls it in its
  constructor, which usually runs at the top of the main script.
- **`process.versions.electron` and `chrome`** are there (they were left out
  so apps could detect the runtime; `process.versions['tauri-electron']` does
  that now). The tutorial, Forge's and electron-vite's starter pages printed
  "undefined".
- **`app.requestSingleInstanceLock()` at the top of the main script** warned
  that the `single-instance` feature was off even when it was on.
- **`setProgressBar(value, { mode })`**: `error` and `paused` are now applied
  (Windows).
- **`global`** is now defined in preloads. Electron gives sandboxed preloads
  `require`, `process` and `global`.
- **`--into` and `--local` setups**, where tauri-electron sits outside the
  project: the dev server refused to serve its files.

## Differences a tutorial reader will notice

These are by design, or need more than a quick fix. Each one is tracked in
the roadmap.

- **`process.versions`.** `electron` is the version the app's
  `package.json` names, and `chrome` is the system webview's version
  (Chromium's on Windows, WebKit's on Linux and macOS). Tell the runtimes
  apart with `process.versions['tauri-electron']` (or `.tauri`). `node` stays
  out of sandboxed preloads, so tutorial part 3 still prints "undefined" for
  Node ([E11](ROADMAP.md#wave-e-electrons-own-docs)). The bundler plugins'
  `electronVersions: false` leaves `electron` and `chrome` out.
- **One world per page.** `contextIsolation` is not a separate JavaScript
  world, so the page can reach what the preload can. List every preload in
  the bundler plugin's `preload` option; `webPreferences.preload` then picks
  which run in each window ([E19](ROADMAP.md#wave-e-electrons-own-docs)). See
  the security notes in [API-COVERAGE](API-COVERAGE.md).
- **Commands.** `npm start` (`electron .`) becomes `npm run tauri:dev`.
  `electron-forge make` and `publish` become `tauri build` plus Tauri's
  bundler configuration.
- **Updates.** update.electronjs.org serves Squirrel feeds, which Tauri's
  updater does not read. `update-electron-app` keeps working but reads the
  `latest.json` that tauri-action attaches to a GitHub release, and the
  release must be signed with Tauri's updater key
  ([E14](ROADMAP.md#wave-e-electrons-own-docs), MIGRATING's
  [Updates](MIGRATING.md#updates)).
- **Debugging and testing.** `--inspect` / `--inspect-brk` (or
  `TAURI_ELECTRON_INSPECT`) open the devtools of the hidden `electron-main`
  window, which is the main process' debugger
  ([E10](ROADMAP.md#wave-e-electrons-own-docs)). Playwright's `_electron.launch`
  cannot drive a Tauri app; use WebDriver (`tauri-driver`, on Linux and
  Windows; MIGRATING's [Testing](MIGRATING.md#testing)).
- **Chromium-only features.** Offscreen rendering, WebHID, WebUSB, Web Serial,
  Web Bluetooth, Chrome extensions (`electron-devtools-installer`), native
  `.node` addons, `contentTracing` and the `--interactive` REPL are not
  available.
