# Tauri + Electron API template

A Tauri v2 app written like an Electron app. Start a project from it with

```bash
npx github:AJayClauGermany/tauri-as-electron my-app
```

or add Tauri to an existing Electron project with `--into <dir>`
(see [MIGRATING.md](../../docs/MIGRATING.md)).

```
electron-main.html        hidden window that runs the main-process code
index.html                renderer page (any root-level *.html is a page)
src/main.js               Electron main process: app, BrowserWindow, ipcMain, ...
src/preload.js            preload: contextBridge.exposeInMainWorld(...)
src/renderer.js           page code; talks to main through window.api
vite.config.js            tauri-electron/vite plugin (aliases `electron`)
src-tauri/                Tauri shell: config, and tauri-plugin-electron's features in Cargo.toml
```

```bash
npm run dev     # tauri dev (main-process logs appear here as [electron-main])
```

```bash
npm run build   # tauri build
```

## Things to customise

- `src-tauri/tauri.conf.json`: `productName`, `version`, `identifier`.
- Icons: `npx tauri icon path/to/icon.png`.
- `src-tauri/Cargo.toml`: the features of `tauri-plugin-electron` pick the
  Electron modules (and the official Tauri plugins behind them). Most are on
  by default; add `"single-instance"` if your app calls
  `app.requestSingleInstanceLock()`, `"updater"` for `autoUpdater` (plus
  `plugins.updater` in `tauri.conf.json`). Uncomment `"keytar"`, `"sqlite"`
  or `"pty"` if you use `keytar`, `better-sqlite3` / `sqlite3` or `node-pty`
  (re-implemented in Rust, no native addon). See the
  [feature list](../../crates/tauri-plugin-electron/README.md#features).
- `src-tauri/src/lib.rs`: nothing to change. The schemes your main process
  passes to `protocol.handle()` are found by the bundler plugin and written
  to `src-tauri/electron-schemes.json` (commit it); `build.rs` hands them to
  `bundled_schemes!()`. Add a scheme the plugin cannot see (built from a
  variable) with `.protocol("app")` or the plugin's `schemes` option.
- `src-tauri/capabilities/`: empty on purpose; tauri-plugin-electron grants
  Electron's defaults (the main process may use everything enabled,
  renderers only IPC). Add capability files if your pages call Tauri APIs
  directly.
- Dependencies: inside this repository the template uses the workspace
  (`"tauri-electron": "*"`, `tauri-plugin-electron = { path = … }`). A copy
  made with `npx github:AJayClauGermany/tauri-as-electron my-app` points both
  at GitHub instead (`github:AJayClauGermany/tauri-as-electron` and
  `git = "https://github.com/AJayClauGermany/tauri-as-electron"`); add
  `#<tag>` / `tag = "<tag>"` to pin.
- **experimental/cef branch:** the copy points at this branch and carries a
  `[patch.crates-io]` section that puts Tauri and its plugins on the
  revisions of Tauri's CEF work (the template takes it from the workspace
  root). The `wry` / `cef` features at the end of `src-tauri/Cargo.toml` pick
  the webview runtime: the system webview by default, bundled Chromium with
  `-- --features cef -- --no-default-features` after `tauri build`. See
  [docs/CEF.md](../../docs/CEF.md).
