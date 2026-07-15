const { app, BrowserWindow, ipcMain, dialog } = require('electron')

let WebTorrent = null
let torrentClient = null

async function loadWebTorrent() {
  if (!WebTorrent) {
    const webTorrentModule = await import('webtorrent')
    WebTorrent = webTorrentModule.default
  }

  return WebTorrent
}



function createWindow() {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,

    webPreferences: {
      preload: `${__dirname}/preload.cjs`,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  window.loadURL('http://localhost:5173')
}


ipcMain.handle('request-system-data', async (event, args) => {
    if (torrentClient) {
        return new Promise((resolve) => {
            torrentClient.add(args, { deselect: true }, (torrent) => {
                resolve({
                    name: torrent.name,
                    infoHash: torrent.infoHash, 
                    totalSize: torrent.length,
                    files: torrent.files.map(file => ({
                        name: file.name,
                        length: file.length,
                    }))
                })
            })
        })
    } else {
        return "WebTorrent client is not ready"
    }
});

ipcMain.handle("choose-download-folder", async () => {
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory"]
  });
  if (result.canceled) {
    return {canceled: true, filePaths: []};
  } else {
    return {canceled: false, filePaths: result.filePaths};
  }
})

ipcMain.handle("start-download", async (event, magnet, folderPath) => {
  if (!torrentClient) {
    return "WebTorrent client is not ready";
  }

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return "Invalid magnet URI";
  }

  if (!folderPath) {
    return "Missing download folder";
  }

  torrentClient.add(magnet, { path: folderPath }, (torrent) => {
    console.log(`Started downloading: ${torrent.name}`);
    console.log(`Files will be saved to: ${folderPath}`);
    console.log(`Total size: ${torrent.length} bytes`);

    const progressInterval = setInterval(() => {
      const progress = (torrent.progress * 100).toFixed(2);
      const etaSeconds = Math.round(torrent.timeRemaining / 1000);
      const eta = Number.isFinite(etaSeconds) ? `${etaSeconds}s` : "Unknown";

      console.log(
        `Progress: ${progress}% | Peers: ${torrent.numPeers} | Down: ${torrent.downloadSpeed} B/s | Up: ${torrent.uploadSpeed} B/s | ETA: ${eta}`,
      );
    }, 1000);

    torrent.on('done', () => {
      clearInterval(progressInterval);
      console.log(`Download finished: ${torrent.name}`);
    })

  });

  return `Download started for magnet URI: ${magnet} to folder: ${folderPath}`;
});


app.whenReady().then(async () => {
  await loadWebTorrent()
  torrentClient = new WebTorrent()

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
