# Roadmap: what to build next

A ranked checklist for the next work sessions, built from the
[survey of 30 open-source Electron apps](APP-SURVEY.md). Order follows
**apps unblocked ÷ effort**: wave A first (small items that unlock the
helper packages most apps load at startup), then wave B (one session each,
broad reach), then wave C (structural, several sessions each), then wave D
(the long tail: what was left after C, and the main process's environment),
then wave E (what Electron's own tutorials, fiddles and starter templates
rely on). Tick items
off here when they land, and update [API-COVERAGE.md](API-COVERAGE.md) and
the kitchen sink in the same change.

**Apps** is how many of the 30 surveyed apps use the API (see the survey for
names). **Effort**: S = part of a session, M = about one session, L =
several sessions or depends on unstable Tauri features. The Tauri building
block was checked against tauri 2.12 / wry 0.57 (the versions in
`Cargo.lock`).

## Wave A: quick wins

- [x] **A1. `fs` file descriptors.** `open`, `close`, `read`, `write`,
  `fstat`, `fsync`, `fdatasync`, `ftruncate` (sync, callback and
  `fs.promises` `FileHandle`). A descriptor table in `node_fs.rs`.
  *Apps 11 directly; also unblocks `electron-store` (9 apps: `conf` →
  `atomically` opens, writes and fsyncs a temp file), `write-file-atomic`
  and `electron-log`'s tail read (14).* Effort S–M.
  *Done: numbers from 3 up in a process-wide table in `node_fs.rs`; 1 and 2 write to stdout / stderr.*
- [x] **A2. `fs.createReadStream` / `createWriteStream`** on top of A1 and
  readable-stream (`start` / `end`, `highWaterMark`, `fd` option).
  *Apps 21; `electron-updater` and `builder-util-runtime` need them.*
  Effort S after A1.
  *Done: readable-stream `ReadStream` / `WriteStream`, also from a `FileHandle`.*
- [x] **A3. `screen.getCursorScreenPoint()` synchronous.** Answer over the
  synchronous bridge from `Window::cursor_position` instead of returning a
  Promise. *Apps 5 call it synchronously (VS Code's window placement,
  Tabby, MarkText, SiYuan).* Effort S.
  *Done.*
- [x] **A4. Menu-bar visibility.** `setMenuBarVisibility`,
  `isMenuBarVisible`, `autoHideMenuBar` / `setAutoHideMenuBar` through
  `Window::hide_menu` / `show_menu` / `is_menu_visible`; with auto-hide,
  Alt shows the bar (renderer bootstrap). *Apps 14.* Effort S.
  *Done (Windows and Linux; macOS has no per-window menu bar, as in Electron).*
- [x] **A5. `nativeImage` editing and disk paths.** `resize`, `crop`,
  `createThumbnailFromPath` with `OffscreenCanvas`; `createFromPath` for
  absolute paths read through the `node-fs` bridge (today only files
  bundled with the app). *Apps 11 resize / crop, 14 `createFromPath`.*
  Effort S.
  *Done with a JavaScript PNG codec (fflate), so `resize` / `crop` stay synchronous for PNGs; other formats decode through `createImageBitmap` / `OffscreenCanvas` when used.*
- [x] **A6. `session.cookies`.** `get` / `set` / `remove` / `flushStore`
  and the `changed` event (emitted for our own changes) through
  `Webview::cookies_for_url` / `cookies` / `set_cookie` / `delete_cookie`.
  *Apps 8 (Bruno, Mattermost, Wire, Joplin, Insomnia, FreeTube, SiYuan,
  Bitwarden).* Effort S.
  *Done; `hostOnly` is not reported (the `cookie` crate drops the leading dot).*
- [x] **A7. File-backed protocols.** `net.fetch('file://…')` reads through
  the `node-fs` bridge and returns a `Response` (with a MIME type from the
  extension); `protocol.registerFileProtocol` / `registerBufferProtocol` /
  `registerStringProtocol` callback forms become `handle()` adapters. This
  is the usual body of a `protocol.handle` handler. *Apps 10 serve files
  this way (Element's `vector://`, VS Code's `vscode-file://`, Signal,
  Mattermost, Upscayl, ...).* Effort S–M.
  *Done.*
- [x] **A8. Synchronous clipboard for Electron < 45.** Electron 45 made
  `clipboard.readText` & co. async; apps pinned to older versions call them
  synchronously. When the app's `electron` dependency is below 45 (the
  bundler plugin reads `package.json`), serve `readText`, `readHTML`,
  `readImage`, `availableFormats` and `has` over the synchronous bridge.
  Add `readHTML` (a Rust command; `plugin-clipboard-manager` reads only
  text and images). *Apps 3 (Joplin, Insomnia, Tabby); `readHTML` 2.*
  Effort S.
  *Done (`electron` major version in `__TAURI_ELECTRON_APP__`; reads with arboard).*
- [x] **A9. `powerSaveBlocker` with an OS assertion** (for example the
  `keepawake` crate: IOPMAssertion, `SetThreadExecutionState`, logind
  inhibitors) instead of a Screen Wake Lock that only holds while a window
  is visible. *Apps 6.* Effort S.
  *Done: feature `power-save-blocker`, on by default; the wake lock remains the fallback.*
- [x] **A10. `electron-log` renderer preload.** Inject scripts registered
  with `session.registerPreloadScript` / `setPreloads` when the bundler can
  resolve them at build time (`electron-log`, `@sentry/electron`).
  *Apps 14 + 8.* Effort S–M.
  *Done: the bundler plugins put electron-log's and @sentry/electron's preloads in every renderer page when the app depends on them (option `sessionPreloads` for others); other registered paths warn. @sentry/electron still needs its `sentry-ipc` scheme declared in Rust.*

## Wave B: one session each, broad reach

