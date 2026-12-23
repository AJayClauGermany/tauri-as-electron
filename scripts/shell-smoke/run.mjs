#!/usr/bin/env node
/**
 * Runs ./app with `tauri-electron` and compares what it reports, on any platform:
 *
 *   TAURI_ELECTRON_SHELL=target/shell/tauri-electron-shell node scripts/shell-smoke/run.mjs
 *
 * `--packed` uses the package npm makes of this repository, installed in a folder of its own,
 * as `npx github:…` does (Linux and macOS). Other options (`--compile`) are passed on. On Linux without a display, under xvfb-run.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = (file) => fileURLToPath(new URL(file, import.meta.url))
const limit = Number(process.env.SMOKE_TIMEOUT ?? 90) * 1000
const options = process.argv.slice(2).filter((option) => option !== '--packed')
let cli = here('../../packages/tauri-electron/bundler/cli.mjs')
let app = here('./app')
if (process.argv.includes('--packed')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-smoke-packed-'))
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }))
  const npm = (...args) => execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  const [{ filename }] = JSON.parse(npm('pack', here('../..'), '--pack-destination', dir, '--json'))
  npm('install', '--prefix', path.join(dir, 'tool'), '--no-audit', '--no-fund', path.join(dir, filename))
  cli = path.join(dir, 'tool/node_modules/tauri-as-electron/packages/tauri-electron/bundler/cli.mjs')
  // Outside the repository, whose node_modules would hide what the package lacks.
  app = path.join(dir, 'app')
  fs.cpSync(here('./app'), app, { recursive: true, filter: (file) => path.basename(file) !== 'node_modules' })
}
const child = spawn(process.execPath, [cli, ...options, app, '--smoke-flag'], { stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (chunk) => {
    output += chunk
    process.stdout.write(chunk)
  })
}
const timer = setTimeout(() => {
  console.error(`\nthe app did not finish within ${limit / 1000} s`)
  child.kill()
  process.exit(1)
}, limit)
child.on('close', (code) => {
  clearTimeout(timer)
  const report = /SMOKE (\{.*\})/.exec(output)?.[1]
  assert(report, 'the app reported nothing')
  assert.deepEqual(JSON.parse(report), {
    platform: process.platform,
    name: 'Shell Smoke',
    version: '3.2.1',
    args: ['--smoke-flag'],
    userData: 'com.example.shell-smoke',
    file: 'written',
    page: 'sync Shell smoke',
    asked: 'smoke://bundle/index.html',
    scheme: process.platform === 'win32' ? 'http:' : 'smoke:',
  })
  assert.equal(code, 0)
  console.log('ok')
})
