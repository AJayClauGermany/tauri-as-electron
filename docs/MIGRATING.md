# From an Electron project to a Tauri project

This guide takes an existing Electron app and makes it build and run as a
Tauri app with [tauri-electron](../packages/tauri-electron), keeping the
Electron code as it is. Nothing is published to npm or crates.io yet: both
halves install straight from this GitHub repository.

| You have | You get |
| --- | --- |
| `main.js` with `require('electron')` or `import … from 'electron'` | The same file, run by Tauri in a hidden window |
| a preload script, renderer pages with `<script src>` | The same files, bundled by Vite (or [webpack / rspack](#webpack-and-rspack), if that is what the project uses) and loaded into Tauri windows |
| `electron-builder` / Forge config | `src-tauri/tauri.conf.json` + `cargo`, via `tauri build` |
| Node.js in the main process | `fs`, `os`, `child_process` (backed by Rust), `Buffer`, `util`, `events`, `stream`, `crypto` (hashes, ciphers, keys, signatures), `process` (events, stdout, kill), `fetch` without CORS, the `http` / `https` client, `zlib` (with Brotli), `assert`, `timers`, `readline`, `vm` (iframe realms), `worker_threads` (Web Workers with the Node layer) sockets (`net`, `tls`, `dgram`, `dns`) and most smaller built-ins work; native modules do not (except `keytar`, `better-sqlite3` / `sqlite3` and `node-pty`, re-implemented in Rust, and `ws`, in JavaScript). See [Node.js code](#4-nodejs-code) |

Requirements: Node 20+, Rust, and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.

Vite is the default bundler. Projects that already build with **webpack**
(Electron Forge's webpack template, electron-react-boilerplate, hand-written
configs) or **rspack** can keep it: see [Webpack and rspack](#webpack-and-rspack).
The scaffolder below picks the bundler from your `package.json`. It also
recognizes the starters Electron's docs point to: the tutorial's plain
`main.js` / `preload.js` / `index.html` app, Electron Forge's templates
(`npm init electron-app`, including `--template=vite` and `vite-typescript`)
and electron-vite (`npm create @quick-start/electron`). See
[ELECTRON-DOCS.md](ELECTRON-DOCS.md) for how each of Electron's tutorials and
official examples runs here.

## 0. Try it without changing anything

Build the Electron app with its own build command, then, in its folder:

```bash
npx github:AJayClauGermany/tauri-as-electron run .
```

This is `electron .` on Tauri. It runs the files `package.json#main` leads to (your
build output, if that is what `main` is), and keeps what it generates in
`node_modules/.tauri-electron`. The program that runs it is
downloaded once per version, so Rust is not needed; if there is none for your platform or
commit, or the project has a `src-tauri/` of its own, it is compiled (`--compile` asks for
that). Arguments after
the path go to the app; options go before it (`run --help`), most usefully
`--packaged` for apps that otherwise expect their development server. There is no hot
reload: rebuild and run again. [REAL-APPS.md](REAL-APPS.md) lists apps that run this way
and what to do when yours does not.

## 1. Add Tauri to the project

One command, run in the project folder (nothing is installed globally):

```bash
npx github:AJayClauGermany/tauri-as-electron --into .
```

It adds files next to your code and leaves your code alone (for a Vite
build; webpack / rspack projects get a [different config file](#webpack-and-rspack)):

```
electron-main.html      hidden page that loads your main script (package.json "main")
vite.config.mjs         the tauri-electron Vite plugin; preload path detected from webPreferences.preload
src-tauri/              Tauri config, icons and a 10-line Rust crate
package.json            + "tauri-electron" (GitHub), @tauri-apps/cli, vite; + tauri:dev / tauri:build scripts
.gitignore              + dist/, src-tauri/target/
```

If `package.json#main` is build output (`dist/main.js`, `out/main/index.js`) and the project
is not a Forge, electron-vite, webpack or rspack one, there is no `vite.config.mjs`:
`tauri:dev` is `tauri-electron .`, and `tauri:build` packages what your own build
writes, so run that first. `--built` asks for this in any project.

Then:

```bash
npm install
```

```bash
npm run tauri:dev
```

`tauri dev` compiles the Rust crate the first time (a few minutes), starts
Vite, and opens your app. Main-process `console.log` output appears in the
terminal prefixed `[electron-main]`.

Starting from scratch instead? `npx github:AJayClauGermany/tauri-as-electron my-app`
copies the [template](../templates/tauri-electron-app) (main / preload /
renderer, ES modules) with the dependencies already pointing at GitHub.

Options for either form: `--name`, `--product-name`, `--identifier`
(reverse-DNS app id), `--ref <tag|branch|sha>` to pin both dependencies to
the same git ref, `--local <checkout>` to use a local clone of this
repository, `--force` to overwrite, and for `--into`, `--bundler
vite|webpack|rspack` to override the detected bundler. Run it with `--help`
for the list.

### Electron Forge's Vite template and electron-vite

In both, `package.json#main` is build output (`.vite/build/main.cjs`,
`out/main/index.js`), so `--into` reads the sources from the project instead:

- **Forge** (`@electron-forge/plugin-vite`): the `build` entries (`target:
  'main'` and `'preload'`) and the `renderer` names in `forge.config.*`. The
  generated `vite.config.mjs` passes the names to the plugin:
  `tauriElectron({ preload: 'src/preload.ts', forge: { renderers: { main_window: '' } } })`.
  This defines `MAIN_WINDOW_VITE_DEV_SERVER_URL` (the app's own origin in
  `tauri dev`, `undefined` in a build, as in Forge) and `MAIN_WINDOW_VITE_NAME`.
  It also makes the production branch,
  `loadFile(path.join(__dirname, '../renderer/main_window/index.html'))`,
  find the page. The value is the page's folder (`''` for the project root,
  where Forge's template keeps `index.html`).
- **electron-vite**: `src/main/index.*`, `src/preload/index.*` and
  `src/renderer/index.html`. The generated `vite.config.mjs` imports
  `electron.vite.config.*` and uses its `renderer` section (framework plugins
  such as React or Vue, `resolve.alias`, `css`). `import icon from
  '../../resources/icon.png?asset'` gives the file's URL in the app, which
  `nativeImage`, `Tray` and `BrowserWindow`'s `icon` accept.

Forge and electron-vite keep building the Electron app as before.

### Webpack and rspack

An Electron app built with webpack normally has three builds (main,
preload, renderer, with `electron-*` targets). In Tauri all three run in
webviews, so `tauri-electron/webpack` (the same plugin is exported as
`tauri-electron/rspack`) turns **one web build** into the whole app:

- an `electron-main` entry for your main script, and the hidden
  `electron-main.html` page Tauri opens first (emitted by the plugin),
- the renderer bootstrap and your preload prepended to every renderer entry,
- `electron-*` / `node` targets switched to `web`,
- `electron` and the Node built-ins tauri-electron implements (`fs`, `os`,
  `child_process`, `util`, `stream`, `crypto`, `http`, …) redirected to
  tauri-electron, the others (`v8`, `cluster`, …, with or without `node:`) to
  stubs that throw a [`NotImplementedError`](#6-reading-errors) when used,
- `__dirname`, `__filename`, `import.meta.dirname|filename` and
  `fileURLToPath(import.meta.url)` in your source rewritten to
  project-relative paths,
- in dev, the main window's console printed in the terminal (`[electron-main]`).

Your existing webpack / Forge setup keeps working for Electron; the Tauri
build is a separate config file next to it. Supported: webpack 5 and rspack
1 or 2, with their own CLIs and dev servers.

**Electron Forge** (`@electron-forge/plugin-webpack`, JavaScript or
TypeScript, Forge 7 or 8). `--into` detects it and writes
`webpack.tauri.config.cjs`, which reads everything from `forge.config.*`:

```js
// webpack.tauri.config.cjs
const { fromForge } = require('tauri-electron/webpack')
module.exports = (env, argv) => fromForge('./forge.config.mjs', { mode: argv.mode })
```

`fromForge()` takes the renderer config (loaders, plugins, `resolve`), the
main config's entry, and the `entryPoints` (pages and their preloads). Each
page is served at `<name>/index.html`, and `MAIN_WINDOW_WEBPACK_ENTRY` /
`MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY` (one pair per entry point) are defined
to match, so the template's `mainWindow.loadURL(MAIN_WINDOW_WEBPACK_ENTRY)`
works unchanged. Rules using `node-loader` and
`@vercel/webpack-asset-relocator-loader` are dropped (they only handle
native `.node` addons, which cannot load in a webview). TypeScript Forge
configs are loaded with [jiti](https://github.com/unjs/jiti), like Forge 8
does; the scaffolder adds it. To build a Forge project with rspack instead,
pass `--bundler rspack`. Forge's templates pin `css-loader` 6 and
`style-loader` 3, which declare support only up to rspack 1, so update them
to 7 and 4 for rspack 2.

**Other webpack / rspack projects.** `--into` writes
`webpack.tauri.config.cjs` (or `rspack.tauri.config.cjs`) with the main
script, preload, HTML template and renderer entry it found, plus loader
rules for the loaders you have installed (`ts-loader`, `babel-loader`,
`css-loader`, `sass-loader`; rspack gets `builtin:swc-loader` and native
CSS otherwise). Check the paths (anything not found is marked `TODO`) and
copy over what else your renderer config needs (aliases, `DefinePlugin`
values, more loaders). The shape:

```js
// webpack.tauri.config.cjs
const path = require('node:path')
const { TauriElectronPlugin } = require('tauri-electron/webpack')

module.exports = {
  entry: {},
  module: { rules: [/* your loaders */] },
  output: { path: path.resolve(__dirname, 'dist'), publicPath: '/', clean: true },
  plugins: [
    new TauriElectronPlugin({
      main: './src/main/main.ts',
      pages: [{
        name: 'index',
        html: './src/renderer/index.html',      // template, via html-webpack-plugin (or HtmlRspackPlugin)
        filename: 'src/renderer/index.html',    // where it is served
        js: './src/renderer/index.tsx',
        preload: './src/main/preload.ts',
      }],
    }),
  ],
  devServer: { port: 1420 },                    // tauri.conf.json build.devUrl
}
```

Serving a page at its project-relative source path (`filename`) is what
makes `win.loadFile(path.join(__dirname, '../renderer/index.html'))` and
``win.loadURL(`file://${path.join(__dirname, '../renderer/index.html')}`)``
find it, since `__dirname` is `/src/main` here. A dev-server URL in the main
process (`http://localhost:1212/index.html`) does not; load the file instead.

You can also add the plugin to a config that already has entries and
`HtmlWebpackPlugin` pages: then `preload` (a path, a list, or
`{ entryName: path }`) is prepended to every entry, and `main` becomes the
`electron-main` entry. Options: `main`, `preload`, `pages`
(`{ name, js, html, filename, preload }`), `mainEntry`, `mainHtml`,
`aliasPath`, `require`, `forwardMainConsole`, `forgeGlobals`; see the
[package README](../packages/tauri-electron/README.md#webpack-and-rspack).

Scripts the scaffolder adds (`tauri.conf.json` runs the last two):

| | webpack | rspack |
| --- | --- | --- |
| `dev:web` | `webpack serve --config webpack.tauri.config.cjs --mode development` | `rspack serve --config rspack.tauri.config.cjs --mode development` |
| `build:web` | `webpack --config webpack.tauri.config.cjs --mode production` | `rspack build --config rspack.tauri.config.cjs --mode production` |
| dev dependencies | `webpack`, `webpack-cli`, `webpack-dev-server`, `html-webpack-plugin` | `@rspack/core`, `@rspack/cli`, `@rspack/dev-server` |

By hand: the same steps as [below](#doing-it-by-hand), with the config
file above instead of `vite.config.mjs`, those scripts, and no
`electron-main.html` (the plugin emits it).

### Doing it by hand

The scaffolder only writes files; if you prefer to see each one (Vite):

1. `npm install github:AJayClauGermany/tauri-as-electron` as `tauri-electron`:
   in `package.json`, `"tauri-electron": "github:AJayClauGermany/tauri-as-electron"`
   (append `#v0.1.0` or `#<branch>` to pin). Add `vite` and `@tauri-apps/cli`
   as dev dependencies.
2. `vite.config.mjs`:
   ```js
   import { defineConfig } from 'vite'
   import tauriElectron from 'tauri-electron/vite'
   export default defineConfig({
     plugins: [tauriElectron({ preload: 'preload.js' })],
     server: { port: 1420, strictPort: true },
   })
   ```
3. `electron-main.html` with `<script type="module" src="/main.js"></script>`
   (your main script). Copy it from the template.
4. `src-tauri/` from the template: `tauri.conf.json` (set `productName`,
   `identifier`, `version`), `Cargo.toml` with
   `tauri-plugin-electron = { git = "https://github.com/AJayClauGermany/tauri-as-electron" }`,
   `build.rs`, `src/lib.rs`, `src/main.rs`, `icons/`
   (regenerate with `npx tauri icon your-icon.png`).
5. Scripts: `"tauri:dev": "tauri dev"`, `"tauri:build": "tauri build"`,
   `"dev:web": "vite"`, `"build:web": "vite build"` (the last two are what
   `tauri.conf.json` runs before dev and build).

## 2. What keeps working unchanged

- `import { app, BrowserWindow } from 'electron'` **and**
  `const { app } = require('electron')`. The Vite plugin (or the
  webpack / rspack plugin) aliases `electron`
  (also `electron/main`, `electron/renderer`, `electron/common`) and provides
  a `require()` in the main page and in every renderer page (preload scripts
  are usually CommonJS).
- `path`, `process`, `events` (`EventEmitter`) and `url` (`fileURLToPath`,
  `pathToFileURL`, `parse`, `format`), with `node:` prefixes or without,
  through `import` or `require()`.
- `__dirname`, `__filename`, `import.meta.dirname` / `filename` and
  `fileURLToPath(import.meta.url)` are rewritten to project-relative paths at
  build time, so `win.loadFile(path.join(__dirname, 'index.html'))` and
  `webPreferences.preload: path.join(__dirname, 'preload.js')` keep working.
- `loadFile('index.html')`, `loadURL('https://…')`, `loadURL('app://…')` for
  schemes you handle with `protocol.handle`, and `loadURL('file://…')`
  (treated like `loadFile`: the page at that path in the build).
- Renderer pages: `<script src="renderer.js">` without `type="module"` is
  bundled anyway (the plugin adds the attribute). The tutorial's
  `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'">`
  keeps working: tauri-electron injects no inline scripts, and the bundler
  plugins add its IPC and bridge schemes (`ipc:`, `tauri-electron:`) to the
  policy's `connect-src`. `webContents.executeJavaScript()` works on such
  pages too, as in Electron.
- `require()` of your own files and of npm packages (`require('./menu')`,
  `require('./config.json')`, `require('electron-squirrel-startup')`), in
  `tauri dev` as in builds: the Vite plugin turns static requires into imports
  in development, and files that assign `module.exports` into ES modules
  (option `commonjs: false` turns this off). Packages that
  `require('electron')`, such as electron-store or electron-log, share the
  app's tauri-electron.
- Electron's default menu (File, Edit, View, Window, Help, with reload,
  devtools and zoom shortcuts) when the app sets none; `Menu.setApplicationMenu(null)`
  removes it, as in Electron.
- `contextBridge.exposeInMainWorld`, `ipcRenderer.invoke/send/on`,
  `ipcMain.handle/on`, `webContents.send`, `event.reply`, `event.sender`,
  `MessagePort`s, `sendSync` + `event.returnValue`.
- `process.platform`, `process.argv`, `process.env`, `process.versions`
  (`electron` is the version in your `package.json`, `chrome` the system
  webview's version, so code and tutorials that print or check them keep
  working; `process.versions['tauri-electron']` and `.tauri` tell you that
  you run on Tauri; the bundler plugins' `electronVersions: false` leaves
  `electron` and `chrome` out),
  `process.on('uncaughtException' / 'unhandledRejection' / 'exit')`,
  `process.stdout.write`, `process.kill`, `process.memoryUsage()` and the
  rest of what main-process code uses of [`process`](#process).
- `fetch()` in the main process reaches any server, as Node's does (no
  CORS), and so do axios, node-fetch, ky and other HTTP libraries
  ([details](#http-requests-from-the-main-process)).
- Menus, dialogs, tray, notifications, clipboard, shell, globalShortcut,
  screen, nativeTheme, net, protocol, autoUpdater (opt-in), single instance
  (opt-in). [API-COVERAGE.md](API-COVERAGE.md) has the full list with the
  behavioural differences.

## 3. Things that differ

| In Electron | On tauri-electron |
| --- | --- |
| `ipcRenderer.sendSync` / `event.returnValue` | Works (through `tauri-plugin-electron`), but blocks the page like Electron; prefer `invoke` + `handle`. |
| `dialog.show*Sync` | Works (through `tauri-plugin-electron`); the async versions are preferred. |
| `clipboard.readText()` used synchronously | Works when the app's `electron` dependency is below 45 (the bundler plugins read `package.json`), as in that Electron; otherwise `await clipboard.readText()` (the current Electron API). |
| IPC payloads with class instances or cycles | Structured-clone types (`Uint8Array`, `Date`, `Map`, `Error`, …) work; class instances arrive as plain objects (as in Electron); cyclic objects throw. |
| `protocol.handle('app', …)` | Tauri needs schemes at build time. The bundler plugins find them in your source (`protocol.handle('app', …)`, `registerSchemesAsPrivileged`, `register*Protocol`, plus `@sentry/electron`'s `sentry-ipc`) and write `src-tauri/electron-schemes.json`, which the template's `build.rs` and `.protocols(tauri_plugin_electron::bundled_schemes!())` register. A scheme built from a variable needs the plugin's `schemes: ['app']` option or `.protocol("app")`. Apps scaffolded before this: copy `build.rs` and the `.protocols(...)` line from the template. |
| `session.registerPreloadScript` / `setPreloads` (libraries such as electron-log, @sentry/electron) | Preloads cannot be loaded at runtime. The bundler plugins put electron-log's and @sentry/electron's in every renderer page when the app depends on them; list others in the plugin's `sessionPreloads` option (module specifiers or project files), or `sessionPreloads: false` for none. |
| `electron-updater` (`autoUpdater` from electron-builder) | Aliased by the bundler plugins to tauri-electron's version on `tauri-plugin-updater`: same events, `checkForUpdates` / `checkForUpdatesAndNotify` / `downloadUpdate` / `quitAndInstall`, `autoDownload`, `autoInstallOnAppQuit`. Updates are Tauri's (signed artifacts and the `plugins.updater` endpoints), not electron-builder's `latest.yml`; `channel` and the `setFeedURL` URL are sent to the endpoint as `X-Electron-Updater-Channel` / `-Feed` headers. Needs the `"updater"` feature, like `autoUpdater`. |
| `autoUpdater` | Add `"updater"` to the features of `tauri-plugin-electron` in `src-tauri/Cargo.toml` and configure `plugins.updater` (endpoints, public key) in `tauri.conf.json`. `setFeedURL({ url })` checks that URL instead of the endpoints (a Tauri update endpoint, see [Updates](#updates)). |
| `update-electron-app` | Aliased by the bundler plugins: the same options, but it reads the `latest.json` of the repository's latest GitHub release (or `<baseUrl>/latest.json` for `StaticStorage`), not update.electronjs.org. See [Updates](#updates). |
| Several preloads (`webPreferences.preload` differing per window) | List them all in the plugin's `preload` option. Each runs only in the windows whose `webPreferences.preload` (or session preloads) name it, matched by path, else by file name (`.vite/build/preload.js` finds `src/preload.ts`). A preload that `export`s something runs everywhere. `perWindowPreloads: false` runs every preload in every window (the behaviour before). Vite plugin; the webpack plugin has per-page preloads (`pages[].preload`). |
| `nodeIntegrationInWorker: true` (Electron's multithreading guide) | `new Worker('worker.js')` in that window gets `require()` and `process`. The script must be served: put it in `public/` (Vite) or use `new Worker(new URL('./worker.js', import.meta.url))`. The bundler plugins notice the option in your sources and build the worker runtime; when the option is computed, set their `rendererNode: true` and `workers: true` options. |
| `node --inspect` / `--inspect-brk` for the main process | `TAURI_ELECTRON_INSPECT=1` (or `--inspect` in the app's arguments) opens the hidden main window's devtools at start-up; `TAURI_ELECTRON_INSPECT=brk` (or `--inspect-brk`) also stops before the main script, once the devtools are attached. Debug builds, or the `devtools` feature. |
| `webContents.startDrag({ file, icon })` | Default feature `start-drag` (CrabNebula's `drag` crate). Windows and Linux are compiled; macOS untested. |
| Remote pages (`loadURL('https://…')`) in a frameless window | The window controls of `titleBarOverlay` and `-webkit-app-region: drag` work there too: tauri-plugin-electron gives that window's remote pages the window commands they need (move, minimize, maximize, close) and nothing else. |
| `app.requestSingleInstanceLock()` | Opt in: `features = ["single-instance"]` on `tauri-plugin-electron`. The lock is taken at startup, so a second launch exits before its main process runs. |
| `webContents.openDevTools()` | Debug builds only. For release builds, add the `devtools` feature (uses private APIs on macOS). |
| `webContents.on('before-input-event')` + `preventDefault()` | Works in the app's pages (and pages of trusted origins): the page waits for the main process's answer, one synchronous round trip per key while a listener is registered. Remove the listener when you do not need it. |
| `webContents.on('did-fail-load')` | Emitted for main-frame loads that fail (unknown host, refused connection, missing file, untrusted certificate) on Linux and Windows, and `loadURL()` rejects; the webview then shows its own error page, so load your offline page from the handler as you do in Electron. Not on macOS. |
| `win.setOpacity()`, `vibrancy`, `backgroundMaterial` | `setOpacity` applies on Windows (Electron has none on Linux; macOS not yet). `vibrancy` / `setVibrancy` (macOS) and `backgroundMaterial` (Windows 11) map to Tauri's window effects. |
| Renderer calls to privileged Tauri APIs | Renderers only get IPC permissions (like context-isolated, sandboxed Electron renderers). Route through the main process, or add a capability file in `src-tauri/capabilities/`. |
| `utilityProcess.fork()`, `child_process.fork()` | Run in a real Node.js: in development the one on `PATH`; for a release, bundle one as a sidecar (`npx github:AJayClauGermany/tauri-as-electron --node-sidecar`). Entry modules with static paths are found and bundled for Node; list others with the plugin's `fork` option. See [Node.js code](#utilityprocessfork-and-child_processfork). |
| `fs`, `os`, `child_process` in a renderer (`nodeIntegration: true`, `sandbox: false`) | Work, as in Electron, in windows created with those options, when the bundler plugin loads the Node layer in renderer pages: option `rendererNode` (default `'auto'` detects the options in your sources; set `true` if it misses them, e.g. options built at runtime). Sandboxed windows (the default) get a `NotImplementedError`: expose what the page needs with `ipcMain.handle`. |
| A window showing a server the app starts (`win.loadURL('http://127.0.0.1:6806')`, as SiYuan does) | Pages the app does not serve get no preload and no IPC unless their origin is trusted: add `"plugins": { "electron": { "trustedOrigins": ["http://127.0.0.1:*"] } }` to `src-tauri/tauri.conf.json` (`{ "origin": "http://127.0.0.1:*", "node": true }` if that window uses `nodeIntegration`), and `serde_json = "1"` to `src-tauri/Cargo.toml` (Tauri needs it for any `plugins` section). The bundler plugin then builds the bootstrap and the preload for those pages (options `trustedOrigins`, `trustedPreload`). Only loopback hosts may use `http` or a `*` port; prefer the exact port when you know it. See the [crate README](../crates/tauri-plugin-electron/README.md#trusted-origins-ipc-for-pages-of-a-local-server). |
| `@electron/remote` | Works without changes: the bundler plugins alias it to tauri-electron's implementation. Keep `initialize()` and `enable(webContents)` in the main process. Every access is a synchronous round trip, as in Electron, so prefer IPC in hot paths. |
| `safeStorage` ciphertext | Encrypted with a key tauri-plugin-electron keeps in the OS keychain, not Electron's: values an Electron build of the app stored cannot be decrypted. Re-encrypt from the plain value (ask the user again for a stored password or token). |
| `app.getPath('userData')` | `<appData>/<identifier>` rather than `<appData>/<productName>`. |
| `session.on('will-download')` / `item.setSavePath()` | Works; the file is written to a temporary file and moved to the save path when it is complete, so the path can also be set after the handler returns. Downloads the page starts cannot be paused; on Windows and macOS their total size is unknown and `cancel()` discards the file when the transfer ends. `downloadURL()` is a transfer in Rust (the `net` feature) with the window's cookies. |
| `desktopCapturer` + `getUserMedia({ chromeMediaSource: 'desktop' })` | `getSources()` lists screens and windows with thumbnails, but no webview captures a source the app chose: the page's request becomes `getDisplayMedia()` and the user picks again in the webview's picker (on Linux the desktop portal, which needs PipeWire). It only happens in the app's own pages. Show your own source picker only if you want to; the system one appears anyway. |
| `webContents.printToPDF` | Works on Linux and Windows with the usual options; on macOS the PDF is one page as tall as the content. `headerTemplate` / `footerTemplate` are not supported (Windows prints WebView2's own header and footer with `displayHeaderFooter`). |
| `session.setPermissionRequestHandler` | Applied. On Linux each request waits for the callback, as in Electron. On Windows and macOS the webview needs an answer at once: the first request of a permission per window and origin gets the platform's own prompt while the handler runs, and its answer applies to the requests after it. |
| `session.setProxy` / `app.setProxy` | One `http://` or `socks5://` proxy for windows created afterwards and `net.fetch` (Tauri sets a webview's proxy at creation). No PAC scripts or bypass rules. On macOS, enable the `macos-proxy` feature of `tauri-plugin-electron` (macOS 14+). On Linux, the default session and `persist:` partitions share one WebKit data store, so a proxy one of them sets reaches the windows of the others too. |
| `WebContentsView`, `BrowserView`, `<webview>` | Add the `child-webviews` feature of `tauri-plugin-electron` (opt-in: it turns on Tauri's unstable multi-webview API, which every window then uses). `<webview>` needs `webPreferences.webviewTag: true`, as in Electron. Views and guests are native webviews over the page: nothing in the page can be drawn over them, scrolling containers do not clip them, and stacking order changes apply on Linux only. The `preload` attribute and `webPreferences.preload` choose among the bundled preloads, as for windows (they run in app pages and pages of trusted origins; other remote guests have no `ipcRenderer`). `session.webRequest`, `certificate-error`, `login`, screen sharing, `printToPDF` and `capturePage` cover views and guests as they cover windows. `executeJavaScript` in remote pages returns JSON-serializable values. |
| `session.webRequest` | Applied to `net.fetch` / `net.request` / `session.fetch` and to `protocol.handle()` schemes (every event). The http(s) requests of pages can be cancelled, redirected and given other request headers on Windows only; Linux reports them (onCompleted & co.) without changing them, macOS not at all. Response headers of pages (CSP, CORS) cannot be rewritten: serve your own pages through `protocol.handle()` (where `onHeadersReceived` applies), or set CSP with a `<meta>` tag. |
| `certificate-error`, `login`, `setCertificateVerifyProc` | Emitted on Linux and Windows (`select-client-certificate` on Windows only), never on macOS. `setCertificateVerifyProc` is only asked about certificates the webview rejected, so it can trust a self-signed server but cannot pin a certificate the system trusts. |
| Linux tray `click` events | Not delivered (Tauri / libappindicator limitation). |
| `Notification` `click` / `action` / `close` / `reply` | `click` and `action` work on desktop; `close` is reported on Linux only; `reply` is never emitted (keep a fallback, such as opening a window). |
| `powerMonitor` `suspend` / `lock-screen` / … | Reported on Linux (logind and the screen saver over D-Bus); on macOS and Windows only `resume` (detected from timer drift). Idle time works everywhere. |

## 4. Node.js code

Electron's main process is a Node.js process. Here it is a webview, and no
Node.js is shipped (unless the app bundles one for `utilityProcess.fork` /
`child_process.fork`). tauri-electron implements some Node built-ins itself
(the plan and status: [NODE-COMPAT-PLAN.md](NODE-COMPAT-PLAN.md)):

| Built-in | Status |
| --- | --- |
| `path` (POSIX; `path.win32` is a real Windows implementation), `process`, `events`, `url` | Pure JavaScript, always on. |
| `buffer` and the global `Buffer` (main process) | The `buffer` npm package: a `Uint8Array` subclass. |
| `fs`, `fs/promises`, `original-fs` | Rust, behind the `node-fs` feature of `tauri-plugin-electron` (main process only). |
| `os` | Rust, behind `node-os` (main process only). |
| `child_process` | Rust, behind `node-child-process` (main process only). `fork()` runs a real Node.js (a sidecar the app bundles; see [below](#utilityprocessfork-and-child_processfork)). |
| `util`, `util/types`, `events`, `stream`, `stream/promises`, `string_decoder` | Pure JavaScript (`util` in-house; `stream` is readable-stream, Node's own streams). |
| `crypto` | Pure JavaScript, synchronous like Node's: hashes, HMAC, KDFs, random values, ciphers (AES in the usual modes, ChaCha20-Poly1305), `KeyObject`s (RSA, EC, Ed25519 / X25519, …; PEM, DER, JWK), signatures, RSA encryption, key generation, ECDH and Diffie-Hellman; `webcrypto` / `subtle` is the webview's Web Crypto. See [below](#util-stream-crypto-http). |
| `http`, `https` | The client (`request`, `get`) over tauri-plugin-http; servers (`createServer`) over `net` / `tls`, see [Sockets](#sockets-net-tls-dgram-dns-http-servers). |
| `net`, `dgram`, `dns`, `dns/promises` | Rust, behind `node-net` (main process only): TCP and IPC sockets and servers, UDP, name lookup and DNS queries. |
| `tls` | Rust (rustls), behind `node-tls` (main process only). |
| `assert`, `assert/strict`, `querystring`, `punycode`, `timers`, `timers/promises`, `perf_hooks`, `stream/web`, `stream/consumers`, `constants`, `console`, `diagnostics_channel` | Pure JavaScript (`punycode` npm package for `punycode`). |
| `zlib` | gzip, deflate and raw deflate (fflate): sync, callback and stream forms, interoperable with real Node. Brotli in Rust (needs no feature; its streams produce their output when the input ends). |
| `readline`, `readline/promises` | Lines from any stream, `question()`, async iteration; no terminal. |
| `module` | `createRequire`, `builtinModules`, `isBuiltin`; code is bundled, so there is no file loader. |
| `async_hooks` | `AsyncLocalStorage` keeps its store for the synchronous part of `run()` only (lost after an `await`); `AsyncResource`; hooks never fire. |
| `tty`, `domain` | `isatty()` is false; `domain` catches synchronous errors only. |
| `worker_threads` | Web Workers of the window, with the Node layer; the bundler plugins bundle the worker scripts (see [Worker threads](#worker-threads)). |
| `vm` | Hidden iframes as contexts (main process and windows); `timeout` is ignored. Needs `'unsafe-eval'` if you set a CSP. |
| `v8`, `cluster`, `inspector` | Small versions for code that probes them: heap statistics, `v8.serialize` (its own format), `cluster.isPrimary`; `cluster.fork()` and inspector sessions throw. |
| `http2`, `wasi`, `repl` | Not yet: they load, and throw `NotImplementedError` when used. |

On the main page the globals are Node's too: `Buffer`, `global`,
`setImmediate` / `clearImmediate`, and `setTimeout` / `setInterval`
returning Timeout objects (`ref()`, `unref()`, `refresh()`) that convert to
the numeric id, so `clearTimeout` and code expecting a number still work.

The Rust-backed modules are switched on per app in `src-tauri/Cargo.toml`,
one line each, so the native access the app has is visible and easy to turn
off (the template and the scaffolder write this for you):

```toml
tauri-plugin-electron = { git = "https://github.com/AJayClauGermany/tauri-as-electron", features = [
  "node-fs",            # fs, fs/promises: file access from the main process
  "node-os",            # os: host, user, memory, CPUs, network interfaces
  "node-child-process", # child_process (also fork, utilityProcess): runs arbitrary commands; delete to disable
  "node-net",           # net, dgram, dns, http/https servers: sockets from the main process
  "node-tls",           # tls, https servers (rustls); implies node-net
] }
```

A module whose feature is off throws `NotImplementedError` (reason
`feature`) naming the line to add.

### `fs`

- `*Sync` functions block the main window until Rust answers, like in Node
  (renderer windows keep running). `fs.promises.*` and the callback API do
  not block. Results and errors are the same for all three; errors carry
  Node's `code`, `errno`, `syscall`, `path` and message
  (`ENOENT: no such file or directory, open '/x'`).
- Implemented: `readFile`, `writeFile`, `appendFile`, `exists` / `existsSync`,
  `stat`, `lstat` (`Stats`, `throwIfNoEntry`, `bigint`), `access`, `mkdir`
  (recursive), `readdir` (`withFileTypes`, `recursive`), `rm`, `unlink`,
  `rmdir`, `rename`, `copyFile`, `realpath`, `mkdtemp`, `truncate`, `chmod`,
  `utimes`, `readlink`, `symlink`, `constants`; each as `*Sync`, callback and
  `fs.promises` / `fs/promises`.
- File descriptors: `open`, `close`, `read`, `write`, `fstat`, `fsync`,
  `fdatasync`, `ftruncate` (sync, callback, and `fs.promises.open`'s
  `FileHandle`), and `readFile` / `writeFile` with a descriptor. They are
  numbers from 3 up that only this `fs` understands (not the operating
  system's); 1 and 2 write to the app's stdout and stderr.
- Streams: `createReadStream` (`start`, `end`, `highWaterMark`, `fd`) and
  `createWriteStream` (`flags`, `start`, `fd`, `flush`), readable-stream
  streams over descriptors.
- Watching: `fs.watch` (`recursive`, `encoding`, `signal`; `'rename'` and
  `'change'` events as in Node, from the notify crate), `fs.promises.watch`
  (an async iterator) and `fs.watchFile` / `unwatchFile` (polling with
  `stat`). chokidar 3 and 4 work on top. `ref()` / `unref()` and
  `persistent` do nothing: a webview has no event loop to keep alive.
- Also: `cp`, `opendir`, `glob`, `link`, `chown` / `lchown` / `fchown`
  (no-ops on Windows, as in Node), `fchmod`, `futimes`, `lutimes`,
  `statfs`. Only `lchmod` (macOS-only in Node) throws `NotImplementedError`.
- Main process, and renderer windows created with `nodeIntegration: true` or
  `sandbox: false` (see the table above). A sandboxed renderer that calls `fs`
  gets a `NotImplementedError` (reason `permission`): move the file access to
  `ipcMain.handle`, as with a sandboxed Electron renderer.

**The app's own files.** `__dirname` is the project-relative folder of the
source file (`/src/main`), so `fs.readFileSync(path.join(__dirname, 'data.json'))`
reads `/src/main/data.json` *of the project*: a path that is absolute and
starts with a top-level entry of the project (`/src/…`, `/assets/…`,
`/package.json`) is an app file. It is read from the project folder in
development (like `electron .`) and from `<resources>/app/` in a build (like
`resources/app.asar`). Every other path (`app.getPath('userData')`,
`os.tmpdir()`-style real paths, relative paths) is used as is.
`app.getAppPath()` returns that app folder, so `path.join(app.getAppPath(), 'x')`
works with `fs` and with `win.loadFile()` alike. As in a packaged Electron
app, app files are read-only in a build: writing to them fails with `EROFS`.

For builds, the bundler plugin copies the app's files into
`src-tauri/electron-resources/app/` before Tauri bundles them, and
`tauri.conf.json` ships that folder as resources:

```json
"bundle": { "resources": { "electron-resources/": "" } }
```

The template and the scaffolder set both up (the folder holds a
`.gitignore`; its contents are generated). Staging only happens when the
folder exists. By default it takes every project file except
`node_modules`, `src-tauri`, build output, dot-files, lockfiles and the
sources the bundler compiles (`.js`, `.ts`, `.css`, `.html`, …). To choose
yourself, pass `resources` to the plugin: `tauriElectron({ resources: ['assets', 'config/defaults.json'] })`,
or `resources: false` for none. Electron-builder's `extraResources` and
Forge's `extraResource` are not read yet.

### `child_process`

- `execSync`, `execFileSync`, `spawnSync` block the main window until the
  command ends, as they block Node (renderer windows keep running). `input`,
  `timeout`, `maxBuffer`, `killSignal`, `cwd`, `env`, `shell`, `encoding`
  and `stdio` (`'pipe'`, `'inherit'`, `'ignore'`) work; failures throw
  Node's errors (`Command failed: …` with `status`, `stdout`, `stderr`;
  `spawnSync … ENOENT`; `ETIMEDOUT`).
- `spawn`, `exec`, `execFile` return a ChildProcess: `stdout` / `stderr`
  are Readable streams, `stdin` a Writable one, with `'spawn'`, `'exit'`,
  `'close'`, `'error'`, `pid` and `kill(signal)`. `util.promisify(exec)`
  resolves to `{ stdout, stderr }`.
- Shells are Node's: `/bin/sh -c` on Unix, `cmd.exe /d /s /c` on Windows.
  `stdio: 'inherit'` means the app's own stdout / stderr (the terminal of
  `tauri dev`).
- `fork()`, an `'ipc'` entry in `stdio` and `spawn(process.execPath, …)`
  with `ELECTRON_RUN_AS_NODE` start a real Node.js; see the next section.
- Not available: streams or descriptors beyond 0–2 (and `'ipc'`) in `stdio`.

### `utilityProcess.fork` and `child_process.fork`

Both run the module in a real Node.js child process, started by
`tauri-plugin-electron`'s `node-child-process` feature (the same switch as
`child_process`: forking runs arbitrary code too).

- `child_process.fork(modulePath, args, { execArgv, env, cwd, silent, stdio, execPath })`
  uses Node's own IPC channel (`NODE_CHANNEL_FD` on a socket pair, `json`
  serialization): `child.send(message, callback)`, `'message'`,
  `disconnect()`, `connected`, `'disconnect'`, `kill()`, `'exit'` /
  `'close'`, `stdout` / `stderr` with `silent: true`. In the child,
  `process.send` and `process.on('message')` are Node's.
- `utilityProcess.fork(modulePath, args, { env, execArgv, cwd, stdio, serviceName })`
  gives a `UtilityProcess` (`postMessage(message, [MessagePortMain])`,
  `kill()`, `pid`, `stdout` / `stderr` with `stdio: 'pipe'`, `'spawn'`,
  `'exit'`, `'message'`) and the child `process.parentPort`. Messages are
  structured-clone-like, as everywhere in tauri-electron. Ports transferred
  to the child are relayed by the main process, so one whose other end
  lives in a window works too (VS Code's pattern: `MessageChannelMain`,
  one port to a renderer, one to a utility process). In the child,
  `require('electron')` / `import … from 'electron'` gives `net` (Node's
  `fetch`); main-process modules throw a clear error, as they are absent in
  Electron's utility processes. The process ends when the app quits.

**Which Node.js.** In order: the `execPath` option of `fork`, the
`TAURI_ELECTRON_NODE` environment variable, a sidecar next to the app's
executable named `<Cargo package>-node` or `node`, and in debug builds `node`
on `PATH` (so `tauri dev` works with the Node.js you develop with). A
release build needs the sidecar. To set it up (copies the Node.js you run it
with to `src-tauri/binaries/<package>-node-<target triple>` and adds it to
`bundle.externalBin`):

```bash
npx github:AJayClauGermany/tauri-as-electron --node-sidecar
```

For other targets pass `--target <triple> --from <that platform's node binary>`
(from nodejs.org). Without a runtime, `fork` fails with `spawn node ENOENT`
and a message saying where it looked.

**Which module.** The child's Node.js needs the module as a file. The
bundler plugins find fork calls whose path is static —
`path.join(__dirname, 'worker.js')`, `path.resolve(import.meta.dirname, …)`,
`` `${__dirname}/worker.js` ``, `new URL('./worker.js', import.meta.url)`,
`require.resolve('./worker')`, or a `const` holding one of those — and
bundle each entry for Node (TypeScript and npm dependencies included, Node
built-ins external) with a small bootstrap: into
`node_modules/.tauri-electron/fork/` in development (rebuilt on change) and
`src-tauri/electron-resources/fork/` in a build, shipped as `<resources>/fork/`
by the same `"resources": { "electron-resources/": "" }` mapping as the app
files. A `.js` path also finds a `.ts` source of that name. List entries the
scan cannot see (paths built at runtime) with the plugin option
`fork: ['src/worker.ts']`; `fork: false` turns this off. In the bundled
child, `__dirname` is the app folder of the source file (the project in
development, `<resources>/app/…` in a build), as for `fs` in the main
process. A path that is not a bundled entry runs as it is (app-relative
paths from the app folder).

Limits: `serialization: 'advanced'` is not supported (the parent side has
no V8 serializer), nor sending handles (sockets, servers) with `send()`;
ports go to a utility process, not back from it; native addons (`.node`
files) in a fork entry's dependencies are not bundled. Windows passes no
socket to a child the way Node expects, so there the child connects back
over loopback (a random token proves it is the right one) and the
bootstrap provides `process.send` / `process.parentPort`: written for
Windows, verified on Linux only.

### `os`

Everything `os` has: `hostname`, `homedir`, `tmpdir`, `type`, `release`,
`version`, `machine`, `userInfo`, `cpus` (with `times` on Linux; zeros
elsewhere), `totalmem`, `freemem`, `uptime`, `loadavg`, `networkInterfaces`,
`getPriority` / `setPriority`, and `platform`, `arch`, `EOL`, `endianness`,
`availableParallelism`, `constants` (which need no native code).

### `util`, `stream`, `crypto`, `http`

- `util.inspect` / `util.format` print like Node's; `promisify`,
  `callbackify`, `inherits`, `deprecate`, `debuglog`, `isDeepStrictEqual`,
  `types` are there. `events.EventEmitter` can also be called the pre-class
  way (`EventEmitter.call(this)` with `util.inherits`).
- `stream` is Node's own implementation (readable-stream). Its streams
  carry tauri-electron's `Buffer` and `EventEmitter`.
- `crypto` is JavaScript (the webview's Web Crypto is asynchronous, Node's
  API is not), checked against Node in both directions: what one side
  encrypts, signs or exports, the other decrypts, verifies or imports. So
  data your Electron build wrote (an `electron-store` file with an
  `encryptionKey`, a JWT, an exported key) stays readable. It is slower than
  OpenSSL (tens of MiB/s for AES) and not hardened against timing attacks;
  synchronous RSA key generation takes from a tenth of a second (2048 bits)
  to a few seconds (4096). `X509Certificate`, DSA, and ciphers beyond AES
  and ChaCha20 (3DES, CCM, …) are missing: see
  [API-COVERAGE.md](API-COVERAGE.md#commonjs-and-nodejs-built-ins).
- `http` / `https`: the client side. Like Node, redirects are not followed;
  the request body is sent on `end()`. Connection errors carry a Node `code`,
  but plugin-http does not always say why a connection failed: a refused
  connection can arrive as `ECONNRESET` rather than `ECONNREFUSED`.
  `createServer` is covered under [Sockets](#sockets-net-tls-dgram-dns-http-servers); for
  endpoints only the app's own pages call, `protocol.handle()` needs no port.

### Sockets: `net`, `tls`, `dgram`, `dns`, HTTP servers

Features `node-net` and `node-tls`. Sockets live in Rust (tokio); the main
page holds handles and gets data over a channel.

- `net`: `connect` / `createServer` for TCP and IPC (`path`: a Unix socket,
  or `\\.\pipe\name` on Windows), `setNoDelay`, `setKeepAlive`,
  `setTimeout`, half-open sockets (`allowHalfOpen`). Writes complete when
  Rust has handed the bytes to the kernel, and a paused socket stops
  reading in Rust, so back-pressure works both ways. Errors are Node's
  (`connect ECONNREFUSED 127.0.0.1:9`, `listen EADDRINUSE …`). No
  `net.BlockList`, no `autoSelectFamily` racing.
- `tls`: rustls with Mozilla's root store (what Node bundles) or the `ca`
  you pass; SNI, ALPN, client certificates, `rejectUnauthorized: false`
  (still reporting `authorized` / `authorizationError`). Failures carry
  OpenSSL's codes (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `CERT_HAS_EXPIRED`,
  `ERR_TLS_CERT_ALTNAME_INVALID`). TLS 1.2 and 1.3 only. A
  `checkServerIdentity` option is called after the chain is trusted (for
  pinning, with `fingerprint256`); `tls.checkServerIdentity()` itself only
  passes names rustls already verified, and fails anything else. Not yet:
  upgrading an existing socket (`tls.connect({ socket })`, STARTTLS),
  session resumption, `getPeerCertificate()` details beyond the raw DER and
  fingerprints, `requestCert` without `ca` (client certificates are only
  requested when `ca` is given). `tls.rootCertificates` is empty, so
  `ca: [...tls.rootCertificates, myCA]` trusts `myCA` only.
- `dgram`: bind, send, receive, `connect`, broadcast, multicast
  membership, TTLs and buffer sizes.
- `dns`: `lookup` asks the operating system, like Node (`/etc/hosts`
  included); `resolve*`, `reverse` and `Resolver` query DNS servers
  directly (the system's, or those from `setServers`). `lookupService` is
  not implemented.
- `http.createServer` / `https.createServer`: an HTTP/1.1 server written on
  these sockets: keep-alive, pipelining, chunked bodies both ways,
  `Expect: 100-continue`, `'upgrade'` and `'connect'` (what WebSocket
  servers build on), `closeAllConnections()`. No HTTP/2.
- The HTTP *client* still goes through tauri-plugin-http, so `http.get`
  does not hand out a socket (`req.socket` is null).

### Worker threads

`new Worker(...)` from `worker_threads` starts a Web Worker of the window
that calls it, with the same Node built-ins (synchronous calls reach Rust
from the worker; Tauri commands are relayed by the window, so a worker gets
no more permissions than its window). A webview cannot load a script from a
path at runtime, so the bundler plugins bundle worker scripts ahead of time.
They find the usual forms in files that import `worker_threads`:

```js
new Worker(path.join(__dirname, 'worker.js'))           // also path.resolve, `${__dirname}/…`, __dirname + '…'
new Worker(new URL('./worker.js', import.meta.url))
new Worker(require.resolve('./worker'))
const script = path.join(__dirname, 'workers', 'index.js')
new Worker(script)                                       // a const in the same file
new Worker(__filename)                                   // the same file, with an isMainThread branch
new Worker('…code…', { eval: true })                     // nothing to bundle
```

A `.js` path also finds the `.ts` file next to it. Paths computed at run
time, and workers that dependencies start, need the plugins' `workers`
option (project-relative scripts), for example
`tauriElectron({ workers: ['src/indexer/worker.ts'] })`; an unbundled
script makes the Worker emit an `'error'` (`ERR_MODULE_NOT_FOUND`) that
says so. In development (Vite) every project file works without it.

Differences: no `SharedArrayBuffer`, so no `Atomics.wait` and no
synchronous workers (`synckit`); a worker ends on `process.exit()`,
`terminate()`, an uncaught error, or once nothing it waits for is pending
(timers, ports with listeners, relayed calls, fetch, other workers);
`resourceLimits` are not applied and `stdin: true` is not supported.

### Native modules: `keytar`, `better-sqlite3`, `sqlite3`, `node-pty`

npm packages with native code (`.node` addons) cannot load in a webview.
tauri-electron re-implements four common ones in Rust, and the bundler
plugins (and `require()`) alias them, so `import Database from
'better-sqlite3'` or `require('node-pty')` keeps working without the
package installed. Like the Node built-ins, they answer the main process
and windows created with `nodeIntegration` / `sandbox: false`, and each is
a Cargo feature (`--into` enables the ones your `package.json` depends on;
the template lists them commented out):

```toml
  "keytar",             # keytar: passwords in the OS keychain
  "sqlite",             # better-sqlite3 / sqlite3: SQLite compiled in (needs a C compiler)
  "pty",                # node-pty: pseudo-terminals; runs arbitrary programs
```

| Package | What differs |
| --- | --- |
| `keytar` | Nothing in the API. Entries are stored where keytar stores them (Keychain generic passwords, Windows credentials named `<service>/<account>`, Secret Service items with keytar's attributes), so passwords the Electron build saved are still found. Without a keychain (Linux without a Secret Service) every call rejects, as keytar's does. |
| `better-sqlite3` | Synchronous like the original: each call is a blocking request to Rust (rusqlite). `iterate()` reads all rows before yielding. `db.function()` suits deterministic functions only: SQLite cannot call into the page while it waits, so the statement runs again with the results the page computed, once per distinct argument list. `aggregate`, `table` and `loadExtension` throw. |
| `sqlite3` | The callback API; operations run one after another per database, off the main thread. No `'change'` event, `loadExtension` or `Backup`. |
| `node-pty` | `spawn` throws when the program cannot start (node-pty's Unix child prints the error and exits 1). No `uid` / `gid`, no `open()`. |

Databases and terminals a page opened are closed when the page reloads,
as when a Node process restarts. Forks published under other names
(`@homebridge/node-pty-prebuilt-multiarch`, …) are not aliased
automatically: alias them to `tauri-electron/node-pty` & co. in your
bundler config, if they keep the original's API.

`ws` is aliased too, although it has no native code: bundlers pick its
browser build in a webview, a stub that throws. tauri-electron's version
speaks the WebSocket protocol over its `net` / `tls` sockets (the
`node-net` and `node-tls` features), so `new WebSocket(url, { headers })`
and `new WebSocketServer({ port })` work as in Node, without
permessage-deflate. Without `node-net`, clients use the webview's own
`WebSocket` (no custom headers) and servers are unavailable.

### `process`

`process` is an EventEmitter here too. `process.on('uncaughtException')`
and `process.on('unhandledRejection')` receive the main page's uncaught
errors and rejections from the first listener on; like in Node, a handled
error is then not printed. `'exit'` is emitted by `process.exit()`,
`app.exit()` and `app.quit()`.

`process.stdout` and `process.stderr` write to the app's real standard
output (with the `node-fs` feature; through the console otherwise), so logs
of a packaged app can be read from a terminal as before. `process.kill`
needs `node-child-process`. `process.memoryUsage().rss`, `cpuUsage()` and
`app.getAppMetrics()` describe the app's own (Rust) process: the page's
JavaScript heap lives in a process of the webview engine, so `heapUsed` is
the webview's figure where it has one (WebView2) and 0 elsewhere.

### HTTP requests from the main process

Electron's main process is Node, where no same-origin policy exists. Here
it is a page, so tauri-electron sends the main process's `fetch()` and
`XMLHttpRequest` to http(s) servers through Rust (tauri-plugin-http, the
`net` feature) instead of the webview: no CORS, no preflight, no
`Access-Control-Allow-Origin` needed. That covers `fetch`, and the libraries
that pick their browser transport inside a bundle: axios (`XMLHttpRequest`),
node-fetch, ky, ofetch. `http.request` / `https.get` and `net.fetch` went
through Rust already.

- Requests for the app's own files, custom schemes, `data:` / `blob:` URLs
  and synchronous `XMLHttpRequest`s stay with the webview.
- No cookies are kept between requests, and headers the fetch spec forbids
  (`Cookie`, `Origin`, `Referer`, …) are dropped unless you enable
  plugin-http's `unsafe-headers` feature in your `src-tauri/Cargo.toml`.
- Renderer windows keep the webview's `fetch`, with CORS, as in Electron.
- WebSocket clients and servers: the `ws` package is aliased to
  tauri-electron's implementation on `net` / `tls` (see
  [API-COVERAGE.md](API-COVERAGE.md#commonjs-and-nodejs-built-ins)).

### Everything else

- `require('http2')` / `import repl from 'repl'` & co. do
  not fail the build and do not throw by themselves; every member throws a
  `NotImplementedError` (reason `unsupported`) naming the replacement when
  it is called (`http2.connect is not supported on Tauri …`). Use the
  error messages as a to-do list.
- Replacements: `@tauri-apps/plugin-http` or `net.fetch` (HTTP), Web
  Workers, or a Rust command in `src-tauri/src/lib.rs` invoked with
  `@tauri-apps/api/core`.
- CommonJS dependencies get the module Node would give them:
  `require('assert')` is callable, `require('events')` and `require('stream')`
  are constructors (webpack through wrappers, Vite builds by rewriting
  those `require()` calls).
- Install a Tauri plugin like in any Tauri app (`cargo add`, `.plugin(...)`
  in `lib.rs`, and a permission in `src-tauri/capabilities/` for the
  `electron-main` window). The main window is the only one that needs it.

## 5. Build and ship

```bash
npm run tauri:build
```

produces installers under `src-tauri/target/release/bundle/` (configure them in
`tauri.conf.json` → `bundle`). Code signing, updater keys and app icons follow
the [Tauri distribution guide](https://v2.tauri.app/distribute/).

### Updates

Electron's tutorial (part 6) publishes to GitHub with Forge and updates through
update.electronjs.org, which serves Squirrel feeds. Tauri's updater reads a
`latest.json` instead and only installs artifacts signed with your key:

1. Generate a key: `npx tauri signer generate -w ~/.tauri/app.key`. Put the
   public key in `tauri.conf.json` and turn on updater artifacts:

   ```json
   "bundle": { "createUpdaterArtifacts": true },
   "plugins": { "updater": { "pubkey": "<the .pub file's contents>", "endpoints": [] } }
   ```

2. Add `"updater"` to the features of `tauri-plugin-electron` in
   `src-tauri/Cargo.toml`.
3. Publish with [tauri-action](https://github.com/tauri-apps/tauri-action) in
   GitHub Actions (`TAURI_SIGNING_PRIVATE_KEY` as a secret). It builds the
   installers, signs them and uploads `latest.json` to the release.
4. Keep the tutorial's code:

   ```js
   const { updateElectronApp } = require('update-electron-app')
   updateElectronApp() // repository from package.json, or { repo: 'owner/name' }
   ```

   It checks `https://github.com/<repo>/releases/latest/download/latest.json`
   at start and every `updateInterval`, downloads the update and offers to
   restart. `updateSource: { type: UpdateSourceType.StaticStorage, baseUrl }`
   reads `<baseUrl>/latest.json`. As in Electron it does nothing while the app
   is not packaged.

`autoUpdater.setFeedURL({ url })` takes any Tauri update endpoint (a
`latest.json`, or a server that answers in Tauri's format; `{{target}}`,
`{{arch}}` and `{{current_version}}` are filled in). Without it the endpoints of
`plugins.updater.endpoints` are used.

### Testing

Playwright's `_electron.launch()` and `wdio-electron-service` start Electron
itself, so they cannot drive a Tauri app. Use
[tauri-driver](https://v2.tauri.app/develop/tests/webdriver/) with WebdriverIO
or Selenium instead (Linux and Windows; there is no WebDriver for macOS's
WKWebView):

```bash
cargo install tauri-driver --locked
```

On Linux also install `WebKitWebDriver` (`webkit2gtk-driver` on Debian and
Ubuntu); on Windows, `msedgedriver` matching the installed WebView2. Build the
app (`npm run tauri:build -- --debug --no-bundle`), start `tauri-driver` before
the test session (WebdriverIO's `onPrepare` / `beforeSession` hooks) and point
the capabilities at the binary:

```js
// wdio.conf.js
export const config = {
  hostname: '127.0.0.1',
  port: 4444,
  capabilities: [{ 'tauri:options': { application: './src-tauri/target/debug/my-app' } }],
  // ...
}
```

The main process runs in a hidden window (`electron-main.html`), which is a
window to WebDriver too, and may be the one a session starts in: switch to the app's window first, for example with
`browser.switchWindow(/index\.html/)`. In CI on Linux, run the tests under
`xvfb-run -a` as Electron's testing guide does.

Code that runs in the main process can also be tested inside the app, as
[the kitchen sink](../apps/kitchen-sink) does: its checks run in the app and
print their results, and `npm run kitchen-sink:smoke` runs them under
`xvfb-run`.

## 6. Reading errors

Every failure tauri-electron produces says what kind it is, so you can tell
whether to change your code, enable a feature, or stop looking:

| You see | It means | Do |
| --- | --- | --- |
| `X is not implemented by tauri-electron yet` (`NotImplementedError`, `reason: 'unimplemented'`) | Tauri could support it; nobody wrote it yet. | Work around it, or contribute it. [API-COVERAGE.md](API-COVERAGE.md) lists these as ❌. |
| `X is not supported on Tauri (no equivalent …)` (`reason: 'unsupported'`) | No Tauri / WebKit / WebView2 counterpart (Node built-ins, Chromium-only features, Electron's view hierarchy). Not planned. | Use the hint in the message (a Tauri plugin, a Rust command). Listed as 🚫. |
| `X is disabled: a Cargo feature of tauri-plugin-electron is off` (`reason: 'feature'`) | The official Tauri plugin behind the API is not compiled in. | Add the feature to `tauri-plugin-electron` in `src-tauri/Cargo.toml` ([list](../crates/tauri-plugin-electron/README.md#features)). |
| `X is unavailable: tauri-plugin-electron is not registered` (`reason: 'plugin'`) | `lib.rs` does not call `tauri_plugin_electron::Builder::new().install(...)`. | Copy `lib.rs` from the template. |
| `X is denied by Tauri's capability model` (`reason: 'permission'`) | Tauri refused the underlying command. Almost always a main-process API called from a renderer page. | Move the call to the main process, or add a capability file in `src-tauri/capabilities/` for that window. |
| `[tauri-electron] X is a no-op …` (console warning, once) | Accepted so startup code keeps running; no native effect (⚪ in API-COVERAGE). | Nothing, unless you relied on the effect. |
| `[tauri-electron] … failed: …` (console error) | A Tauri call behind a fire-and-forget Electron API rejected. The message is translated when it is a permission or feature problem. | Read the translated message. |
| `plugin X not found` in a stack trace | Same as `reason: 'feature'`, seen raw. | Enable the feature. |
| `Failed to resolve module specifier "fs"` in the browser console | A Node built-in imported from a page the Vite plugin did not process (e.g. a `<script>` tag loaded from outside the project). | Let Vite bundle the file, or drop the import. |
| `Module not found: Can't resolve 'x'` from webpack / rspack | A dependency your Electron build left to Node (`externals`, a native module). | Remove it from `externals` in the Tauri config so it is bundled, or replace the native module (`keytar`, `better-sqlite3`, `sqlite3` and `node-pty` are aliased to Rust versions: enable their feature). |

Everything Electron accepts but behaves differently here is marked 🟡 in
[API-COVERAGE.md](API-COVERAGE.md), with the difference spelled out. The
[kitchen sink](../apps/kitchen-sink) runs the same checks on Tauri and on
real Electron if you want to compare a behaviour yourself.

## 7. Keeping up to date

Both dependencies track `main` unless pinned:

```bash
npm update tauri-electron
```

```bash
cargo update -p tauri-plugin-electron --manifest-path src-tauri/Cargo.toml
```

To pin, use the same ref on both sides: `"tauri-electron": "github:AJayClauGermany/tauri-as-electron#v0.1.0"`
and `tauri-plugin-electron = { git = "…", tag = "v0.1.0" }` (the scaffolder's
`--ref` does this). The JavaScript and Rust halves talk over a small internal
protocol, so keep them at the same commit.
