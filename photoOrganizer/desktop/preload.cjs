const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('organizer', {
  settings: () => ipcRenderer.invoke('organizer:settings'),
  root: () => ipcRenderer.invoke('organizer:root'),
  chooseFolder: () => ipcRenderer.invoke('organizer:folder'),
  preview: options => ipcRenderer.invoke('organizer:preview', options),
  organize: id => ipcRenderer.invoke('organizer:organize', id),
  history: () => ipcRenderer.invoke('organizer:history'),
  undo: name => ipcRenderer.invoke('organizer:undo', name),
  cancel: () => ipcRenderer.invoke('organizer:cancel'),
  openFolder: logs => ipcRenderer.invoke('organizer:open', logs),
  onProgress: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('organizer:progress', listener);
    return () => ipcRenderer.removeListener('organizer:progress', listener);
  }
});
