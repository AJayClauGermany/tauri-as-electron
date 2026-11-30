#!/usr/bin/env node
// Builds the kitchen sink (debug, no bundle), launches it, waits for the
// renderer to run every automatic check and prints the results.
//
//   npm run smoke                 # build + run
//   npm run smoke -- --no-build   # reuse the last smoke build
//   npm run smoke -- --json out.json
//   npm run smoke -- --cef        # experimental/cef: on the CEF runtime (bundled Chromium)
//                                 # instead of the system webview; needs CEF_PATH (docs/CEF.md)
//   npm run smoke -- --electron   # run the same app on real Electron instead
//                                 # (uses $ELECTRON_PATH or `npx electron`)
//
// $KITCHEN_SMOKE_BINARY runs that kitchen-sink binary instead of the one in
// Cargo's target directory (with --no-build: a copy kept from an earlier build).
//
// Exit code is 1 if any check *failed*; "unsupported" checks are expected.
// With --cef, the checks of cef-known-failures.json (features not ported to
// the CEF runtime yet, with the reason) may fail: only other failures count,
// and one of them passing is pointed out so the list stays true.
// On Linux without a display it uses `xvfb-run` when available.
import { spawn, execFileSync } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const port = Number(process.env.KITCHEN_SMOKE_PORT ?? 17321)
const smokeUrl = `http://127.0.0.1:${port}/report`
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null
const electron = args.includes('--electron')
const cef = args.includes('--cef')

function run(command, commandArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { cwd: root, stdio: 'inherit', ...options })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))))
    child.on('error', reject)
  })
}

function binaryPath() {
  if (process.env.KITCHEN_SMOKE_BINARY) return path.resolve(process.env.KITCHEN_SMOKE_BINARY)
  const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: path.join(root, 'src-tauri') }))
  const exe = process.platform === 'win32' ? 'kitchen-sink.exe' : 'kitchen-sink'
  return path.join(metadata.target_directory, 'debug', exe)
}

