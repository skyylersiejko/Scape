const { contextBridge } = require('electron');

// By this name the page knows that it runs in the desktop app (src/net/version.ts). It needs
// nothing of Node.js and gets nothing.
contextBridge.exposeInMainWorld('electronAPI', {});
