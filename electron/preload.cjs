const { contextBridge, ipcRenderer } = require('electron');

// Expose to the global window object under the key 'myAPI'
contextBridge.exposeInMainWorld('myAPI', {
  // Expose a function that wraps IPC invoking
  fetchData: (payload) => ipcRenderer.invoke('request-system-data', payload),
  getAppUpdateState: () => ipcRenderer.invoke('get-app-update-state'),
  checkForAppUpdates: (options = {}) =>
    ipcRenderer.invoke('check-for-app-updates', options),
  downloadAppUpdate: () => ipcRenderer.invoke('download-app-update'),
  installAppUpdate: () => ipcRenderer.invoke('install-app-update'),
  onAppUpdateState: (callback) => {
    const listener = (event, updateState) => callback(updateState);

    ipcRenderer.on('app-update-state', listener);

    return () => ipcRenderer.removeListener('app-update-state', listener);
  },
  chooseDownloadFolder: () => ipcRenderer.invoke('choose-download-folder'),
  getReleaseLiveStats: (releases, options = {}) =>
    ipcRenderer.invoke('get-release-live-stats', releases, options),
  searchNyaaReleases: (queries, options = {}) =>
    ipcRenderer.invoke('search-nyaa-releases', queries, options),
  startDownload: (magnet, folderPath, fileIndexes, torrentUrl) =>
    ipcRenderer.invoke(
      'start-download',
      magnet,
      folderPath,
      fileIndexes,
      torrentUrl,
    ),
  pauseDownload: (infoHash) => ipcRenderer.invoke('pause-download', infoHash),
  resumeDownload: (infoHash) => ipcRenderer.invoke('resume-download', infoHash),
  cancelDownload: (infoHash) => ipcRenderer.invoke('cancel-download', infoHash),
  getDownloadSettings: () => ipcRenderer.invoke('get-download-settings'),
  setDownloadSpeedLimit: (bytesPerSecond) =>
    ipcRenderer.invoke('set-download-speed-limit', bytesPerSecond),
  cleanupWatchSessions: () => ipcRenderer.invoke('cleanup-watch-sessions'),
  onDownloadProgress: (callback) => {
    const listener = (event, progress) => callback(progress);

    ipcRenderer.on("download-progress", listener);

    return () => ipcRenderer.removeListener("download-progress", listener);
  },
  inspectWatchTorrent: (magnet) => ipcRenderer.invoke('inspect-watch-torrent', magnet),
  startWatchSession: (magnet, fileIndex, options = {}) =>
    ipcRenderer.invoke('start-watch-session', magnet, fileIndex, options),
  cancelWatchPreparation: (requestId) =>
    ipcRenderer.invoke('cancel-watch-preparation', requestId),
  onWatchPreparationStatus: (callback) => {
    const listener = (event, status) => callback(status);

    ipcRenderer.on('watch-preparation-status', listener);

    return () => ipcRenderer.removeListener('watch-preparation-status', listener);
  },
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
  cancelWatchSubtitleWork: (sessionId) =>
    ipcRenderer.invoke('cancel-watch-subtitle-work', sessionId),
  onWatchFileProgress: (callback) => {
    const listener = (event, progress) => callback(progress);

    ipcRenderer.on('watch-file-progress', listener);

    return () => ipcRenderer.removeListener('watch-file-progress', listener);
  },
  onAppForegrounded: (callback) => {
    const listener = () => callback();

    ipcRenderer.on('app-foregrounded', listener);

    return () => ipcRenderer.removeListener('app-foregrounded', listener);
  },
  saveWatchFile: (sessionId) =>
    ipcRenderer.invoke('save-watch-file', sessionId),
  stopWatchSession: (sessionId, leaseId, options = {}) =>
    ipcRenderer.invoke('stop-watch-session', sessionId, leaseId, options),
});
