const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");

let WebTorrent = null;
let TrackerClient = null;
let torrentClient = null;
const downloadLogIntervals = new Map();
const watchSessions = new Map();

const ADDITIONAL_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.openbittorrent.com:6969/announce",
  "udp://exodus.desync.com:6969/announce",
  "udp://tracker.torrent.eu.org:451/announce",
];

async function loadWebTorrent() {
  if (!WebTorrent) {
    const webTorrentModule = await import("webtorrent");
    WebTorrent = webTorrentModule.default;
  }

  return WebTorrent;
}

async function loadTrackerClient() {
  if (!TrackerClient) {
    const trackerModule = await import("bittorrent-tracker");
    TrackerClient = trackerModule.default;
  }

  return TrackerClient;
}

function decodeBase32InfoHash(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";

  for (const character of value.toUpperCase()) {
    const index = alphabet.indexOf(character);

    if (index === -1) {
      throw new Error("Invalid base32 info hash");
    }

    bits += index.toString(2).padStart(5, "0");
  }

  const bytes = [];

  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(parseInt(bits.slice(index, index + 8), 2));
  }

  return Buffer.from(bytes).toString("hex");
}

function getMagnetInfo(magnet) {
  const params = new URLSearchParams(magnet.replace(/^magnet:\?/, ""));
  const exactTopic = params.get("xt") || "";
  const infoHashValue = exactTopic.replace(/^urn:btih:/i, "");
  const trackers = params.getAll("tr");
  const announce = Array.from(new Set([...trackers, ...ADDITIONAL_TRACKERS]));

  if (/^[a-f0-9]{40}$/i.test(infoHashValue)) {
    return {
      infoHash: infoHashValue.toLowerCase(),
      announce,
    };
  }

  if (/^[a-z2-7]{32}$/i.test(infoHashValue)) {
    return {
      infoHash: decodeBase32InfoHash(infoHashValue),
      announce,
    };
  }

  throw new Error("Magnet is missing a supported info hash");
}

function scrapeTracker(infoHash, announce) {
  return new Promise((resolve) => {
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, 4000);

    TrackerClient.scrape({ infoHash, announce }, (error, data) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeout);

      if (error) {
        resolve(null);
        return;
      }

      resolve({
        announce,
        seeders: data.complete ?? 0,
        leechers: data.incomplete ?? 0,
      });
    });
  });
}

