// An ordinary Electron app that checks a few things and quits; run by ../run.mjs.
const { app, BrowserWindow, ipcMain, protocol } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')

protocol.registerSchemesAsPrivileged([{ scheme: 'smoke', privileges: { standard: true, secure: true } }])

const page = (win) => new Promise((resolve) => ipcMain.handle('report', (event, report) => event.sender === win.webContents && resolve(report)))

app.whenReady().then(async () => {
  const report = { platform: process.platform, name: app.getName(), version: app.getVersion(), args: process.argv.slice(1).filter((a) => a.startsWith('--smoke')) }
  report.userData = path.basename(app.getPath('userData'))
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shell-smoke-')), 'a b.txt')
  fs.writeFileSync(file, 'written')
  report.file = fs.readFileSync(file, 'utf8')
  fs.rmSync(path.dirname(file), { recursive: true })
  protocol.handle('smoke', (request) => {
    // Not what the webview asks for by itself (/favicon.ico).
    report.asked ??= request.url
    return new Response('<!doctype html><title>own scheme</title><script>window.smoke.report(location.protocol)</script>', { headers: { 'content-type': 'text/html' } })
  })
  ipcMain.on('sync', (event) => (event.returnValue = 'sync'))
  const win = new BrowserWindow({ width: 400, height: 300, webPreferences: { preload: path.join(__dirname, 'preload.js') } })
  let next = page(win)
  await win.loadFile('index.html')
  report.page = await next
  ipcMain.removeHandler('report')
  next = page(win)
  await win.loadURL('smoke://bundle/index.html')
  report.scheme = await next
  console.log('SMOKE ' + JSON.stringify(report))
  app.quit()
})
