const { contextBridge, ipcRenderer } = require('electron');

// Expose to the global window object under the key 'myAPI'
contextBridge.exposeInMainWorld('myAPI', {
  // Expose a function that wraps IPC invoking
  fetchData: (payload) => ipcRenderer.invoke('request-system-data', payload),
  chooseDownloadFolder: () => ipcRenderer.invoke('choose-download-folder'),
  getReleaseLiveStats: (releases) => ipcRenderer.invoke('get-release-live-stats', releases),
  startDownload: (magnet, folderPath) => ipcRenderer.invoke('start-download', magnet, folderPath),
  inspectWatchTorrent: (magnet) => ipcRenderer.invoke('inspect-watch-torrent', magnet),
  startWatchSession: (magnet, fileIndex) => ipcRenderer.invoke('start-watch-session', magnet, fileIndex),
});