function hasCommand(name) {
  try {
    execFileSync('which', [name], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

if (!electron && !args.includes('--no-build')) {
  const runtime = cef ? ['--features', 'cef', '--', '--no-default-features'] : []
  await run('npx', ['tauri', 'build', '--debug', '--no-bundle', ...runtime], {
    // On CEF a check that waits for something not ported yet fails after a minute.
    env: { ...process.env, VITE_KITCHEN_SMOKE_URL: smokeUrl, ...(cef ? { VITE_KITCHEN_CHECK_TIMEOUT: process.env.KITCHEN_CHECK_TIMEOUT ?? '60000' } : {}) },
  })
  // The Tauri this branch builds on no longer copies `bundle.resources` next to
  // the executable at build time (bundling does, and `tauri dev` reads the
  // sources), so an unbundled build gets them here, where the bundle has them.
  const staged = path.join(root, 'src-tauri/electron-resources')
  if (!process.env.KITCHEN_SMOKE_BINARY && fs.existsSync(staged)) {
    fs.cpSync(staged, path.dirname(binaryPath()), { recursive: true, filter: (file) => path.basename(file) !== '.gitignore' })
  }
}

if (cef && !process.env.KITCHEN_SMOKE_BINARY && process.platform !== 'darwin') {
  // Chromium's runtime files belong next to the executable. The cef-dll-sys
  // build script copies them, but into the wrong directory with the build
  // layout of newer Cargo versions: see scripts/fetch-cef.mjs.
  const { stageCefRuntime } = await import('../../../scripts/fetch-cef.mjs')
  const copied = stageCefRuntime(path.dirname(binaryPath()))
  if (copied) console.log(`Copied ${copied} CEF runtime file(s) next to the executable`)
}

const started = Date.now()
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`.padStart(7)
const report = new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      res.writeHead(204, { 'access-control-allow-origin': '*' }).end()
      if (req.url === '/progress') {
        // Live progress, so a hang in CI shows which check it is in.
        const { id, status, detail } = JSON.parse(body)
        if (status === 'running') console.log(`${elapsed()}  …  ${id}`)
        else if (status === 'note') console.log(`${elapsed()}     ${id}`)
        else console.log(`${elapsed()}  ${status === 'pass' ? '✓' : status === 'fail' ? '✗' : '-'}  ${id}${status === 'fail' ? `: ${detail}` : ''}`)
        return
      }
      server.close()
      resolve(JSON.parse(body))
    })
  })
  server.listen(port, '127.0.0.1')
})

let launch
if (electron) {
  const electronArgs = ['.']
  // Chromium refuses to run as root without this.
  if (process.platform === 'linux' && process.getuid?.() === 0) electronArgs.push('--no-sandbox')
  launch = process.env.ELECTRON_PATH ? [process.env.ELECTRON_PATH, electronArgs] : ['npx', ['--yes', 'electron', ...electronArgs]]
} else {
  // Chromium refuses to run as root with its sandbox (CI containers).
  // (KITCHEN_CEF_NO_SANDBOX=1: where unprivileged user namespaces are restricted, as on GitHub's runners.)
  const noSandbox = process.env.KITCHEN_CEF_NO_SANDBOX === '1' || process.getuid?.() === 0
  launch = [binaryPath(), cef && process.platform === 'linux' && noSandbox ? ['--no-sandbox'] : []]
}
const useXvfb = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && hasCommand('xvfb-run')
const [command, commandArgs] = useXvfb ? ['xvfb-run', ['-a', ...launch.flat()]] : launch
console.log(`\n> ${command} ${commandArgs.join(' ')}`)
// WebKitGTK's mock screens and cameras (tauri-plugin-electron): the screen-sharing
// checks need no desktop portal and open no picker.
const mockCapture = { TAURI_ELECTRON_MOCK_CAPTURE: process.env.TAURI_ELECTRON_MOCK_CAPTURE ?? '1' }
const app = spawn(command, commandArgs, {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, ...mockCapture, KITCHEN_SMOKE_URL: smokeUrl },
})
// GTK prints a warning per menu accelerator it cannot bind on Xvfb; drop
// that noise (and blank lines) so real errors stay visible.
// Chromium logs every D-Bus call that finds no bus (containers, CI).
const NOISE = /Gtk-WARNING \*\*: .*no accelerator|ERROR:dbus\/|^\s*$/
for (const stream of [app.stdout, app.stderr]) {
  let pending = ''
  stream.on('data', (chunk) => {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    for (const line of lines) if (!NOISE.test(line)) process.stderr.write(line + '\n')
  })
}

const timeout = setTimeout(() => {
  console.error('Timed out waiting for the kitchen sink report')
  app.kill()
  process.exit(2)
}, 1_200_000) // well after the kitchen sink's own 900 s limit (src/main.js), which names the check

// An app that dies before it reports (a missing library, a crash at startup)
// ends the run at once instead of after the timeout.
let reported = false
app.on('exit', (code, signal) => {
  if (reported) return
  setTimeout(() => {
    if (reported) return
    console.error(`The kitchen sink exited (${signal ?? code}) without a report`)
    process.exit(2)
  }, 2000)
})

const data = await report
reported = true
clearTimeout(timeout)
setTimeout(() => app.kill(), 2000).unref()

if (data.error) {
  console.error(`Kitchen sink reported an error: ${data.error}`)
  process.exit(2)
}

const results = data.results
console.log(`\nRuntime: ${data.runtime}`)
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(results, null, 2))
const width = Math.max(...results.map((r) => r.id.length))
for (const r of results) {
  console.log(`${r.status.padEnd(11)} ${r.id.padEnd(width)}  ${String(r.detail ?? '').slice(0, 100)}`)
}
const counts = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {})
console.log('\n' + Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', '))
if (cef) {
  const known = JSON.parse(fs.readFileSync(path.join(root, 'cef-known-failures.json'), 'utf8'))
  const failed = results.filter((r) => r.status === 'fail').map((r) => r.id)
  const unexpected = failed.filter((id) => !(id in known))
  const fixed = Object.keys(known).filter((id) => results.some((r) => r.id === id && r.status === 'pass'))
  console.log(`${failed.length - unexpected.length} of the failures are known (cef-known-failures.json)`)
  for (const id of unexpected) console.log(`unexpected failure: ${id}`)
  for (const id of fixed) console.log(`passes now, remove it from cef-known-failures.json: ${id}`)
  process.exit(unexpected.length || fixed.length ? 1 : 0)
}
process.exit(counts.fail ? 1 : 0)
