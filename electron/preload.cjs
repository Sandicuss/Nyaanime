const { contextBridge, ipcRenderer } = require('electron');

// Expose to the global window object under the key 'myAPI'
contextBridge.exposeInMainWorld('myAPI', {
  // Expose a function that wraps IPC invoking
  fetchData: (payload) => ipcRenderer.invoke('request-system-data', payload),
  chooseDownloadFolder: () => ipcRenderer.invoke('choose-download-folder'),
  getReleaseLiveStats: (releases) => ipcRenderer.invoke('get-release-live-stats', releases),
  startDownload: (magnet, folderPath, fileIndex) =>
    ipcRenderer.invoke('start-download', magnet, folderPath, fileIndex),
  onDownloadProgress: (callback) => {
    const listener = (event, progress) => callback(progress);

    ipcRenderer.on("download-progress", listener);

    return () => ipcRenderer.removeListener("download-progress", listener);
  },
  inspectWatchTorrent: (magnet) => ipcRenderer.invoke('inspect-watch-torrent', magnet),
  startWatchSession: (magnet, fileIndex) => ipcRenderer.invoke('start-watch-session', magnet, fileIndex),
  extractEmbeddedSubtitles: (sessionId) => ipcRenderer.invoke('extract-embedded-subtitles', sessionId),
  getWatchSubtitleSegment: (sessionId, subtitleIndex, timeSeconds, priority) =>
    ipcRenderer.invoke(
      'get-watch-subtitle-segment',
      sessionId,
      subtitleIndex,
      timeSeconds,
      priority,
    ),
  cancelWatchSubtitlePrefetch: (sessionId) =>
    ipcRenderer.invoke('cancel-watch-subtitle-prefetch', sessionId),
  onWatchFileProgress: (callback) => {
    const listener = (event, progress) => callback(progress);

    ipcRenderer.on('watch-file-progress', listener);

    return () => ipcRenderer.removeListener('watch-file-progress', listener);
  },
  saveWatchFile: (sessionId) =>
    ipcRenderer.invoke('save-watch-file', sessionId),
  stopWatchSession: (sessionId) => ipcRenderer.invoke('stop-watch-session', sessionId),
});
