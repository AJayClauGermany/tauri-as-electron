# Real apps, run as they are

What happens when you point tauri-electron at a finished open-source
Electron app and change nothing. [APP-SURVEY.md](APP-SURVEY.md) counted which
APIs apps *use*; this page is about whether the apps *start*, and why they
did not.

The recipe is the same for all of them: clone, install and build as the
app's own README says, then

```bash
npx github:AJayClauGermany/tauri-as-electron run .
```

where you would have typed `electron .`.

## Results

Linux only (WebKitGTK, X11 under Xvfb), December 2026. "Before" is the scaffolder
(`--into`) on the same commit of the app. "Works" lists what was looked at,
not a promise about the rest of the app.

| App | Commit | Before | Now | Seen working | Known problems |
| --- | --- | --- | --- | --- | --- |
| [electron-react-boilerplate](https://github.com/electron-react-boilerplate/electron-react-boilerplate) | `e5b8242` | did not build | runs | window, menu, preload, IPC round trip | |
| [FreeTube](https://github.com/FreeTubeApp/FreeTube) 0.26.1 | `e750f8d` | did not build | runs | the whole interface, served from its own `app://` scheme | no YouTube access in the test machine, so playback is untested |
| [MarkText](https://github.com/marktext/marktext) 0.25.0-dev | `b354187` | did not build | runs | editor window, sidebar, menus | `native-keymap` (a C++ addon) is missing: logs errors, keyboard-layout detection is off |
| [Stretchly](https://github.com/hovancik/stretchly) 1.22.1 | `adae897` | did not build | runs | welcome window, tray start-up, idle detection through a replacement for its native addon | |
| [Upscayl](https://github.com/upscayl/upscayl) 2.15.0 | `a00d55f` | did not build | runs with `--packaged` | the interface and welcome dialog | without `--packaged` it starts its own Next.js development server, as it does in Electron; upscaling itself needs a GPU and is untested |
| [LosslessCut](https://github.com/mifi/lossless-cut) 3.70.3 | `89a3d70` | did not build | runs | opens a file given on the command line, probes it with ffprobe, plays the preview, creates a segment | H.264 preview needs the system's GStreamer codecs; Electron brings its own |

macOS and Windows have not been tried.

## What broke, and what was done

None of the six failed on a missing Electron API. They failed on setup, on
Node behaviour their packages rely on, and on differences between WebKit
and Chromium.

| Found in | Problem | Now |
| --- | --- | --- |
| all | The scaffolder bundled `package.json#main` as if it were source, and rebuilt the pages with a Vite config that knew nothing of the app's own | `tauri-electron .` runs the app's build output: main and preloads are bundled, pages are copied and get one script tag |
| all | Dependencies resolved to their `browser` build; missing optional packages and native addons stopped the build | Node's resolution rules; both fail when used, as in Node |
| FreeTube | Pages on a scheme of the app (`app://`) had no preload and no IPC | The renderer script is added to the HTML `protocol.handle` returns, and allowed in the page's CSP |
| LosslessCut, Upscayl | `file://` URLs of the user's files in `<img>`, `<video>`, CSS and `fetch` | Cargo feature `file-urls` (switched on when the pages mention `file://`): a token-protected loopback server that answers only the app's own pages |
| LosslessCut | `import(name)` with a name only known at run time | Resolved among the dependencies of the package that calls it |
| LosslessCut | `execa` waited forever: a child's `stdin` was not closed when it exited | Closed before `exit` |
| LosslessCut | `@electron/remote`: `remote-require` & co. were not emitted; methods taken off a remote object lost it to the garbage collector | Both fixed |
| LosslessCut | WebKit has no `navigator.keyboard` or `Symbol.dispose`, and its `TextDecoder` refuses resizable buffers | Filled in |
| Stretchly | Native idle-time addon | Replaced (`node-desktop-idle-v2`, `desktop-idle`), using `powerMonitor` |
| Stretchly | `center()` before `show()` used the 200×200 GTK reports for a window not yet shown | Uses the requested size |
| MarkText, others | V8's `Error.captureStackTrace` / `prepareStackTrace` (`depd`) | Provided |
| test app | In code without semicolons, a rewritten `require()` at the start of a line became a call of the line before | Fixed |

## If your app does not start

1. **"… does not exist. Build the Electron app first"**: run the app's own build;
   `tauri-electron` runs what `electron .` would.
2. **A blank window, or a preload or page not found**: the main script builds the
   path in a way that cannot be read from the source. Name it:
   `--preload out/preload.js --pages out/renderer`, or in `package.json`:
   `"tauri-electron": { "preload": ["out/preload.js"], "pages": ["out/renderer"] }`.
3. **It waits for a development server**: add `--packaged`.
4. **A native addon throws**: `"tauri-electron": { "replace": { "the-addon": false } }`
   turns it into one that does nothing; a file name instead of `false` is your
   own replacement.
5. `ELECTRON_ENABLE_LOGGING=1` prints the windows' console as well.
