const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pellucidDesktop', {
  platform: process.platform,
  copyToken: () => ipcRenderer.invoke('pellucid:copy-token'),
  copyText: (text) => ipcRenderer.invoke('pellucid:copy-text', text),
  copyImage: (dataUrl) => ipcRenderer.invoke('pellucid:copy-image', dataUrl),
  captureRect: (rect) => ipcRenderer.invoke('pellucid:capture-rect', rect),
  openExternal: (url) => ipcRenderer.invoke('pellucid:open-external', url),
  pickMarkdownFile: () => ipcRenderer.invoke('pellucid:pick-markdown'),
  pickPdfFile: () => ipcRenderer.invoke('pellucid:pick-pdf'),
  pickDirectory: (title) => ipcRenderer.invoke('pellucid:pick-directory', title),
  setTheme: (mode) => ipcRenderer.invoke('pellucid:set-theme', mode),
});
