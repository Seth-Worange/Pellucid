const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pellucidDesktop', {
  platform: process.platform,
  update: action => ipcRenderer.invoke('pellucid:update', action),
  onUpdate: callback => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('pellucid:update-state', handler);
    return () => ipcRenderer.off('pellucid:update-state', handler);
  },
  extension: command => ipcRenderer.invoke('pellucid:extension', command),
  answerPair: (id, allow) => ipcRenderer.invoke('pellucid:pair-reply', id, allow),
  onPair: callback => {
    const handler = (_event, request) => callback(request);
    ipcRenderer.on('pellucid:pair-request', handler);
    return () => ipcRenderer.off('pellucid:pair-request', handler);
  },
  copyToken: () => ipcRenderer.invoke('pellucid:copy-token'),
  copyText: (text) => ipcRenderer.invoke('pellucid:copy-text', text),
  copyImage: (dataUrl) => ipcRenderer.invoke('pellucid:copy-image', dataUrl),
  captureRect: (rect) => ipcRenderer.invoke('pellucid:capture-rect', rect),
  openExternal: (url) => ipcRenderer.invoke('pellucid:open-external', url),
  pickFile: () => ipcRenderer.invoke('pellucid:pick-file'),
  saveNoteFile: (format, title, markdown, english) => ipcRenderer.invoke('pellucid:save-note-file', format, title, markdown, english),
  pickDirectory: (title) => ipcRenderer.invoke('pellucid:pick-directory', title),
  storage: () => ipcRenderer.invoke('pellucid:storage'),
  cache: (action,value) => ipcRenderer.invoke('pellucid:cache',action,value),
  changeStorage: english => ipcRenderer.invoke('pellucid:storage-change', english === true),
  setTheme: (mode) => ipcRenderer.invoke('pellucid:set-theme', mode),
  setQuitOnClose: (enabled, english) => ipcRenderer.invoke('pellucid:set-quit-on-close', enabled, english),
});
