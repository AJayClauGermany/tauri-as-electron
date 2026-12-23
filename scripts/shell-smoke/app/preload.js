const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('smoke', { report: (value) => ipcRenderer.invoke('report', value), sync: () => ipcRenderer.sendSync('sync') })