function formatEta(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    return "Unknown";
  }

  const totalSeconds = Math.round(milliseconds / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${minutes}m ${seconds}s`;
}

function getConnectedSeederCount(torrent) {
  if (
    !torrent.ready ||
    !torrent.pieces?.length ||
    !Array.isArray(torrent.wires)
  ) {
    return 0;
  }

  return torrent.wires.filter((wire) => {
    if (!wire.peerPieces || typeof wire.peerPieces.get !== "function") {
      return false;
    }

    for (let index = 0; index < torrent.pieces.length; index += 1) {
      if (!wire.peerPieces.get(index)) {
        return false;
      }
    }

    return true;
  }).length;
}

function startDownloadProgressLogs(torrent) {
  const key = torrent.infoHash || torrent.magnetURI;

  if (downloadLogIntervals.has(key)) {
    return;
  }

  const logProgress = () => {
    console.log(
      `Progress: ${(torrent.progress * 100).toFixed(2)}% | ETA: ${formatEta(torrent.timeRemaining)} | Seeders: ${getConnectedSeederCount(torrent)}`,
    );
  };

  const stopLogs = () => {
    const interval = downloadLogIntervals.get(key);

    if (interval) {
      clearInterval(interval);
      downloadLogIntervals.delete(key);
    }
  };

  logProgress();

  const interval = setInterval(logProgress, 1000);
  downloadLogIntervals.set(key, interval);

  torrent.once("done", () => {
    logProgress();
    stopLogs();
  });

  torrent.once("error", stopLogs);
}

async function getLiveReleaseStats(release) {
  const magnet = release.magnet_uri || release.magnet;
  const key = release.id ?? release.tosho_id ?? magnet;

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return {
      key,
      ok: false,
      error: "Missing magnet",
    };
  }

  try {
    const { infoHash, announce } = getMagnetInfo(magnet);
    const trackerResults = await Promise.all(
      announce.map((tracker) => scrapeTracker(infoHash, tracker)),
    );
    const workingResults = trackerResults.filter(Boolean);
    const bestResult = workingResults.sort(
      (a, b) => (b.seeders ?? 0) - (a.seeders ?? 0),
    )[0];

    return {
      key,
      ok: true,
      infoHash,
      liveSeeders: bestResult?.seeders ?? 0,
      liveLeechers: bestResult?.leechers ?? 0,
    };
  } catch (error) {
    return {
      key,
      ok: false,
      error: error.message,
    };
  }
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
  });

  window.loadURL("http://localhost:5173");
}

function getTorrentMetadata(torrent) {
  return {
    name: torrent.name,
    infoHash: torrent.infoHash,
    totalSize: torrent.length,
    files: torrent.files.map((file) => ({
      name: file.name,
      length: file.length,
    })),
  };
}

function waitForTorrentMetadata(torrent) {
  if (torrent.ready) {
    return Promise.resolve(getTorrentMetadata(torrent));
  }

  return new Promise((resolve, reject) => {
    torrent.once("ready", () => {
      resolve(getTorrentMetadata(torrent));
    });

    torrent.once("error", reject);
  });
}

function waitForTorrentReady(torrent) {
  if (torrent.ready) {
    return Promise.resolve(torrent);
  }

  return new Promise((resolve, reject) => {
    torrent.once("ready", () => {
      resolve(torrent);
    });

    torrent.once("error", reject);
  });
}

ipcMain.handle("request-system-data", async (event, args) => {
  if (torrentClient) {
    return new Promise((resolve) => {
      torrentClient.add(args, { deselect: true }, (torrent) => {
        resolve({
          name: torrent.name,
          infoHash: torrent.infoHash,
          totalSize: torrent.length,
          files: torrent.files.map((file) => ({
            name: file.name,
            length: file.length,
          })),
        });
      });
    });
  } else {
    return "WebTorrent client is not ready";
  }
});

ipcMain.handle("start-watch-session", async (event, magnet, fileIndex) => {
  if (!torrentClient) {
    return { error: "WebTorrent client is not ready" };
  }

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return { error: "Invalid magnet URI" };
  }

  const selectedFileIndex = Number(fileIndex);

  if (!Number.isInteger(selectedFileIndex) || selectedFileIndex < 0) {
    return { error: "Invalid watch file index" };
  }

  const existingTorrent = await torrentClient.get(magnet);
  const torrent =
    existingTorrent ||
    (await new Promise((resolve) => {
      torrentClient.add(magnet, { deselect: true }, resolve);
    }));

  await waitForTorrentReady(torrent);

  const selectedFile = torrent.files[selectedFileIndex];

  if (!selectedFile) {
    return { error: "Selected watch file was not found" };
  }

  const sessionId = `watch-${torrent.infoHash}-${selectedFileIndex}`;
  const tempFolderPath = path.join(os.tmpdir(), "nyaanime-watch", sessionId);

  await fs.mkdir(tempFolderPath, { recursive: true });

  const server = http.createServer((request, response) => {
  response.writeHead(200, { "Content-Type": "text/plain" });
  response.end("NyaAnime watch server is running");
});

await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const address = server.address();
const port = address.port;

const streamUrl = `http://127.0.0.1:${port}/watch/${sessionId}`;

  const session = {
    sessionId,
    torrent,
    fileIndex: selectedFileIndex,
    fileName: selectedFile.name,
    fileSize: selectedFile.length,
    tempFolderPath,
  };

  watchSessions.set(sessionId, session);

  return {
    sessionId,
    torrentName: torrent.name,
    fileIndex: selectedFileIndex,
    fileName: selectedFile.name,
    fileSize: selectedFile.length,
    tempFolderPath,
    streamUrl,
  };
});

ipcMain.handle("inspect-watch-torrent", async (event, magnet) => {
  if (!torrentClient) {
    return { error: "WebTorrent client is not ready" };
  }

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return { error: "Invalid magnet URI" };
  }

  const existingTorrent = await torrentClient.get(magnet);

  if (existingTorrent) {
    return waitForTorrentMetadata(existingTorrent);
  }

  return new Promise((resolve) => {
    torrentClient.add(magnet, { deselect: true }, (torrent) => {
      resolve(getTorrentMetadata(torrent));
    });
  });
});

ipcMain.handle("choose-download-folder", async () => {
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory"],
  });

  if (result.canceled) {
    return { canceled: true, filePaths: [] };
  } else {
    return { canceled: false, filePaths: result.filePaths };
  }
});

ipcMain.handle("get-release-live-stats", async (event, releases) => {
  if (!Array.isArray(releases)) {
    return [];
  }

  await loadTrackerClient();

  return Promise.all(releases.map((release) => getLiveReleaseStats(release)));
});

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

  const existingTorrent = await torrentClient.get(magnet);

  if (existingTorrent) {
    if (existingTorrent.ready && existingTorrent.pieces.length > 0) {
      existingTorrent.select(0, existingTorrent.pieces.length - 1);
    }

    startDownloadProgressLogs(existingTorrent);

    return `Download resumed for ${existingTorrent.name || "selected torrent"}`;
  }

  torrentClient.add(
    magnet,
    {
      path: folderPath,
      strategy: "rarest",
      announce: ADDITIONAL_TRACKERS,
    },
    (torrent) => {
      console.log(`Started downloading: ${torrent.name}`);
      console.log(`Saving to: ${folderPath}`);
      startDownloadProgressLogs(torrent);
    },
  );

  return "Download started";
});

app.whenReady().then(async () => {
  await loadWebTorrent();
  await loadTrackerClient();
  torrentClient = new WebTorrent({
    maxConns: 150,
    utp: false,
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
