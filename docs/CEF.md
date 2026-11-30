# The CEF runtime (experimental)

This branch, `experimental/cef`, can run an app on **bundled Chromium**
([CEF](https://github.com/chromiumembedded/cef), through
[cef-rs](https://github.com/tauri-apps/cef-rs) and Tauri's `tauri-runtime-cef`)
instead of the system webview. It is not merged into `main`, which stays on
released Tauri.

Why: on macOS and Linux the system webview is WebKit, and some things an
Electron app does have no WebKit counterpart at all. With CEF the page runs in
the same engine as in Electron on every platform. The price is Electron's:
Chromium ships inside the app (on Linux, `libcef.so` is about 270 MB once
stripped, plus its resources), which is one of the reasons to leave Electron
in the first place. So it is a Cargo feature, off
by default, for apps that need it.

Main-process code is unaffected: Node built-ins, `.node` addons and `asar` are
still what tauri-electron provides, because CEF is Chromium without Node.

## Status

| | |
| --- | --- |
| Tauri | the `tauri-cef-v3.0.0-alpha.27` tag of `tauri-apps/tauri` (unreleased; its API differs from Tauri 2) |
| Official plugins | commit `835adce` of `tauri-apps/plugins-workspace`, branch `feat/cef` |
| CEF | 151.3.24 (Chromium 151) |
| Verified | Linux x86_64, X11 (Xvfb), unbundled debug build: the kitchen sink, see [Results](#results) |
| Not verified | macOS, Windows, Wayland, bundling (`tauri build` installers), code signing |

Both runtimes are on this branch: the default is still the system webview
(`wry`), built against the same Tauri alpha, and the kitchen sink passes on it
as it does on `main`.

## Using it

**1. Dependencies.** `src-tauri/Cargo.toml` picks the runtime with features of
its own (the template and the scaffolder set this up):

```toml
[dependencies]
tauri-plugin-electron = { git = "https://github.com/AJayClauGermany/tauri-as-electron", branch = "experimental/cef", default-features = false, features = [
  "electron-defaults",  # what Electron has out of the box
  "node-fs",            # … the rest as on main
] }

[features]
default = ["wry"]
wry = ["tauri-plugin-electron/wry"]
cef = ["tauri-plugin-electron/cef"]
```

An app outside this repository also needs the `[patch.crates-io]` section of
this repository's root [`Cargo.toml`](../Cargo.toml), which puts Tauri and its
plugins on the revisions above. The scaffolder writes it:

```bash
npx github:AJayClauGermany/tauri-as-electron#experimental/cef my-app
```

`src-tauri/src/lib.rs` does not change: `Builder::install` selects the runtime
of the enabled feature (CEF when both are enabled) and, on CEF, runs Chromium's
renderer, GPU and utility processes, which are the same executable started
again. Configure Chromium with `Builder::cef`:

```rust
tauri_plugin_electron::Builder::new()
    .cef(|cef| cef.command_line_arg("disable-gpu", None::<String>))
    .install(tauri::Builder::default())
```

**2. System packages (Linux).** What Tauri needs, plus `cmake`, `ninja-build`
and `libxkbcommon-x11-0`.

**3. The CEF binaries.** About 1.5 GB on disk (the library is not stripped);
download them once:

```bash
node scripts/fetch-cef.mjs
```

In a scaffolded app the script is `node_modules/tauri-electron/scripts/fetch-cef.mjs`.
It reads the CEF version from `src-tauri/Cargo.lock`, downloads that build from
`cef-builds.spotifycdn.com` into `~/.local/share/cef` (or `$CEF_PATH`) and
prints the `CEF_PATH` to build with. The `cef-dll-sys` crate would download the
binaries itself, but at this version its downloader refuses the CDN's index
(over its 10 MB limit), so the build fails without this step.

**4. Build and run.**

```bash
export CEF_PATH="$HOME/.local/share/cef"
```

```bash
npm run tauri build -- --debug --no-bundle --features cef -- --no-default-features
```

The executable looks for `libcef.so` and Chromium's resources next to itself.
The `cef-dll-sys` build script copies them into Cargo's target directory, but
with the build directory layout of newer Cargo versions they land in
`target/debug/build/` instead; put them in place with

```bash
node scripts/fetch-cef.mjs --stage src-tauri/target/debug
```

(it copies only what is missing; bundling is a separate, unverified path).
In this repository the smoke test does all of it:

```bash
npm run kitchen-sink:smoke:cef
```

Chromium does not start as root with its sandbox, nor where unprivileged user
namespaces are restricted: pass `--no-sandbox` to the app (as with Electron)
in containers and CI. Other Chromium switches on the command line are ignored
in release builds unless the app opts in
(`.cef(|cef| cef.allow_chromium_command_line_args(true))`, as the kitchen sink
does).

## What CEF adds

| API | On the system webview | On CEF |
| --- | --- | --- |
| `webContents.debugger` (`attach`, `detach`, `sendCommand`, `message`, `detach` events) | not possible | The Chrome DevTools Protocol of the window's browser. One flat session; `Target.attachToTarget` sessions are not routed separately. |
| `webContents.printToPDF` | per webview; `headerTemplate`, `footerTemplate`, `preferCSSPageSize`, `generateTaggedPDF`, `generateDocumentOutline` ignored | `Page.printToPDF`: every option |
| `webContents.capturePage` | per webview | `Page.captureScreenshot` |
| `process` info | | `webviewRuntime: 'cef'` in the plugin's process info; pages are served from `http://tauri.localhost`, as on Windows |

Anything else in the DevTools Protocol is reachable through
`webContents.debugger.sendCommand`: `Fetch` (intercept and rewrite page
requests), `Network`, `Emulation`, `Tracing`, `Page.captureSnapshot` (MHTML),
`Input.dispatchKeyEvent`. The Electron APIs that would sit on them
(`session.webRequest` for page requests, `contentTracing`, `savePage`,
`sendInputEvent`) are not wired to it yet: see [Next](#next).

## What does not work on CEF yet

The plugin's code for the system webviews (WebKitGTK, WKWebView, WebView2) is
skipped on CEF, and only the rows above have a CEF implementation. What that
leaves, as the kitchen sink shows it (Linux):

| Area | On CEF today |
| --- | --- |
| `setPermissionRequestHandler`, `setDisplayMediaRequestHandler`, desktop `getUserMedia` | Handlers are not called; Chromium's defaults apply (a geolocation request stays unanswered). |
| `session.webRequest` for a page's own requests | No events. `net.fetch` / `net.request` and `protocol.handle()` schemes are unaffected. |
| `certificate-error`, `login`, `setCertificateVerifyProc` | Not emitted; Chromium rejects the certificate or shows the 401. |
| `WebContentsView`, `BrowserView`, `<webview>` (`child-webviews`) | Views are created but not placed: the code that positions them is GTK code for wry. |
| `session.cookies` | A cookie set through the API is not returned by the next `get`. Not investigated yet. |
| `titleBarOverlay` | The window controls are drawn but `navigator.windowControlsOverlay` reports no title bar area. Not investigated yet. |
| Native file dialogs (Linux) | They work, but GTK's dialog stops the app's pages (timers, IPC) while it is open. |
| Linux per-session proxy (`session.setProxy`) | Not applied. |
| Notifications | No `click` / `action` / `close` and no buttons, **on both runtimes of this branch**: the plugins' CEF branch carries an older `tauri-plugin-notification` without those APIs. |

Downloads (`will-download`, `DownloadItem`, `downloadURL`) do work: they take
the path Windows and macOS use.

## Results

`npm run kitchen-sink:smoke:cef` and `npm run kitchen-sink:smoke`, Linux
x86_64 under Xvfb, 259 automatic checks:

| Runtime | Pass | Unsupported | Fail |
| --- | --- | --- | --- |
| System webview (`wry`, WebKitGTK), this branch | 252 | 7 | 0 |
| CEF (Chromium 151) | 243 | 4 | 12 |

The 12 failures are the areas in the table above; they are listed with their
reason in [`apps/kitchen-sink/cef-known-failures.json`](../apps/kitchen-sink/cef-known-failures.json),
and the CEF smoke test fails only for a failure that is not in that list (or
for a listed check that passes, so the list stays true). CEF passes three
checks the system webview cannot: `webContents.debugger`, `printToPDF` with
`preferCSSPageSize` and a header template, and `capturePage` of a hidden
window.

## Things this branch works around

Found while getting the kitchen sink to run; each is handled in the code and
worth knowing when something behaves oddly.

- **IPC goes through `postMessage` on CEF.** Tauri's default transport (a
  `fetch` to its `ipc` scheme) is answered on Chromium's IO thread while Tauri
  holds its plugin lock; a synchronous command that waits for the main thread
  (creating a menu item with Tauri's own menu API does) then deadlocks the app.
  tauri-electron refuses that fetch on CEF pages, which makes Tauri fall back
  to `postMessage`, handled on the main thread as on wry
  (`packages/tauri-electron/src/internal/cef-ipc.js`). Binary payloads then
  travel as JSON, which is slower for large buffers.
- **The download save dialog is asked a turn later.** A `will-download`
  handler that sets the save path or cancels in a promise callback used to
  leave a stray save dialog open; on CEF an open GTK dialog stops the app.
- **Synchronous commands must not open or close windows on CEF.** The runtime
  delivers the window event inside the call, which takes the same lock again.
  The plugin's commands that do are `async`.
- **Local network requests are allowed.** Chromium 142+ asks the user before a
  page may reach `localhost` or the LAN; in a hidden window nobody answers and
  the request never settles. The plugin sets those content settings to allow,
  like Electron without a permission handler; `Builder::cef` can change it.
- **`http://<scheme>.localhost`.** CEF serves custom schemes (`tauri`,
  `protocol.handle()` schemes) the way WebView2 does, on every platform.
- **A placeholder page.** A new CEF browser first shows a `data:` page of the
  runtime; it is not reported as a navigation.
- **CEF's runtime files with newer Cargo.** See step 4 above; found on
  GitHub's runners, whose Cargo is newer than the one this was developed with.
- **`bundle.resources` in unbundled builds.** This Tauri no longer copies
  resources next to the executable at build time; the smoke script does it for
  `--no-bundle` builds (both runtimes).
- **Remote debugging is sticky.** Without `RemoteDebugging` configured the
  runtime writes "not allowed" into Chromium's profile, and a later run that
  enables it is still refused until the profile
  (`~/.cache/<identifier>/cef`) is deleted.

## Next

In order of what removes the most gaps:

1. `session.webRequest` for page requests on the `Fetch` domain (works on all
   three platforms at once, including the cancel / redirect / header changes
   WebKit cannot do).
2. Permission and display-media handlers on the CEF runtime's
   `on_permission_request`.
3. `certificate-error` / `login` on `Fetch.authRequired` and
   `Security.setIgnoreCertificateErrors`.
4. Placing child webviews without GTK, then the cookie and `titleBarOverlay`
   failures.
5. `contentTracing`, `savePage`, `sendInputEvent`, frame subscriptions.
6. A macOS run (helper app bundles, signing) and a bundled Linux build.

## Updating the pinned revisions

The Tauri tag and the plugins commit appear in the root `Cargo.toml` and in
`scripts/create-app.mjs` (a test keeps them equal). The plugins' `feat/cef`
branch names the Tauri tag it was built against in its own `Cargo.toml`; move
both together, then `cargo update` the patched crates and run both smoke tests.
