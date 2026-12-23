#!/usr/bin/env node
/**
 * Runs ./app with `tauri-electron` and compares what it reports, on any platform:
 *
 *   TAURI_ELECTRON_SHELL=target/shell/tauri-electron-shell node scripts/shell-smoke/run.mjs
 *
 * Other options (`--compile`) are passed on. On Linux without a display, under xvfb-run.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = (file) => fileURLToPath(new URL(file, import.meta.url))
const limit = Number(process.env.SMOKE_TIMEOUT ?? 90) * 1000
const child = spawn(process.execPath, [here('../../packages/tauri-electron/bundler/cli.mjs'), ...process.argv.slice(2), here('./app'), '--smoke-flag'], { stdio: ['ignore', 'pipe', 'pipe'] })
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
