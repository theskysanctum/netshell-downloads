'use strict'

// The renderer never touches aria2, the network or the filesystem: it asks the main process over
// these channels and receives queue updates as an event.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('netshellDownloads', {
  accent: () => ipcRenderer.invoke('theme:accent'),
  state: () => ipcRenderer.invoke('dl:state'),
  start: () => ipcRenderer.invoke('dl:start'),
  pick: (kind) => ipcRenderer.invoke('dl:pick', kind),
  setToken: (token) => ipcRenderer.invoke('dl:set-token', token),
  add: (payload) => ipcRenderer.invoke('dl:add', payload),
  route: (id, slug) => ipcRenderer.invoke('dl:route', id, slug),
  setFolder: (id, folder) => ipcRenderer.invoke('dl:set-folder', id, folder),
  remove: (id) => ipcRenderer.invoke('dl:remove', id),
  onUpdate: (callback) => {
    const listener = (_event, state) => callback(state)
    ipcRenderer.on('dl:update', listener)
    return () => ipcRenderer.removeListener('dl:update', listener)
  },
})