- [x] **B1. Node built-ins in renderers.** Windows created with
  `nodeIntegration: true` (or `contextIsolation: false`) and preloads with
  `sandbox: false` get the main page's Node layer (`fs`, `os`,
  `child_process`, `net`, ...) and a global `require`. Needs: the bridge's
  caller check (`node_refusal`) to accept those windows, a capability
  granted per window at creation, and the bundler to treat those pages
  like the main page. *Apps 12 open their main window this way (GitHub
  Desktop, Hyper, Tabby, Joplin, Ferdium, Rocket.Chat, Heroic, Bruno,
  Etcher, SiYuan, Upscayl, Insomnia's worker window); 4 more use Node in
  preloads (Signal, Beekeeper, Logseq, Insomnia). The highest-leverage item
  here.* Effort M.
  *Done: `set_window_config` (main window only) records the grant and adds an `electron-node-<label>` capability; `node_refusal` accepts granted windows showing the app's page. The bundler plugins load `tauri-electron/renderer-node` before the preloads (`rendererNode`, default `'auto'`), which installs the Node layer only in granted windows. Electron < 20's unsandboxed default is honoured. Not in workers; no `module` global in pages.*
- [x] **B2. `electron-updater` shim.** Alias `electron-updater` (like
  `electron`) to a module on `tauri-plugin-updater` that exposes its
  `autoUpdater`: `checkForUpdates`, `checkForUpdatesAndNotify`,
  `downloadUpdate`, `quitAndInstall`, `autoDownload`,
  `autoInstallOnAppQuit`, `logger`, `channel`, and the events
  (`checking-for-update`, `update-available`, `update-not-available`,
  `download-progress`, `update-downloaded`, `error`). The feed stays in
  `tauri.conf.json`; `setFeedURL` is recorded. *Apps 19, the most-used
  helper package.* Effort M.
  *Done: `tauri-electron/electron-updater`, aliased by both bundler plugins; Tauri's update format and endpoints (channel and feed URL go to the endpoint as headers), cancelling stops waiting, not the transfer.*
- [x] **B3. `safeStorage` with a real key.** A random key kept in the OS
  keychain (`keyring` crate: Keychain, Credential Manager, Secret Service),
  AES-256-GCM in Rust, `encryptString` / `decryptString` synchronous over
  the bridge plus the async variants, `getSelectedStorageBackend`
  reporting `gnome_libsecret` / `kwallet*` / `basic_text`,
  `setUsePlainTextEncryption`. Ciphertext is not compatible with
  Electron's. *Apps 12 (Signal, Element, Mattermost, Bruno, Joplin, Wire,
  VS Code, ...).* The same crate backs a `keytar` shim (C5). Effort M.
  *Done: feature `safe-storage`, on by default; the key is read on a worker thread (at most 10 s); `getSelectedStorageBackend` reports `gnome_libsecret` for any Secret Service (KWallet included), never `kwallet*`. Linux verified (no Secret Service: `basic_text`, plain-text mode); macOS / Windows keychains compile-checked only.*
- [x] **B4. `fs.watch` / `fs.watchFile` / `fs.promises.watch`** on the
  `notify` crate, events over a Channel; then check chokidar (v3 and v4)
  on top. *Apps 17 watch files; chokidar is a dependency of 9.* Effort M.
  *Done: the watcher is created synchronously over the bridge and its events kept until the Channel attaches, so nothing after `fs.watch()` is missed; `fs.watchFile` polls with `stat`. chokidar 3 and 4 pass the kitchen sink (add / change / unlink / addDir) on Linux; `process.versions.node` (`22.0.0`) was added for readdirp 3.*
- [x] **B5. `@electron/remote` shim.** Alias `@electron/remote` (and
  `/main`, `/renderer`) to renderer-side proxies over the synchronous
  bridge for the subset apps use: `getCurrentWindow`,
  `getCurrentWebContents`, `app`, `dialog`, `shell`, `Menu` / `MenuItem`
  (`popup`), `BrowserWindow`, `screen`, `nativeTheme`, `getGlobal`;
  `initialize` / `enable` on the main side. Callbacks and returned objects
  become remote references. *Apps 10.* Most of them also need B1.
  Effort M–L.
  *Done: `tauri-electron/remote` (`/main`, `/renderer`), aliased by both bundler plugins and `require()`. Synchronous requests over `sendSync`; per-page reference tables with release on garbage collection; callbacks async, promises resolved in the renderer, errors rethrown. No `instanceof` against remote classes, no key enumeration of proxies.*
- [x] **B6. Downloads.** `session.on('will-download')`, `DownloadItem`
  (`setSavePath`, `getFilename`, `getURL`, `getTotalBytes`,
  `getReceivedBytes`, `cancel`, `updated`, `done`),
  `webContents.downloadURL`, `session.downloadURL`, so `electron-dl` works.
  Tauri's `on_download` hook exists only on the webview builder, so
  windows have to be created from Rust (a plugin command) instead of
  JavaScript `WebviewWindow`; that also enables B7 per window and B12.
  Progress is coarse (Tauri reports requested and finished). *Apps 8,
  plus `electron-dl` in 6.* Effort M.
  *Done: windows are created by a plugin command (`create_window`, Rust's `WebviewWindowBuilder` from the same `WindowConfig` as JavaScript's); every download goes to a temporary file that the main process moves to the save path when it is complete, so `setSavePath` works although the Rust hook decides synchronously (a save dialog asks without one). Linux uses WebKitGTK's download signals directly (sizes, progress, cancel); Windows / macOS use `on_download` (no total size, `cancel()` discards the file after the transfer). `downloadURL` is a reqwest transfer with the window's cookies (`net` feature): sizes, pause, resume, cancel. Not verified on Windows / macOS.*
- [x] **B7. Permission handlers applied.** `setPermissionRequestHandler` /
  `setPermissionCheckHandler` through Tauri's `on_permission_request`
  (camera, microphone, geolocation, notifications; per platform as wry
  supports them). The Rust hook is synchronous, so answer from decisions
  the main page pushed ahead (or block on a bridge round trip, off the
  main thread). *Apps 14.* Effort M.
  *Done for `setPermissionRequestHandler`: Linux answers asynchronously from the handler's callback (WebKitGTK `permission-request`); Windows / macOS answer from earlier decisions per window, origin and permission (the first request gets the platform default while the handler runs). No handler: granted, as in Electron. `setPermissionCheckHandler` stays stored (no hook for permission checks). Not verified on Windows / macOS.*
- [x] **B8. Window controls for `titleBarOverlay`.** On Windows and Linux,
  `titleBarStyle: 'hidden'` + `titleBarOverlay` gives Electron apps native
  minimize / maximize / close buttons; here frameless windows have none.
  Draw them in the renderer bootstrap (colour, symbol colour and height
  from the options; `setTitleBarOverlay` updates them) and keep
  `navigator.windowControlsOverlay` geometry consistent. *Apps 8 (VS Code,
  SiYuan, Zettlr, Heroic, Trilium, Tabby, Mattermost, Super
  Productivity).* Effort M.
  *Done: buttons in a shadow root, maximize icon follows the window; `navigator.windowControlsOverlay` and `--titlebar-area-*` custom properties (WebKit has no `env(titlebar-area-*)`).*
- [x] **B9. `Notification` click and actions on desktop.** `click`,
  `action`, `close`, `reply` need a backend that reports activation
  (notify-rust actions on Linux, toast activation on Windows,
  UNUserNotificationCenter on macOS); `plugin-notification` does not on
  desktop. *Apps 7 (Signal, VS Code, Mattermost, Heroic, Zettlr, SiYuan,
  Bitwarden).* Effort M–L.
  *Done: shown from Rust through tauri-plugin-notification 2.8's desktop action tracking (its `on_action` handler forwards to the main process): `click` and `action` on Linux, Windows and macOS, `close` on Linux. `reply` is not emitted (no desktop backend reports inline replies); Windows reports clicks only while the toast is on screen.*
