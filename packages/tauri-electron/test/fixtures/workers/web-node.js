// A classic Web Worker script with Node (nodeIntegrationInWorker), run by
// tauri-electron's worker runtime (test/roadmap-wave-c-workers-vm.test.js).
importScripts('web-helper.js')
const os = require('os')
onmessage = (event) => {
  if (event.data === 'throw') throw new Error('thrown in the worker')
  postMessage({ echo: event.data, hostname: os.hostname(), helper: self.helperLoaded, platform: process.platform, hasBuffer: typeof Buffer === 'function' })
}
