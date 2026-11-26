const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pellucidDesktop', {
  copyToken: () => ipcRenderer.invoke('pellucid:copy-token'),
  pickMarkdownFile: () => ipcRenderer.invoke('pellucid:pick-markdown'),
  pickPdfFile: () => ipcRenderer.invoke('pellucid:pick-pdf'),
  setTheme: (mode) => ipcRenderer.invoke('pellucid:set-theme', mode),
});
