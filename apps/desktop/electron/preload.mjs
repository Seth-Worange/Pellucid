import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('pellucidDesktop', {
  getToken: () => ipcRenderer.invoke('pellucid:get-token'),
  copyToken: () => ipcRenderer.invoke('pellucid:copy-token'),
  pickMarkdownFile: () => ipcRenderer.invoke('pellucid:pick-markdown'),
  pickPdfFile: () => ipcRenderer.invoke('pellucid:pick-pdf'),
  openExternal: (url) => ipcRenderer.invoke('pellucid:open-external', url),
});
