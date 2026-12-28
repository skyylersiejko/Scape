const { contextBridge, ipcRenderer } = require('electron');

// By this name the page knows that it runs in the desktop app (src/net/version.ts). It needs nothing of
// Node.js and gets nothing. All it can do is to follow the app's own update (updates.cjs): read how it
// stands, hear of every change, have it look for a new version now, and have the app restart with it.
contextBridge.exposeInMainWorld('electronAPI', {
  update: {
    state: () => ipcRenderer.invoke('update:state'),
    onChange: (hear) => { ipcRenderer.on('update:changed', (_event, state) => hear(state)); },
    look: () => ipcRenderer.invoke('update:look'),
    restart: () => ipcRenderer.invoke('update:restart'),
  },
});
