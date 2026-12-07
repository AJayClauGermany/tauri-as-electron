// A Web Worker of a window created with nodeIntegrationInWorker
// (checks-wave-c-workers-vm.js): Node's require() and process, as in
// Electron's multithreading guide. A classic script, loaded by URL.
const os = require('os')
const path = require('path')

onmessage = (event) => {
  postMessage({
    echo: event.data,
    hostname: os.hostname(),
    platform: process.platform,
    joined: path.join('a', 'b'),
    hex: Buffer.from('hi').toString('hex'),
  })
}