- [x] **B10. Custom schemes without editing Rust.** The bundler plugins
  collect scheme names from `protocol.registerSchemesAsPrivileged` and
  `protocol.handle` calls and write them where
  `tauri_plugin_electron::Builder` reads them (a generated file or the
  plugin's section of `tauri.conf.json`). Covers schemes that libraries
  add on their own (`@sentry/electron`'s `sentry-ipc`). *Apps 15.*
  Effort S–M.
  *Done: `src-tauri/electron-schemes.json`, passed on by the app's build.rs to `Builder::protocols(bundled_schemes!())` (template and kitchen sink); found by scanning the app's source, so schemes built from variables need the `schemes` option.*
- [x] **B11. `powerMonitor` system events.** `suspend`, `resume`,
  `lock-screen`, `unlock-screen`, `shutdown`, plus
  `getSystemIdleTime` / `getSystemIdleState` (logind and the screensaver
  D-Bus API on Linux, `NSWorkspace` notifications and `CGEventSource` on
  macOS, `WM_POWERBROADCAST` / WTS and `GetLastInputInfo` on Windows).
  *Apps 8 events, 5 idle time.* Effort M.
  *Done for Linux (logind and screen-saver signals over D-Bus, feature `power-monitor`) and idle time everywhere (Mutter / ScreenSaver, `CGEventSource`, `GetLastInputInfo`). macOS and Windows events are still open (they need a native window or run-loop observer); `resume` falls back to the timer heuristic there.*
- [x] **B12. `dialog.showMessageBox` beyond three buttons.**
  `checkboxLabel` / `checkboxChecked`, more than three buttons, `defaultId`,
  `cancelId`: fall back to a small modal `BrowserWindow` when the native
  dialog cannot express the options. *Apps 8 use `checkboxLabel`.*
  Effort M.
  *Done: a window served by the bridge scheme (no IPC permission), parented and disabling its parent; also for `showMessageBoxSync` (blocks on the bridge). The native dialog stays for three buttons or fewer without a checkbox.*
- [x] **B13. `session.setProxy` / `app.setProxy`** through
  `proxy_url` when windows are created (with B6's Rust-side creation);
  `resolveProxy` then reports the configured proxy. *Apps 4.* Effort S
  after B6.
  *Done: one http:// or socks5:// proxy from `proxyRules` (`proxyUrl` at window creation) for windows created afterwards and `net.fetch` / `session.fetch`; `resolveProxy` reports it. No PAC / auto-detect / bypass rules; macOS needs the new `macos-proxy` feature (macOS 14+). On Linux the default session and `persist:` partitions share one WebKit data store, hence one proxy.*

## Wave C: structural, several sessions each

- [x] **C1. `<webview>` and `WebContentsView` / `BrowserView`** on Tauri
  child webviews (`Window::add_child`, behind tauri's `unstable` feature):
  a `<webview>` custom element that keeps a child webview positioned over
  its box, a `webContents` for each child (IPC, `executeJavaScript`,
  navigation events, `will-attach-webview` / `did-attach-webview`,
  `partition`), and `BaseWindow.contentView.addChildView`. *Apps 13 use
  `<webview>` (the core of Ferdium, Zulip, Wire, Rocket.Chat,
  Responsively) and 6 use views (the core of Mattermost). One feature
  behind five chat apps.* Effort L.
  *Done (Linux verified; Windows / macOS compile-checked only): feature `child-webviews`, opt-in because it turns on Tauri's `unstable` (every window then uses Tauri's multi-webview mode). `View`, `WebContentsView`, `BrowserView`, `contentView` / `setContentView`, `setBrowserView` & co. are child webviews with a full webContents each (IPC, `executeJavaScript`, navigation events, partitions, downloads, permissions, `fromId` / `getAllWebContents`), created when a view joins a window's tree; Linux lays them in a `GtkOverlay` over the window's webview, as WebKitGTK multi-webview windows ignore bounds. `<webview>` (with `webviewTag`): an element upgraded by hand (`webview` is not a valid custom element name) whose guest the main process attaches (`will-attach-webview` with Electron's webPreferences rules, `did-attach-webview`) and the page keeps over the element's box through the bridge; methods, events, `ipc-message` from `sendToHost`. Remote pages are driven from Rust (`executeJavaScript` with JSON results, `reload`, history). Limits: views are native webviews over the page (page content cannot cover them, scrolling containers do not clip them, the embedder's zoom is ignored); stacking order changes apply on Linux only; `preload` attributes are ignored; remote guests get the preload and IPC only on trusted origins (C6, applied to views as to windows), so Ferdium's recipes, which run on any service's site, still lack them; no `did-fail-load` for network errors.*
- [x] **C2. `worker_threads`** on Web Workers that load the Node layer
  (`Worker`, `parentPort`, `workerData`, `MessageChannel`, `isMainThread`).
  Needs the bridge to accept workers. *Apps 8.* Effort L.
  *Done: a worker is a dedicated Web Worker of its window (main process or a nodeIntegration window) running one worker bundle per app (`bundler/worker-entry.js`): a dependency-free bootstrap receives the window's init message (`workerData`, env, argv, environment data, transferred ports), then the Node layer and the script load as lazy chunks. The bridge needed no change: WebKitGTK attributes a worker's synchronous requests to its window, so Rust's checks apply as for the window (a sandboxed window's worker gets 403); Tauri commands and their Channels are relayed by the window. The bundler plugins bundle the scripts found in `new Worker(...)` calls (static `__dirname` / `import.meta.url` / `require.resolve` paths) plus option `workers`; `eval: true` works. Node's `MessagePort` semantics, `process.exit`, uncaught errors, and an automatic exit once nothing tracked is pending. No SharedArrayBuffer / `Atomics.wait`, `resourceLimits` or `stdin`. Verified on Linux; Windows / macOS routing of worker requests unverified.*
- [x] **C3. `utilityProcess.fork` and `child_process.fork`.** A Node
  sidecar (bundled runtime via `plugin-shell`), `MessagePortMain` bridged
  over stdio, `'ipc'` stdio for `fork`. *Apps 5 + 5 (VS Code, AFFiNE,
  Trilium, Beekeeper, Insomnia, Joplin, Logseq).* Effort L.
  *Done: the child is a real Node.js started through `child_process`'s spawn path (`node-child-process` feature) rather than `plugin-shell`, whose sidecar API cannot hand a child a socket: the `execPath` option, `$TAURI_ELECTRON_NODE`, a `<crate>-node` / `node` sidecar next to the executable (`bundle.externalBin`; `npx github:AJayClauGermany/tauri-as-electron --node-sidecar` sets it up) or, in debug builds, `node` on PATH. `child_process.fork` (also `spawn` with `'ipc'`, and `spawn(process.execPath)` with `ELECTRON_RUN_AS_NODE`) gets Node's own channel (`NODE_CHANNEL_FD` on a socketpair, `json` serialization); `utilityProcess` gets `process.parentPort` and `MessagePortMain`s (relayed by the main process, so main- and renderer-held ports both work) from a bootstrap loaded with `--require`, over a socket of the same kind. The bundler plugins find fork entries with static paths (option `fork` for others), bundle them for Node with `electron` mapped to a child module (`net`) and ship them in `<resources>/fork`. Not supported: `serialization: 'advanced'`, handles over `send()`, ports from the child back to the main process, native addons in bundled entries. Windows connects the child back over loopback TCP with a token (written, tested on Linux only); macOS not verified.*
- [x] **C4. `vm`** contexts on iframe realms (feasibility verified in
  [NODE-COMPAT-PLAN.md](NODE-COMPAT-PLAN.md)): `runInNewContext`,
  `createContext`, `Script`. *Apps 10.* Effort M–L.
  *Done: each context is a hidden same-origin iframe; the object's properties are live accessors on its global and created globals are copied back after each run; top-level `let` / `const` / `class` persist between runs like a Script's. `Script`, `runInThisContext`, `compileFunction` (`contextExtensions`, `parsingContext`), `isContext`, `DONT_CONTEXTIFY`. `timeout` / `breakOnSigint` are ignored (synchronous code cannot be interrupted), contexts also have the browser's globals, no contexts in worker threads, needs `'unsafe-eval'` under a CSP; vm modules unsupported.*
- [x] **C5. Shims for common native modules** through the bundler's
  module aliases: `keytar` (on B3's keyring code; 6 apps), `better-sqlite3`
  / `sqlite3` (rusqlite; 5 apps), `node-pty` (portable-pty; 4 apps:
  Hyper, Tabby, VS Code, Bruno). Each M–L; `keytar` is S once B3 exists.
  *Done: `tauri-electron/keytar`, `/better-sqlite3`, `/sqlite3`, `/node-pty`, aliased by both bundler plugins and `require()`, each behind an opt-in Cargo feature (`keytar`, `sqlite`, `pty`; listed commented out by the template, enabled by `--into` for the app's dependencies), for the main process and `nodeIntegration` windows. keytar stores entries where keytar does (Keychain generic passwords, Windows credentials `<service>/<account>`, Secret Service items with keytar's attributes, read through dbus-secret-service), so existing ones are found; `findCredentials` searches the keychain on each platform; without a Secret Service it rejects like keytar. better-sqlite3 is synchronous over the bridge on a rusqlite handle table (statements re-run through the statement cache, `iterate()` reads all rows first); `db.function()` is answered from a memo between runs of the statement (deterministic functions only), `aggregate` / `table` / `loadExtension` throw. sqlite3's callback API runs on the same table through a command, one operation at a time per database (no `'change'` event). node-pty spawns over the bridge (`pid` at once) and streams over a Channel; spawn failures throw. Databases and terminals close with the page that opened them. Verified on Linux (keytar only without a Secret Service); keytar and pty compile-checked for Windows, keytar for macOS (SQLite's C build was not cross-compiled).*
- [x] **C6. IPC and preloads for local-server pages.** Apps that start a
  server and load `http://127.0.0.1:<port>` in their main window (SiYuan's
  kernel) get no IPC today ("remote pages have no IPC"). Allow an
  app-declared list of origins to receive the preload and the renderer
  capability. Effort M.
  *Done: `plugins.electron.trustedOrigins` in tauri.conf.json (or `Builder::trusted_origin`), checked at startup: `http` and `*` ports on loopback hosts only, `https` on any host; `node: true` (loopback only) keeps a `nodeIntegration` window's Node built-ins there. The bundler plugins build the renderer modules and preloads as one classic script (`trustedOrigins` / `trustedPreload` options), which every window runs as an initialization script on those origins only, checked on every page load; Tauri grants them the renderer capability (`remote.urls`) and the synchronous bridge now answers only the app's own pages, its custom schemes and the trusted origins. The app's `src-tauri/Cargo.toml` needs `serde_json` once tauri.conf.json has a `plugins` section. Main frame only; Linux verified (Windows / macOS initialization scripts unverified); rspack development builds keep `eval` source maps in the script.*
- [ ] **C7. `session.webRequest` applied.** Header and request rewriting
  for http(s) has no hook on WKWebView or WebKitGTK; WebView2 has
  `WebResourceRequested`. Options: Windows-only support, or rewriting only
  for custom schemes and `net.fetch`. Mostly used to relax CSP / CORS or
  set headers for remote pages. *Apps 18 (FreeTube depends on it to talk
  to YouTube).* Effort L, partial at best.
  *Partly done: listeners apply wherever tauri-electron sees the request. `net.fetch` / `net.request` / `session.fetch`: every event (cancel, redirect, request and response header and `statusLine` rewrites; redirects are followed in JavaScript so onBeforeRedirect fires and each hop goes through onBeforeRequest; onCompleted when the body has been read). `protocol.handle()` schemes: every event around the handler (a redirect is served in place, a cancelled request gets an empty 403). http(s) requests of pages: Windows holds them in WebView2's `WebResourceRequested` (cancel, redirect, request headers; onResponseStarted / onCompleted reported; onHeadersReceived cannot apply); Linux only reports them (onSendHeaders, onBeforeRedirect, onResponseStarted, onCompleted, onErrorOccurred: WebKitGTK cannot change a request from the UI process); macOS reports nothing. A listener that could change a request is only called where its answer applies. So FreeTube's header rewrites of page requests work on Windows only (not verified there).*
- [x] **C8. `printToPDF` and `capturePage`** per platform through
  `with_webview` (WKWebView `createPDF` / `takeSnapshot`, WebView2
  `PrintToPdf` / `CapturePreview`, WebKitGTK print operation to a file /
  `get_snapshot`). *Apps 7 and 5 (draw.io, Joplin, Zettlr, MarkText,
  SiYuan export PDFs).* Effort M–L.
  *Done: `print_to_pdf` / `capture_page` commands (`src/capture.rs`), started on the main thread and finished in the webview's completion callback. Linux: a WebKitGTK print operation without a dialog to GTK's "Print to File" printer (paper size, `landscape`, margins, `scale`, `pageRanges`, `printBackground`) and a snapshot of the visible page (empty for a hidden window); Windows: `PrintToPdf` with `ICoreWebView2PrintSettings` (every option; `displayHeaderFooter` prints WebView2's own header and footer) and `CapturePreview`; macOS: `createPDF`, one page as tall as the content (no paper size, margins, orientation, scale or page ranges), and `takeSnapshot`. `headerTemplate` / `footerTemplate`, `preferCSSPageSize`, tagged PDFs and outlines are ignored (warned once); Electron < 21's microns, `marginsType` and `{ from, to }` page ranges are accepted. No new crates (the gtk, cairo, png, webview2-com, windows and objc2 versions Tauri already builds). Linux verified; Windows / macOS compile-checked only.*
- [x] **C9. Screen capture.** `desktopCapturer.getSources` and
  `setDisplayMediaRequestHandler` for screen sharing; depends on each
  webview's `getDisplayMedia` support. *Apps 8 (the chat apps).* Effort L.
  *Done, with the webviews' limits: `getSources` (feature `desktop-capturer`, on by default; `src/desktop_capturer.rs`) lists screens and windows with thumbnails and window icons through X11 on Linux (x11rb; under Wayland screens only, without thumbnails), GDI on Windows and CoreGraphics on macOS (no window icons). No webview lets the app pick the captured source: `getUserMedia({ chromeMediaSource: 'desktop' })` becomes `getDisplayMedia()` in app pages, so the webview's picker appears (the desktop portal with PipeWire on Linux, WebView2's on Windows, the system's on macOS), and that request is answered by the permission request handler (`'media'`). A page's `getDisplayMedia()` calls `setDisplayMediaRequestHandler` (Linux: WebKitGTK's display-device permission request; Windows: WebView2 `ScreenCaptureStarting` where the runtime has it, else WebView2 asks the user itself); without a handler it is denied, as in Electron; `callback({ video })` grants, the named source is not applied, `useSystemPicker` grants without the handler. macOS reports no screen-capture request (WebKit asks the user itself). BrowserWindows on Linux now have WebKitGTK's media-stream and WebRTC settings on (getUserMedia, getDisplayMedia, RTCPeerConnection), like every Electron page. `getMediaSourceId` stays unsupported; xcap was not used (it needs libpipewire to build). Linux verified with WebKit's mock capture devices (`TAURI_ELECTRON_MOCK_CAPTURE=1`, set by the smoke); a real capture needs a desktop portal. Windows / macOS compile-checked only.*
- [x] **C10. TLS and auth events.** `certificate-error`,
  `setCertificateVerifyProc`, `select-client-certificate`, `login`
  (WebView2 `ServerCertificateErrorDetected` / `BasicAuthenticationRequested`,
  WebKitGTK `load-failed-with-tls-errors` / `authenticate`; WKWebView's
  navigation delegate belongs to wry). Mostly used to accept self-signed
  servers. *Apps 12 and 7.* Effort L.
  *Done for Linux and Windows: `certificate-error` (webContents, then app; the session's `setCertificateVerifyProc` is asked first, but only about certificates the webview rejected), `login` (webContents, then app; cancelled without `preventDefault()`, as in Electron) and `select-client-certificate` (Windows only; the first certificate without `preventDefault()`). Linux: WebKitGTK `load-failed-with-tls-errors` (main frames; a trusted certificate is allowed for its host and the page loaded again) and `authenticate` (Basic, Digest, NTLM, Negotiate); Windows: WebView2 `ServerCertificateErrorDetected`, `BasicAuthenticationRequested`, `ClientCertificateRequested` (not verified). An untrusted certificate fails the load with `did-fail-load` (-202 & co.) and `loadURL()` rejects. macOS emits none of them (wry owns the WKNavigationDelegate). `net.request` emits `login` for Basic challenges; `net.fetch` does not consult `setCertificateVerifyProc`.*

## Wave D: the long tail

After wave C every surveyed API exists; what was left were members that did
nothing, Node functions that threw, and the main process's environment
(`process`, `fetch`). Ranked the same way: how often ordinary main-process
code runs into it, over the work.

- [x] **D1. `process` as Node has it.** An EventEmitter
  (`'uncaughtException'`, `'unhandledRejection'`, `'exit'`, `'warning'`),
  `stdout` / `stderr` / `stdin`, `kill`, `chdir`, `umask`, user ids,
  `memoryUsage` / `cpuUsage` / `resourceUsage`, and real numbers behind
  `app.getAppMetrics` and `process.getProcessMemoryInfo`. *Every app:
  `process.stdout.write` used to throw, error handlers never ran.* Effort S–M.
  *Done: `node/process/<op>` on the bridge (`node_process.rs`, no feature;
  `kill` needs `node-child-process`). The figures are the app's own process
  (the webview engine's processes hold the JavaScript heap); zeros on Windows.*
- [x] **D2. `fetch` and `XMLHttpRequest` without CORS in the main process.**
  Node's `fetch` reaches any server; the main page's did not, and bundlers
  give axios (9 apps), node-fetch (6) and got their browser transports.
  *Done: http(s) requests to other origins go through plugin-http
  (`src/main/global-fetch.js`); the app's own files, custom schemes and
  synchronous requests stay with the webview. Renderers keep CORS, as in
  Electron.*
- [x] **D3. `crypto`: ciphers, keys, signatures.** `createCipheriv`,
  `KeyObject`, `createSign` / `sign`, `publicEncrypt`, `generateKeyPair`,
  `createECDH`, `createDiffieHellman`. *Apps 19 import `crypto`;
  `electron-store`'s `encryptionKey` and every JWT library need these.*
  Effort M–L.
  *Done in JavaScript (@noble/ciphers, @noble/curves, RSA and DH on BigInt),
  synchronous, interoperable with Node in both directions. Not constant-time;
  no `X509Certificate`, DSA, 3DES, CCM. `Buffer` now decodes invalid UTF-8
  like Node and has `'base64url'` (conf derives its key from
  `iv.toString()`).*
- [x] **D4. Node's long tail.** `fs.cp`, `opendir`, `glob`, `readv` /
  `writev`; `v8`, `cluster`, `inspector` as small modules instead of
  throwing stubs; `util.parseArgs`, `MIMEType`, `events`, `url`, `path`,
  `stream`, `assert` fillers. Effort M.
  *Done. `EventEmitter#once` now registers through `on()` as Node's does: a
  stream did not start flowing on `once('data')` before. `v8.serialize`
  uses its own format. The rest came with wave E: `link`, `chown` /
  `lchown` / `fchown` (no-ops on Windows, as in libuv), `fchmod`,
  `futimes`, `lutimes`, `statfs` and the FileHandle's `chmod` / `chown` /
  `utimes`. `lchmod` stays absent (macOS-only in Node).*
- [x] **D5. Brotli in `zlib`.** The `brotli` crate Tauri compresses assets
  with, over the synchronous bridge. Effort S.
  *Done (`node_zlib.rs`, no feature); streams produce their output at the end.*
- [x] **D6. `before-input-event` that can be prevented.** *Apps 11.*
  Effort S.
  *Done: the renderer bootstrap asks the main process synchronously before
  the page's handlers run, while a listener is registered.*
- [x] **D7. `did-fail-load` for failed loads.** *Apps 8.* Effort S–M.
  *Done for Linux (WebKitGTK `load-failed`) and Windows (WebView2
  `NavigationCompleted`, not verified): Chromium's error codes, `loadURL()`
  rejects. Not on macOS (wry owns the navigation delegate).*
- [x] **D8. Events from the page and the window.** `page-favicon-updated`
  (3), `update-target-url`, `media-started-playing` / `media-paused` /
  `audio-state-changed`, `enter/leave-html-full-screen`,
  `did-frame-finish-load` (3), `did-frame-navigate`, `resized` / `moved`,
  `always-on-top-changed`. Effort S.
  *Done.*
- [x] **D9. Window long tail.** Property forms of the flags (`closable`,
  `movable`, `kiosk`, ...), `vibrancy` / `setVibrancy` and
  `backgroundMaterial` (4 + 2 apps) on Tauri's window effects, `setOpacity`
  (5). Effort S.
  *Done; `setOpacity` on Windows only (Electron has none on Linux; macOS
  needs `NSWindow.alphaValue`). Effects and opacity are not verified (no
  effect on Linux).*
- [x] **D10. Small members across modules.** `app.getFileIcon` (2),
  `getApplicationNameForProtocol` / `getApplicationInfoForProtocol`,
  `net.resolveHost`, `webContents.sendInputEvent` (3), `sendToFrame`,
  `contextBridge.executeInMainWorld` (2), `globalShortcut.setSuspended`,
  `app.isActive` / `getRecentDocuments` / `dock.setBadge`, menu item
  `icon`s, `webFrame` and `session` stubs. Effort S–M.
  *Done (`os_integration.rs`): file icons and protocol applications on Linux
  (gio, the icon theme) and Windows (the shell; not verified), not on macOS.
  `sendInputEvent` dispatches DOM events (not trusted input).*
- [x] **D11. The `ws` package.** Bundlers resolve it to a stub that throws
  in a webview. *Apps 7.* Effort M.
  *Done: aliased to a WebSocket client and server on the `net` / `tls` /
  `http` shims (`src/native/ws.js`); see API-COVERAGE.md.*

## Wave E: Electron's own docs

Waves A to D came from what existing apps use. Wave E comes from what Electron
teaches: its tutorial, its 34 official fiddles, and the starter templates the
docs point to ([ELECTRON-DOCS.md](ELECTRON-DOCS.md) has the method and the
result for each fiddle). The goal is that someone who learned Electron from
its docs can alias `electron` and keep going. Items are ranked by how many
tutorial readers hit them, over the work. **Docs** names the tutorial pages or
fiddles that depend on the item.

- [x] **E1. Electron's recommended Content-Security-Policy.** The tutorial's
  `<meta http-equiv="Content-Security-Policy" content="default-src 'self';
  script-src 'self'">` blocked the synchronous bridge and Tauri's IPC scheme.
  Pages with it lost their window config: overlay controls, `sendSync`, and
  the sandbox and context-isolation flags. *Docs: tutorial parts 2 and 3,
  security, every fiddle.* Effort S.
  *Done: both bundler plugins add `ipc:` / `tauri-electron:` (and Windows'
  `http://<scheme>.localhost`) to `connect-src` in the pages' CSP `<meta>`,
  falling back to `default-src`'s sources as the browser would.
  `webContents.executeJavaScript()`, which the bootstrap runs with `eval`, falls
  back to native evaluation (`view_eval`, not subject to page CSP) when the
  page refuses `eval`, as Electron's is not subject to it.*
- [x] **E2. CommonJS and Electron helper packages in `tauri dev`.** Builds
  bundled `require('./menu')` and `require('some-package')`; the dev server
  did not, so they threw. Packages that `require('electron')` got their own
  copy of tauri-electron when Vite pre-bundled them, and the first dev run
  reloaded with `require is not defined`. *Docs: tutorial parts 4 to 6
  (`require('update-electron-app')()`), performance, Forge's templates
  (`require('electron-squirrel-startup')`).* Effort M.
  *Done (Vite plugin, dev only): static requires of project files, packages
  and JSON become imports with Node's `require()` result. Files that assign
  `module.exports` / `exports.x` become ES modules. Vite's optimizer keeps
  `electron`, `@electron/remote`, the native-module shims and the
  main-process built-ins (`fs`, `child_process`, `net`, …) external, so they
  reach the one runtime. tauri-electron's own dependencies are pre-bundled
  up front. Requires that do not resolve stay runtime calls (optional
  dependencies in `try`).*
- [x] **E3. The starter templates.** Forge's Vite templates and
  electron-vite point `package.json#main` at build output
  (`.vite/build/main.cjs`, `out/main/index.js`), so `--into` wrote an
  `electron-main.html` that loaded nothing. *Docs: tutorial part 1
  (`create-electron-app`), Forge.* Effort M.
  *Done: `--into` reads `@electron-forge/plugin-vite`'s entries and renderer
  names from `forge.config.*`. The Vite plugin's `forge` option defines
  `<NAME>_VITE_DEV_SERVER_URL` (the app's origin in dev, `undefined` in a
  build, as in Forge) and `<NAME>_VITE_NAME`, and maps
  `loadFile('…/renderer/<name>/index.html')` to the page. For electron-vite,
  `--into` uses `src/main`, `src/preload` and `src/renderer/index.html` and
  the `renderer` section of `electron.vite.config.*`. `?asset` imports become
  the file's URL in the app.*
- [x] **E4. Electron's default menu and the menu bar.** Without
  `Menu.setApplicationMenu`, Electron shows File / Edit / View / Window / Help,
  with reload, devtools and zoom shortcuts. tauri-electron showed nothing.
  *Docs: application-menu, keyboard-shortcuts, every fiddle that sets no
  menu.* Effort S.
  *Done: installed at start-up unless the main script set a menu (or
  `null`) first. Frameless windows (`frame: false`, or a hidden title bar
  on Windows and Linux) show no menu bar, and `autoHideMenuBar` survives
  `show()` (GTK showed the bar again).*
- [x] **E5. Small fixes the fiddles and templates ran into.**
  `openDevTools()` right after `new BrowserWindow()` (Forge's templates);
  `app.getPath()` before `ready` (electron-store's constructor; a
  synchronous `paths` route on the bridge); the web `Notification` in
  renderer windows (shown by the main process over IPC); a false
  "single-instance is off" warning at the top of the main script;
  `setProgressBar`'s `mode`; `global` in preloads; a `<script src>` to a
  missing file failing the build (Electron's first-app fiddle has one); and
  a dev server that refused tauri-electron's files when it sits outside the
  project (`--local`, `npm link`). Effort S.
- [x] **E6. Remote pages in a `BrowserWindow`.** A window that loads
  `https://…` (four of the title-bar fiddles, `screen/fit-screen`) gets no
  bootstrap. So it has no drawn window controls, no drag regions,
  `executeJavaScript` / `insertCSS` never settle, and `reload()` and
  navigation history do nothing. *Docs: window-customization,
  custom-title-bar, navigation-history, web-contents.* Effort M.
  *Building block: the `view_eval` / `view_navigate` commands views already
  use (`views.rs`); the controls need either native buttons or window
  permissions for remote origins.*
  *Done: pages without the bootstrap are driven from Rust (`view_eval`,
  `view_navigate`): `executeJavaScript`, `insertCSS`, `reload()`, `stop()`,
  navigation history, and `loadURL` in place. Frameless windows draw
  `titleBarOverlay`'s controls and drag regions there with an
  initialization script, and get a capability with only the window
  commands it needs (move, minimize, maximize, close).*
- [x] **E7. The title-bar safe area.** `env(titlebar-area-x|y|width|height)`
  falls back to its defaults (WebKit has no `env()` for it), and
  `navigator.windowControlsOverlay` on WebView2 is probably Chromium's own,
  inactive object. *Docs: custom-title-bar (`safe-area` fiddle).* Effort S.
  *Building block: the bootstrap already reads the pages' stylesheets for
  drag regions. Rewrite `env(titlebar-area-*)` to the `--titlebar-area-*`
  variables there, and replace an inactive `windowControlsOverlay`.*
  *Done: `env(titlebar-area-*)` in style sheets and `<style>` elements is
  rewritten to the `--titlebar-area-*` variables (nested rules too), and an
  inactive `windowControlsOverlay` (WebView2) is replaced.*
- [x] **E8. `windowStatePersistence`.** Electron's built-in (experimental)
  window state: `name` + `windowStatePersistence: true`,
  `BaseWindow.clearPersistedState(name)`, `'persisted-state-restored'`.
  *Docs: window-state-persistence.* Effort S–M.
  *Building block: bounds and maximized / fullscreen state saved per `name`
  under `userData` on `resized` / `moved` / `close`, and checked against
  `screen.getAllDisplays()` on restore (or tauri-plugin-window-state, keyed
  by name).*
  *Done (`src/main/window-state.js`): saved in the main page's
  localStorage per `name`, restored before the native window exists and
  fitted to the displays there are now; `'persisted-state-restored'`;
  duplicate names throw.*
- [x] **E9. Cancelling a close from the page.** `window.onbeforeunload =
  (e) => { e.returnValue = false }` and `webContents` `will-prevent-unload`.
  This is the "unsaved changes" pattern. *Docs: browser-window (`close`
  event).* Effort S–M.
  *Building block: on a close request, the bootstrap runs `beforeunload` in
  the page and the window stays open if it was cancelled.*
  *Done: a close request runs `beforeunload` in the page first;
  `will-prevent-unload` is emitted and `preventDefault()` lets the window
  close after all.*
- [x] **E10. Debugging the main process.** There is no `--inspect`. The
  hidden `electron-main` window's devtools are the debugger, but nothing
  opens them or says so. *Docs: debugging-main-process,
  application-debugging, debugging-vscode.* Effort S.
  *Building block: `TAURI_ELECTRON_INSPECT=1` (or `--inspect` in `argv`)
  opens `electron-main`'s devtools at start-up (`open_devtools`), `-brk`
  adds a `debugger` statement before the main script; document it in
  MIGRATING.*
  *Done as planned (`tauri-electron/inspect`, imported first in the main
  page). MIGRATING.md has the usage.*
- [x] **E11. `process.versions` in preloads.** Tutorial part 3, Forge's and
  electron-vite's starter pages print `process.versions.chrome / node /
  electron`, and all three were `undefined` in a sandboxed preload.
  *Docs: tutorial-preload, quick-start.* Effort S.
  *Done, on by default: `electron` is the version in the app's `package.json`
  (installed or the range; else 45.0.0, the API tauri-electron follows), set
  before the main script runs; `chrome` is the system webview's version
  (`tauri::webview_version()`; Chromium's on Windows). `tauri` and `webview`
  are added; `process.versions['tauri-electron']` (there from the start) is
  how to tell the runtimes apart. The bundler plugins' `electronVersions:
  false` leaves `electron` and `chrome` out. `node` stays tied to the Node
  layer: in a sandboxed window the page shares the preload's world, and
  libraries take `process.versions.node` to mean the Node built-ins are
  there, so tutorial part 3 still prints "undefined" for Node.*
- [x] **E12. Files in and out of the window.** `webContents.startDrag` does
  nothing, and dropped `File` objects are empty (`webUtils.getPathForFile`
  works; `file.text()` and `FileReader` read nothing). *Docs:
  native-file-drag-drop.* Effort M.
  *Building block: CrabNebula's `drag` crate for dragging out (not an official
  plugin), and reading dropped files' contents through the `node-fs`
  bridge.*
  *Done: `startDrag({ file(s), icon })` with the `drag` crate (default
  feature `start-drag`); dropped `File`s carry their contents, read in Rust
  (`read_dropped_file`, only for paths dropped on that webview, up to
  512 MiB).*
- [x] **E13. Menu fidelity.** Ignored: `before` / `after` /
  `beforeGroupContaining` / `afterGroupContaining`, setting `visible` after
  building, and hidden items' accelerators (Electron keeps them working).
  Accelerators muda cannot parse (`Shift+!`, `numdiv`, …) are dropped without
  a warning. On macOS the `window` and `help` roles are not the system's, and
  there is no `recentDocuments` role. *Docs: menus, application-menu,
  keyboard-shortcuts, recent-documents.* Effort M.
  *Done, except macOS's system `window` / `help` menus and
  `recentDocuments` (E17): Electron's template ordering (separators folded,
  groups merged and sorted), `visible` changed after building (the native
  item is removed and re-inserted), hidden items' accelerators matched in
  `before-input-event`, more key names mapped (`numadd`, `num0`, `Shift+!`)
  and a warning, instead of a menu that fails to build, for keys Tauri
  cannot parse.*
- [x] **E14. Updates and publishing.** Tutorial part 6 (`update-electron-app`,
  update.electronjs.org, Forge's GitHub publisher) has no direct equivalent:
  Tauri's updater wants signed artifacts and a `latest.json`. *Docs:
  tutorial part 6, updates.* Effort M.
  *Building block: an `update-electron-app` alias that reads the `repository`
  and checks a GitHub release's `latest.json` (tauri-action publishes one)
  through `autoUpdater`, `setFeedURL({ url })` at runtime (the Rust updater
  builder takes endpoints), and a publishing guide.*
  *Done: `update-electron-app` aliased (GitHub release `latest.json`, or
  `<baseUrl>/latest.json`; repository from package.json),
  `autoUpdater.setFeedURL({ url })` checks that URL (`check_update_feed`),
  and MIGRATING.md's "Updates" walks through keys, tauri-action and the
  tutorial's code.*
- [x] **E15. Testing.** Playwright's `_electron.launch` and
  `wdio-electron-service` cannot drive a Tauri app. *Docs: automated-testing,
  testing-on-headless-ci.* Effort S (docs).
  *Building block: tauri-driver with WebdriverIO (Linux and Windows), plus
  `xvfb-run`, which the docs already use for CI.*
  *Done: MIGRATING.md's "Testing" (tauri-driver, WebdriverIO, the hidden
  main window, `xvfb-run`). Not run here: the container has no
  `WebKitWebDriver`.*
- [x] **E16. `setIgnoreMouseEvents(true, { forward: true })`.** `forward` is
  dropped, so the tutorial's pattern (stop ignoring on `mouseenter`) leaves
  the window click-through for good. *Docs: custom-window-interactions.*
  Effort M.
  *Building block: poll the cursor (`getCursorScreenPoint`) while ignoring,
  and synthesize mouse moves for the element under it.*
  *Done: the cursor is polled every 33 ms while ignoring, and the page gets
  `mouseover` / `mouseenter` / `mousemove` / `mouseleave` for the element
  under it.*
- [ ] **E17. macOS items the tutorials show.** Transparent windows need
  `macOSPrivateApi` in `tauri.conf.json` (the template does not set it, and
  `vibrancy` does not turn on transparency). Also missing: `app.dock.setMenu`,
  `dock.bounce` / `setIcon`, `setRepresentedFilename` /
  `setDocumentEdited`, and the window and help menus. *Docs: macos-dock,
  represented-file, custom-window-styles.* Effort M (needs a Mac).
- [x] **E18. `render-process-gone`.** Electron's crash-recovery pattern
  ("reload after a crash") never fires. *Docs: crash-reporting.* Effort M.
  *Building block: WebKitGTK's `web-process-terminated`, WebView2's
  `ProcessFailed`. macOS is harder: wry owns the navigation delegate.*
  *Done for Linux and Windows (`render_process.rs`): `render-process-gone`
  with `reason` / `exitCode`, `unresponsive` (WebView2), `isCrashed()`,
  `forcefullyCrashRenderer()` (Linux), and `reload()` after a crash.*
- [x] **E19. Per-window preloads.** Every preload runs in every window, so
  message-ports' `preloadMain.js` / `preloadSecondary.js` both run in both.
  *Docs: message-ports, process-model.* Effort L (design: the page needs to
  know its preload synchronously, before its scripts run).
  *Done (Vite plugin): each preload's code is wrapped, its imports left on
  top, to run only where the window's `webPreferences.preload` or session
  preloads name it (by path, else by file name). `perWindowPreloads: false`
  goes back to every preload everywhere; webpack already has per-page
  preloads.*
- [x] **E20. `nodeIntegrationInWorker`.** *Docs: multithreading.* Effort M
  (the `worker_threads` worker runtime, started for `new Worker()` in those
  windows).
  *Done: such a window's `Worker` starts the worker_threads runtime in
  Web Worker mode (`src/renderer/node-workers.js`): the script gets
  `require()` / `process` / `Buffer`, keeps `onmessage` / `postMessage` /
  `importScripts` / `close()`, and messages posted before it ran wait for
  it. The bundler plugins build the runtime when the sources say
  `nodeIntegrationInWorker: true`. Shared and service workers stay plain.*
- [x] **E21. `window.open`.** It returns `null`, and in remote pages it skips
  `setWindowOpenHandler`. *Docs: web-embeds, security (#14).* Effort M–L
  (tauri 2.12's `on_new_window` for remote pages; a real window object
  needs `NewWindowResponse::Create`).
  *Done: `window.open` returns a proxy (`postMessage`, `close`, `closed`,
  `focus`, `location`) and the opened page has `window.opener`; messages go
  through the main process with Electron's `targetOrigin` rules. Remote
  pages' `window.open` reaches `setWindowOpenHandler` (`on_new_window`).
  Opened windows close with their opener unless `outlivesOpener`.*
- [ ] **E22. Windows taskbar extras.** `setThumbarButtons`,
  `app.setUserTasks` / `setJumpList`. *Docs: windows-taskbar.* Effort L
  (`ITaskbarList3`, `ICustomDestinationList`).

Spell checking (*Docs: spellchecker*) is already listed below.

## Wave F: real apps, unchanged

From running six finished apps with `tauri-electron .`
([REAL-APPS.md](REAL-APPS.md)). None of them failed on a missing Electron API, so this
wave is about starting apps, not about API coverage.

- [x] **F1. `tauri-electron .`** in place of `electron .`, on the app's own build output.
- [x] **F2. `file://` URLs in pages** (feature `file-urls`).
- [x] **F3. Preload and IPC on the app's own schemes** (`app://`).
- [x] **F4. `--into` for projects whose `main` is build output.**
- [ ] **F5. The same six apps on macOS and Windows.** Nothing above has run there, and
  `path` on Windows (below) is expected to be the first thing to break. Effort M each.
- [x] **F6. Prebuilt shell.** The first run compiled several hundred crates and needed Rust;
  `electron .` needs neither.
  *Done: one program with all features (`crates/tauri-electron-shell`, 9 MB to download), told
  at start-up which app it runs; released by CI under a hash of the Rust sources, compiled as
  before when there is none. The six apps start in 2 to 7 seconds with it.*
- [ ] **F7. Development servers.** `tauri-electron .` has no hot reload, and apps that
  pick their dev server by `!app.isPackaged` need `--packaged`. Effort M.
- [x] **F8. Requests from other origins' frames.** The synchronous bridge took an
  `<iframe>` of another site for the page around it: its configuration, `sendSync`, and in
  nodeIntegration windows `fs` and `child_process`.
  *Done: the request's `Origin` has to be the page's own, for every bridge route.*
- [ ] **F9. The six apps in CI**, at pinned commits: start each, compare a screenshot
  or a line of output. Effort M.
- [ ] **F10. More native addons**, by how many of the surveyed apps ship them
  (`native-keymap` is the one seen here). Effort S each.

## What is left

Nothing below is small. Each needs a decision first (which platforms, or
whether it belongs to the experimental engine work):

- **`path` on Windows.** `path` is the POSIX implementation everywhere
  (`path.win32` is real). `path.basename('C:\\a\\b.txt')` is therefore
  wrong on Windows. Switching needs the app-file mapping (`__dirname`,
  `loadFile`) re-tested on Windows, which no session has had.
- **`will-navigate` for navigations started by script, `will-redirect`.**
  Tauri's navigation hook is synchronous and does not tell frames apart;
  WebKitGTK's `decide-policy` could hold a navigation, WebView2's
  `NavigationStarting` cannot.
- **`session.webRequest` for page requests** on Linux and macOS (C7), and
  response headers on Windows.
- **Spell checking**: languages and suggestions in `context-menu`.
- **macOS native gaps**: TLS / auth events and `did-fail-load` (wry owns the
  navigation delegate), `powerMonitor` events, `setOpacity`, `getFileIcon`,
  `getApplicationInfoForProtocol`. `powerMonitor` events on Windows.
- **Verification on Windows and macOS.** Most native code for them is
  compile-checked only (Windows) or not even that (macOS).
- **Node**: `http2` (needed by `@grpc/grpc-js`), `SharedArrayBuffer` in
  workers, `X509Certificate`.
- **Engine-level features** with no counterpart in WebKit / WebView2, the
  candidates for an embedded-Chromium variant: Chrome extensions
  (`session.loadExtension`, devtools extensions), `webContents.debugger`
  (the DevTools Protocol), `contentTracing`, offscreen rendering and frame
  subscriptions, `getNativeWindowHandle`, isolated worlds (a real
  `contextIsolation`), V8 snapshots and heap tools, native `.node` addons.

## Leave as they are

Used by several apps, but a no-op or a never-emitted event does no harm,
or there is no Tauri equivalent:

- Never emitted, harmless: `render-process-gone` (15 apps), `will-redirect`
  (10), `child-process-gone` (5), `unresponsive` / `responsive` (4),
  `crashReporter.start` (3).
- Accepted no-ops: `app.setAppUserModelId` (14),
  `disableHardwareAcceleration` (13), `setWindowButtonPosition` (6),
  `TouchBar` (4), `Session.clearCache` (9).
- Not possible: `getNativeWindowHandle` (3), `webContents.debugger` (3),
  Chrome extensions (`electron-devtools-installer`, 11 apps, development
  only), `contentTracing` (1).

## Already done

Everything [TARGET-APPS.md](TARGET-APPS.md) lists as ✅, Node layers 1–4
([NODE-COMPAT-PLAN.md](NODE-COMPAT-PLAN.md)), waves A, B, C and D above
(C7 in part), wave F in part, and wave E except E17 (macOS) and E22 (Windows taskbar). Of the 118 Electron APIs that at least 10 of the 30 apps use,
106 worked before wave C.
