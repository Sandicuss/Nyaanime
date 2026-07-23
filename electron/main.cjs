const { app, BrowserWindow, ipcMain, dialog, nativeTheme } = require("electron");
const { constants: fsConstants } = require("fs");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFile, spawn } = require("child_process");
const { promisify } = require("util");
const ffmpegPath = require("ffmpeg-static");
const ffprobePath = require("ffprobe-static").path;

const execFileAsync = promisify(execFile);

let WebTorrent = null;
let TrackerClient = null;
let torrentClient = null;
const downloadLogIntervals = new Map();
const watchSessions = new Map();
const watchCleanupPromises = new Map();
const downloadInfoHashes = new Set();
const downloadFileIndexes = new Map();
const torrentInspectionPromises = new Map();
const torrentMetadataCache = new Map();
const liveStatsCache = new Map();
const liveStatsPromises = new Map();
const liveStatsWaiters = [];
const queuedDownloads = [];
let watchSessionStartQueue = Promise.resolve();
let activeDownloadJob = null;
let activeLiveStatsRequests = 0;
let downloadSpeedLimitBytesPerSecond = -1;
let nextDownloadQueueOrder = 0;
let isQuittingAfterCleanup = false;
let nextWatchSessionSerial = 0;

const SUBTITLE_SEGMENT_SECONDS = 10;
const SUBTITLE_SEGMENT_OVERLAP_SECONDS = 1;
const SUBTITLE_FAST_SEEK_PREROLL_SECONDS = 10;
const SUBTITLE_EXTRACTION_TIMEOUT_MILLISECONDS = 45 * 1000;
const LIVE_STATS_CACHE_MILLISECONDS = 2 * 60 * 1000;
const LIVE_STATS_FAILURE_CACHE_MILLISECONDS = 5 * 1000;
const METADATA_CACHE_MILLISECONDS = 10 * 60 * 1000;
const MAX_CONCURRENT_LIVE_STATS_REQUESTS = 2;
const TORRENT_METADATA_TIMEOUT_MILLISECONDS = 90 * 1000;
const TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS = 15 * 1000;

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

function getMagnetDisplayName(magnet) {
  try {
    const params = new URLSearchParams(magnet.replace(/^magnet:\?/, ""));

    return params.get("dn") || "Queued torrent";
  } catch {
    return "Queued torrent";
  }
}

async function runWithLiveStatsSlot(task) {
  if (activeLiveStatsRequests >= MAX_CONCURRENT_LIVE_STATS_REQUESTS) {
    await new Promise((resolve) => liveStatsWaiters.push(resolve));
  }

  activeLiveStatsRequests += 1;

  try {
    return await task();
  } finally {
    activeLiveStatsRequests -= 1;
    liveStatsWaiters.shift()?.();
  }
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
  if (!torrent.ready || !Array.isArray(torrent.wires)) {
    return 0;
  }

  return torrent.wires.filter((wire) => wire.isSeeder).length;
}

function getDownloadProgress(
  torrent,
  status = "downloading",
  selectedFile = null,
) {
  const inactiveStatuses = new Set([
    "canceled",
    "complete",
    "error",
    "paused",
    "saving",
    "starting",
  ]);

  return {
    downloaded: selectedFile?.downloaded ?? torrent.downloaded,
    downloadSpeed: inactiveStatuses.has(status) ? 0 : torrent.downloadSpeed,
    eta: formatEta(torrent.timeRemaining),
    infoHash: torrent.infoHash,
    name: selectedFile?.name ?? torrent.name,
    paused: status === "paused" || Boolean(torrent.paused),
    peers: torrent.numPeers,
    progress: selectedFile?.progress ?? torrent.progress,
    seeders: getConnectedSeederCount(torrent),
    status,
    timeRemaining: torrent.timeRemaining,
    totalSize: selectedFile?.length ?? torrent.length,
  };
}

function sendDownloadProgress(
  webContents,
  torrent,
  status = "downloading",
  selectedFile = null,
  details = {},
) {
  if (webContents && !webContents.isDestroyed()) {
    webContents.send(
      "download-progress",
      {
        ...getDownloadProgress(torrent, status, selectedFile),
        ...details,
      },
    );
  }
}

function sendDownloadStartupProgress(
  webContents,
  infoHash,
  message,
  details = {},
) {
  if (!webContents || webContents.isDestroyed()) {
    return;
  }

  webContents.send("download-progress", {
    downloaded: 0,
    downloadSpeed: 0,
    eta: "Preparing",
    infoHash,
    message,
    name: details.name ?? "Preparing torrent",
    paused: false,
    peers: 0,
    progress: 0,
    seeders: 0,
    status: "starting",
    timeRemaining: null,
    totalSize: 0,
    ...details,
  });
}

function sendQueuedDownloadProgress(job, details = {}) {
  const queueIndex = queuedDownloads.indexOf(job);

  sendDownloadStartupProgress(
    job.webContents,
    job.infoHash,
    details.message ??
      (queueIndex >= 0
        ? `Waiting in queue (${queueIndex + 1})...`
        : "Preparing download..."),
    {
      destinationFolderPath: job.folderPath,
      eta: queueIndex >= 0 ? `Queue ${queueIndex + 1}` : "Preparing",
      magnetUri: job.magnet,
      name: job.name,
      queueOrder: job.queueOrder,
      queuePosition: queueIndex >= 0 ? queueIndex + 1 : 0,
      status: queueIndex >= 0 ? "queued" : "starting",
      ...details,
    },
  );
}

function refreshQueuedDownloadPositions() {
  for (const job of queuedDownloads) {
    sendQueuedDownloadProgress(job);
  }
}

function finishActiveDownloadJob(infoHash) {
  if (
    activeDownloadJob &&
    (!infoHash || activeDownloadJob.infoHash === infoHash.toLowerCase())
  ) {
    activeDownloadJob = null;
  }

  refreshQueuedDownloadPositions();
  setTimeout(() => {
    processDownloadQueue();
  }, 0);
}

async function processDownloadQueue() {
  if (activeDownloadJob || queuedDownloads.length === 0) {
    return;
  }

  const job = queuedDownloads.shift();
  activeDownloadJob = job;
  refreshQueuedDownloadPositions();
  sendQueuedDownloadProgress(job, {
    message: "Preparing download...",
    status: "starting",
  });

  try {
    const response = await startQueuedDownload(job);

    if (!response.ok) {
      if (!job.cancelRequested) {
        sendQueuedDownloadProgress(job, {
          eta: "Stopped",
          message: response.error || "Could not start the download.",
          status: "error",
        });
      }

      finishActiveDownloadJob(job.infoHash);
    }
  } catch (error) {
    if (!job.cancelRequested) {
      sendQueuedDownloadProgress(job, {
        eta: "Stopped",
        message: error.message || "Could not start the download.",
        status: "error",
      });
    }

    finishActiveDownloadJob(job.infoHash);
  }
}

function clearDownloadTracking(infoHash) {
  const monitor = downloadLogIntervals.get(infoHash);

  if (monitor?.interval) {
    clearInterval(monitor.interval);
  }

  downloadLogIntervals.delete(infoHash);
  downloadInfoHashes.delete(infoHash);
  downloadFileIndexes.delete(infoHash);
}

function selectDownloadContent(torrent, selectedFile) {
  if (!torrent || torrent.destroyed) {
    return;
  }

  if (selectedFile) {
    selectedFile.select(10);
  } else if (torrent.pieces?.length > 0) {
    torrent.select(0, torrent.pieces.length - 1, 10);
  }
}

function deselectDownloadContent(torrent, selectedFile) {
  if (!torrent || torrent.destroyed) {
    return;
  }

  if (selectedFile) {
    selectedFile.deselect();
  } else if (torrent.pieces?.length > 0) {
    torrent.deselect(0, torrent.pieces.length - 1);
  }
}

function kickstartDownload(torrent) {
  if (!torrent || torrent.destroyed) {
    return;
  }

  torrent.resume();
  torrent.discovery?.tracker?.start?.();
  torrent.discovery?.tracker?.update?.({ numwant: 80 });
  torrent.discovery?._dhtAnnounce?.();
}

async function copyTorrentFileToFolder(torrent, file, folderPath, destinationName) {
  const sourceRoot = path.resolve(torrent.path);
  const sourcePath = path.resolve(torrent.path, file.path);
  const sourceRelativePath = path.relative(sourceRoot, sourcePath);

  if (
    sourceRelativePath.startsWith("..") ||
    path.isAbsolute(sourceRelativePath)
  ) {
    throw new Error("The torrent file path is invalid");
  }

  const destinationPath = path.join(folderPath, destinationName);

  await fs.mkdir(path.dirname(destinationPath), { recursive: true });
  await fs.copyFile(sourcePath, destinationPath);
}

async function copyCompletedDownload(torrent, selectedFile, folderPath) {
  if (selectedFile) {
    await copyTorrentFileToFolder(
      torrent,
      selectedFile,
      folderPath,
      path.basename(selectedFile.name),
    );

    return;
  }

  for (const file of torrent.files) {
    await copyTorrentFileToFolder(torrent, file, folderPath, file.path);
  }
}

async function removeTempFolder(folderPath) {
  if (folderPath) {
    await fs.rm(folderPath, { recursive: true, force: true });
  }
}

function startDownloadProgressLogs(
  torrent,
  webContents,
  selectedFile = null,
  options = {},
) {
  const key = torrent.infoHash || torrent.magnetURI;

  if (downloadLogIntervals.has(key)) {
    const monitor = downloadLogIntervals.get(key);

    monitor.destinationFolderPath =
      options.destinationFolderPath ?? monitor.destinationFolderPath;
    monitor.magnetUri = options.magnetUri ?? monitor.magnetUri;
    monitor.webContents = webContents;
    monitor.selectedFile = selectedFile;
    monitor.reportProgress();
    return;
  }

  const progressMonitor = {
    copyOnComplete: options.copyOnComplete ?? null,
    destinationFolderPath: options.destinationFolderPath ?? "",
    interval: null,
    magnetUri: options.magnetUri ?? torrent.magnetURI,
    message: options.message ?? "",
    queueOrder: options.queueOrder ?? null,
    selectedFile,
    settled: false,
    status: "downloading",
    tempFolderPath: options.tempFolderPath ?? "",
    torrent,
    webContents,
  };

  progressMonitor.reportProgress = (
    status = progressMonitor.status,
    details = {},
  ) => {
    const activeFile = progressMonitor.selectedFile;
    const progress = activeFile?.progress ?? torrent.progress;

    progressMonitor.status = status;
    progressMonitor.message = details.message ?? progressMonitor.message;

    if (status === "downloading") {
      console.log(
        `Progress: ${(progress * 100).toFixed(2)}% | ETA: ${formatEta(torrent.timeRemaining)} | Seeders: ${getConnectedSeederCount(torrent)}`,
      );
    }

    sendDownloadProgress(
      progressMonitor.webContents,
      torrent,
      status,
      activeFile,
      {
        destinationFolderPath: progressMonitor.destinationFolderPath,
        magnetUri: progressMonitor.magnetUri,
        message: progressMonitor.message,
        queueOrder: progressMonitor.queueOrder,
        queuePosition: 0,
        staged: Boolean(progressMonitor.copyOnComplete),
        ...details,
      },
    );
  };

  const finishDownload = async () => {
    if (progressMonitor.status === "canceled" || progressMonitor.settled) {
      return;
    }

    progressMonitor.settled = true;

    try {
      if (progressMonitor.copyOnComplete) {
        progressMonitor.reportProgress("saving", {
          message: "Copying the finished file to your selected folder...",
        });
        await copyCompletedDownload(
          torrent,
          selectedFile,
          progressMonitor.copyOnComplete.folderPath,
        );
      }

      progressMonitor.reportProgress("complete", {
        message: "Download complete. Seeding has stopped.",
      });
    } catch (error) {
      progressMonitor.reportProgress("error", {
        message: error.message || "Could not finish this download.",
      });
      console.error("Could not finish completed download:", error);
    } finally {
      clearDownloadTracking(torrent.infoHash);
      const cleanupResults = await Promise.allSettled([
        destroyTorrent(torrent, Boolean(progressMonitor.copyOnComplete)),
        removeTempFolder(progressMonitor.tempFolderPath),
      ]);

      for (const result of cleanupResults) {
        if (result.status === "rejected") {
          console.error("Could not clean up completed download:", result.reason);
        }
      }

      finishActiveDownloadJob(torrent.infoHash);
    }
  };

  progressMonitor.reportProgress();

  progressMonitor.interval = setInterval(() => {
    progressMonitor.reportProgress();
  }, 1000);
  downloadLogIntervals.set(key, progressMonitor);

  if (selectedFile?.done || (!selectedFile && torrent.done)) {
    finishDownload();
    return;
  }

  (selectedFile ?? torrent).once("done", finishDownload);
  torrent.once("error", (error) => {
    if (progressMonitor.status === "canceled" || progressMonitor.settled) {
      return;
    }

    progressMonitor.settled = true;
    progressMonitor.reportProgress("error", {
      message: "The download stopped because of an error.",
    });
    console.error("Download error:", error);
    clearDownloadTracking(torrent.infoHash);
    destroyTorrent(torrent, Boolean(progressMonitor.copyOnComplete))
      .catch((destroyError) => {
        console.error("Could not clean up failed download:", destroyError);
      })
      .finally(() => {
        removeTempFolder(progressMonitor.tempFolderPath).finally(() => {
          finishActiveDownloadJob(torrent.infoHash);
        });
      });
  });
}

function getActiveDownloadMonitor(infoHash) {
  if (typeof infoHash !== "string" || !/^[a-f0-9]{40}$/i.test(infoHash)) {
    return null;
  }

  return downloadLogIntervals.get(infoHash.toLowerCase()) ?? null;
}

async function cleanupAllDownloads() {
  const monitors = Array.from(downloadLogIntervals.values());
  const seenTorrents = new Set();

  queuedDownloads.splice(0, queuedDownloads.length);

  if (activeDownloadJob) {
    activeDownloadJob.cancelRequested = true;
  }

  downloadLogIntervals.clear();
  downloadInfoHashes.clear();
  downloadFileIndexes.clear();

  await Promise.allSettled(
    monitors.map(async (monitor) => {
      if (monitor.interval) {
        clearInterval(monitor.interval);
      }

      if (!monitor.torrent || seenTorrents.has(monitor.torrent)) {
        return;
      }

      seenTorrents.add(monitor.torrent);
      await destroyTorrent(monitor.torrent, Boolean(monitor.copyOnComplete));
      await removeTempFolder(monitor.tempFolderPath);
    }),
  );

  if (
    activeDownloadJob?.torrent &&
    !seenTorrents.has(activeDownloadJob.torrent)
  ) {
    await destroyTorrent(
      activeDownloadJob.torrent,
      Boolean(activeDownloadJob.tempFolderPath),
    );
    await removeTempFolder(activeDownloadJob.tempFolderPath);
  }

  activeDownloadJob = null;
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
    const cachedStats = liveStatsCache.get(infoHash);

    if (cachedStats?.expiresAt > Date.now()) {
      return { ...cachedStats.value, key };
    }

    let statsPromise = liveStatsPromises.get(infoHash);

    if (!statsPromise) {
      statsPromise = runWithLiveStatsSlot(async () => {
        const trackerResults = await Promise.all(
          announce.map((tracker) => scrapeTracker(infoHash, tracker)),
        );
        const workingResults = trackerResults.filter(Boolean);

        if (workingResults.length === 0) {
          const value = {
            error: "Live trackers did not respond",
            infoHash,
            ok: false,
          };

          liveStatsCache.set(infoHash, {
            expiresAt: Date.now() + LIVE_STATS_FAILURE_CACHE_MILLISECONDS,
            value,
          });

          return value;
        }

        const bestResult = workingResults.sort(
          (a, b) => (b.seeders ?? 0) - (a.seeders ?? 0),
        )[0];
        const value = {
          infoHash,
          liveLeechers: Math.max(
            bestResult.leechers ?? 0,
            release.leechers ?? 0,
          ),
          liveSeeders: Math.max(
            bestResult.seeders ?? 0,
            release.seeders ?? 0,
          ),
          ok: true,
        };

        liveStatsCache.set(infoHash, {
          expiresAt: Date.now() + LIVE_STATS_CACHE_MILLISECONDS,
          value,
        });

        return value;
      });
      liveStatsPromises.set(infoHash, statsPromise);
    }

    try {
      return { ...(await statsPromise), key };
    } finally {
      if (liveStatsPromises.get(infoHash) === statsPromise) {
        liveStatsPromises.delete(infoHash);
      }
    }
  } catch (error) {
    return {
      key,
      ok: false,
      error: error.message,
    };
  }
}

function createWindow() {
  nativeTheme.themeSource = "dark";

  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    autoHideMenuBar: true,
    backgroundColor: "#0f1012",
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#0f1012",
      symbolColor: "#f4f2ed",
      height: 34,
    },

    webPreferences: {
      preload: `${__dirname}/preload.cjs`,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  window.setMenuBarVisibility(false);
  window.loadURL("http://localhost:5173");
}

function getTorrentMetadata(torrent) {
  return {
    name: torrent.name,
    infoHash: torrent.infoHash,
    totalSize: torrent.length,
    files: torrent.files.map((file, index) => ({
      index,
      isVideo: isVideoFileName(file.name),
      name: file.name,
      path: file.path,
      length: file.length,
    })),
  };
}

function cacheTorrentMetadata(torrent) {
  const metadata = getTorrentMetadata(torrent);

  torrentMetadataCache.set(torrent.infoHash, {
    expiresAt: Date.now() + METADATA_CACHE_MILLISECONDS,
    torrentFile: torrent.torrentFile
      ? Buffer.from(torrent.torrentFile)
      : null,
    value: metadata,
  });

  return metadata;
}

function waitForTorrentMetadata(torrent) {
  if (torrent.ready) {
    return Promise.resolve(getTorrentMetadata(torrent));
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      torrent.removeListener("ready", handleReady);
      torrent.removeListener("error", handleError);
    };
    const handleReady = () => {
      cleanup();
      resolve(getTorrentMetadata(torrent));
    };
    const handleError = (error) => {
      cleanup();
      reject(error);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Torrent metadata timed out. Try again in a moment."));
    }, TORRENT_METADATA_TIMEOUT_MILLISECONDS);

    torrent.once("ready", handleReady);
    torrent.once("error", handleError);
  });
}

function waitForTorrentReady(torrent) {
  if (torrent.ready) {
    return Promise.resolve(torrent);
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      torrent.removeListener("ready", handleReady);
      torrent.removeListener("error", handleError);
    };
    const handleReady = () => {
      cleanup();
      resolve(torrent);
    };
    const handleError = (error) => {
      cleanup();
      reject(error);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Torrent metadata timed out. Try again in a moment."));
    }, TORRENT_METADATA_TIMEOUT_MILLISECONDS);

    torrent.once("ready", handleReady);
    torrent.once("error", handleError);
  });
}

function getVideoContentType(fileName) {
  const lowerName = fileName.toLowerCase();

  if (lowerName.endsWith(".mp4")) {
    return "video/mp4";
  }

  if (lowerName.endsWith(".webm")) {
    return "video/webm";
  }

  if (lowerName.endsWith(".mkv")) {
    return "video/x-matroska";
  }

  return "application/octet-stream";
}

function isVideoFileName(fileName) {
  const lowerName = fileName.toLowerCase();

  return (
    lowerName.endsWith(".mp4") ||
    lowerName.endsWith(".mkv") ||
    lowerName.endsWith(".webm")
  );
}

function getSubtitleFormat(fileName) {
  const lowerName = fileName.toLowerCase();

  if (lowerName.endsWith(".vtt")) {
    return "vtt";
  }

  if (lowerName.endsWith(".srt")) {
    return "srt";
  }

  if (lowerName.endsWith(".ass")) {
    return "ass";
  }

  if (lowerName.endsWith(".ssa")) {
    return "ssa";
  }

  return null;
}

function isSubtitleFile(fileName) {
  return getSubtitleFormat(fileName) !== null;
}

function isBrowserSubtitleFormat(format) {
  return format === "vtt" || format === "srt";
}

function canConvertEmbeddedSubtitle(codecName) {
  return ["ass", "ssa", "subrip", "webvtt", "mov_text"].includes(codecName);
}

function getSubtitleLanguageFromName(fileName) {
  const normalizedName = fileName.toLowerCase();

  if (
    /(?:^|[\s._\-[\(])(en|eng|english|en-us|en-gb)(?:$|[\s._\-\]\)])/.test(
      normalizedName,
    )
  ) {
    return "eng";
  }

  return "und";
}

function getSubtitlePreferenceScore(subtitle) {
  const language = String(subtitle.language || "und").toLowerCase();
  const name = String(subtitle.name || subtitle.label || "").toLowerCase();
  let score = 0;

  if (["en", "eng", "english", "en-us", "en-gb"].includes(language)) {
    score += 100;
  } else if (/\b(eng|english)\b/.test(name)) {
    score += 85;
  }

  if (/\b(full|dialogue|dialog)\b/.test(name)) {
    score += 20;
  }

  if (subtitle.default) {
    score += 12;
  }

  if (subtitle.forced || /\b(signs?|songs?|forced)\b/.test(name)) {
    score -= 30;
  }

  if (/\b(commentary|lyrics?)\b/.test(name)) {
    score -= 50;
  }

  return score;
}

function sortSubtitlesByPreference(subtitles) {
  return [...subtitles]
    .map((subtitle) => ({
      ...subtitle,
      preferenceScore: getSubtitlePreferenceScore(subtitle),
    }))
    .sort(
      (a, b) =>
        Number(b.supported) - Number(a.supported) ||
        b.preferenceScore - a.preferenceScore ||
        a.index - b.index,
    )
    .map((subtitle, index) => ({
      ...subtitle,
      preferred: subtitle.supported && index === 0,
    }));
}

function isSubtitleAssociatedWithVideo(subtitleFile, selectedFile, videoCount) {
  if (videoCount === 1) {
    return true;
  }

  const normalizePath = (file) =>
    String(file.path || file.name).replaceAll("\\", "/").toLowerCase();
  const subtitlePath = normalizePath(subtitleFile);
  const videoPath = normalizePath(selectedFile);
  const getDirectory = (filePath) => {
    const separatorIndex = filePath.lastIndexOf("/");

    return separatorIndex === -1 ? "" : filePath.slice(0, separatorIndex);
  };
  const subtitleDirectory = getDirectory(subtitlePath);
  const videoDirectory = getDirectory(videoPath);
  const subtitleStem = subtitleFile.name
    .replace(/\.(vtt|srt|ass|ssa)$/i, "")
    .replace(/[. _-]+(en|eng|english|en-us|en-gb)$/i, "")
    .toLowerCase();
  const videoStem = selectedFile.name.replace(/\.[^.]+$/, "").toLowerCase();

  return (
    subtitleDirectory === videoDirectory &&
    (subtitleStem === videoStem || subtitleStem.startsWith(`${videoStem}.`))
  );
}

function positionWebVttCues(subtitleText, linePercentage = 94) {
  const cueTimingPattern =
    /^((?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}\.\d{3})([^\r\n]*)$/gm;

  return subtitleText.replace(cueTimingPattern, (line, timing, rawSettings) => {
    const settings = rawSettings
      .replace(/\s+line:[^\s]+/g, "")
      .trim();

    return `${timing}${settings ? ` ${settings}` : ""} line:${linePercentage}%`;
  });
}

function convertSrtToWebVtt(subtitleText, linePercentage = 94) {
  const normalized = subtitleText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();

  const withoutCueNumbers = normalized.replace(
    /(^|\n)\d+\n(?=\d{1,2}:\d{2}:\d{2},\d{3}\s+-->\s+)/g,
    "$1",
  );
  const webVttBody = withoutCueNumbers.replace(
    /(\d{1,2}:\d{2}:\d{2}),(\d{3})/g,
    "$1.$2",
  );

  return positionWebVttCues(
    `WEBVTT\n\n${webVttBody}\n`,
    linePercentage,
  );
}

async function readTorrentFileAsText(file) {
  const chunks = [];

  for await (const chunk of file.createReadStream()) {
    chunks.push(Buffer.from(chunk));
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function inspectMediaStreams(inputUrl) {
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_streams",
      "-show_format",
      inputUrl,
    ],
    {
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    },
  );

  return JSON.parse(stdout);
}

function runFfmpegCapture(args, session, priority, cacheKey) {
  return new Promise((resolve, reject) => {
    const ffmpegProcess = spawn(ffmpegPath, args, {
      windowsHide: true,
    });
    const processTask = {
      canceled: false,
      cacheKey,
      priority,
      process: ffmpegProcess,
    };
    const stdoutChunks = [];
    let stderr = "";
    let settled = false;

    session.subtitleProcesses.add(processTask);
    const timeoutId = setTimeout(() => {
      if (settled) {
        return;
      }

      settled = true;
      session.subtitleProcesses.delete(processTask);
      ffmpegProcess.kill();

      const timeoutError = new Error(
        "Subtitle preparation took too long. Seek again to retry.",
      );

      timeoutError.code = "SUBTITLE_EXTRACTION_TIMEOUT";
      reject(timeoutError);
    }, SUBTITLE_EXTRACTION_TIMEOUT_MILLISECONDS);

    ffmpegProcess.stdout.on("data", (chunk) => {
      stdoutChunks.push(Buffer.from(chunk));
    });

    ffmpegProcess.stderr.on("data", (chunk) => {
      stderr += chunk.toString();

      if (stderr.length > 8000) {
        stderr = stderr.slice(-8000);
      }
    });

    ffmpegProcess.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeoutId);
        session.subtitleProcesses.delete(processTask);
        reject(error);
      }
    });

    ffmpegProcess.on("close", (code) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeoutId);
      session.subtitleProcesses.delete(processTask);

      if (processTask.canceled) {
        const canceledError = new Error("Subtitle prefetch was interrupted");

        canceledError.code = "SUBTITLE_PREFETCH_CANCELED";
        reject(canceledError);
        return;
      }

      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks).toString("utf8"));
        return;
      }

      reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
    });
  });
}

function parseWebVttTimestamp(timestamp) {
  const parts = timestamp.split(":").map(Number);

  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }

  return parts[0] * 60 + parts[1];
}

function parseWebVttCues(subtitleText, timeOffset = 0) {
  const blocks = subtitleText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split("\n").filter((line) => line.trim() !== "");
    const timingIndex = lines.findIndex((line) => line.includes(" --> "));

    if (timingIndex === -1) {
      continue;
    }

    const timingMatch = lines[timingIndex].match(
      /((?:\d{2}:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d{2}:)?\d{2}:\d{2}\.\d{3})/,
    );

    if (!timingMatch) {
      continue;
    }

    const startTime = parseWebVttTimestamp(timingMatch[1]) + timeOffset;
    const endTime = parseWebVttTimestamp(timingMatch[2]) + timeOffset;
    const text = lines.slice(timingIndex + 1).join("\n").trim();

    if (
      Number.isFinite(startTime) &&
      Number.isFinite(endTime) &&
      endTime > startTime &&
      text
    ) {
      cues.push({ endTime, startTime, text });
    }
  }

  return cues;
}

function cancelBackgroundSubtitleProcesses(session) {
  for (const processTask of session.subtitleProcesses) {
    if (processTask.priority === "background") {
      processTask.canceled = true;
      processTask.process.kill();
    }
  }
}

function cancelObsoleteSubtitleProcesses(session, activeCacheKey) {
  for (const processTask of session.subtitleProcesses) {
    if (processTask.cacheKey !== activeCacheKey) {
      processTask.canceled = true;
      processTask.process.kill();
    }
  }
}

async function extractEmbeddedSubtitleSegment(
  session,
  subtitleIndex,
  requestedTime,
  priority,
) {
  const subtitle = session.embeddedSubtitles.find(
    (candidate) => candidate.index === subtitleIndex,
  );

  if (!subtitle?.supported) {
    throw new Error("The selected embedded subtitle is not supported");
  }

  const segmentStart =
    Math.floor(Math.max(0, requestedTime) / SUBTITLE_SEGMENT_SECONDS) *
    SUBTITLE_SEGMENT_SECONDS;
  const segmentEnd = Math.min(
    session.mediaDuration || Number.POSITIVE_INFINITY,
    segmentStart + SUBTITLE_SEGMENT_SECONDS,
  );
  const cacheKey = `${subtitleIndex}:${segmentStart}`;
  const cachedSegment = session.subtitleSegmentCache.get(cacheKey);

  if (cachedSegment) {
    return { ...cachedSegment, cached: true };
  }

  const existingRequest = session.subtitleSegmentPromises.get(cacheKey);

  if (existingRequest) {
    if (priority !== "foreground" || existingRequest.priority !== "background") {
      return existingRequest.promise;
    }

    cancelBackgroundSubtitleProcesses(session);

    try {
      await existingRequest.promise;
    } catch {
      // The foreground request below replaces the canceled background request.
    }
  }

  if (priority === "foreground") {
    cancelObsoleteSubtitleProcesses(session, cacheKey);
  }

  const extractionStart = Math.max(
    0,
    segmentStart - SUBTITLE_SEGMENT_OVERLAP_SECONDS,
  );
  // Seek near the window first, then accurately skip the short preroll.
  const fastSeekStart = Math.max(
    0,
    extractionStart - SUBTITLE_FAST_SEEK_PREROLL_SECONDS,
  );
  const accurateSeekSeconds = extractionStart - fastSeekStart;
  const extractionDuration =
    segmentEnd - extractionStart + SUBTITLE_SEGMENT_OVERLAP_SECONDS;
  const requestPromise = (async () => {
    const subtitleText = await runFfmpegCapture(
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        String(fastSeekStart),
        "-i",
        session.streamUrl,
        "-ss",
        String(accurateSeekSeconds),
        "-map",
        `0:${subtitleIndex}`,
        "-t",
        String(extractionDuration),
        "-c:s",
        "webvtt",
        "-f",
        "webvtt",
        "pipe:1",
      ],
      session,
      priority,
      cacheKey,
    );
    const extractionEnd =
      segmentEnd + SUBTITLE_SEGMENT_OVERLAP_SECONDS;
    const segment = {
      cached: false,
      cues: parseWebVttCues(subtitleText, fastSeekStart).filter(
        (cue) =>
          cue.endTime >= extractionStart &&
          cue.startTime <= extractionEnd,
      ),
      segmentEnd,
      segmentStart,
      subtitleIndex,
    };

    session.subtitleSegmentCache.set(cacheKey, segment);

    return segment;
  })();

  session.subtitleSegmentPromises.set(cacheKey, {
    priority,
    promise: requestPromise,
  });

  try {
    return await requestPromise;
  } finally {
    const currentRequest = session.subtitleSegmentPromises.get(cacheKey);

    if (currentRequest?.promise === requestPromise) {
      session.subtitleSegmentPromises.delete(cacheKey);
    }
  }
}

async function extractEmbeddedSubtitles(session) {
  if (session.embeddedSubtitleStatus === "ready") {
    return session.embeddedSubtitles;
  }

  if (session.embeddedSubtitlePromise) {
    return session.embeddedSubtitlePromise;
  }

  session.embeddedSubtitleStatus = "loading";
  session.embeddedSubtitlePromise = (async () => {
    const probeData = await inspectMediaStreams(session.streamUrl);
    const videoStream = (probeData.streams ?? []).find(
      (stream) => stream.codec_type === "video",
    );
    const subtitleStreams = (probeData.streams ?? []).filter(
      (stream) => stream.codec_type === "subtitle",
    );
    const mediaDuration = Number(
      probeData.format?.duration ?? videoStream?.duration,
    );

    if (Number.isFinite(mediaDuration) && mediaDuration > 0) {
      session.mediaDuration = mediaDuration;
    }

    const embeddedSubtitles = subtitleStreams.map((stream) => {
      const codecName = stream.codec_name ?? "unknown";
      const language = stream.tags?.language ?? "und";
      const title = stream.tags?.title;
      const isDefault = Boolean(stream.disposition?.default);
      const isForced = Boolean(stream.disposition?.forced);
      const label = title
        ? `${title} (${language})`
        : `Embedded ${language} subtitle ${stream.index}`;
      const id = `${session.sessionId}-embedded-${stream.index}`;

      if (!canConvertEmbeddedSubtitle(codecName)) {
        return {
          codecName,
          format: codecName,
          id,
          index: stream.index,
          label,
          language,
          name: label,
          source: "embedded",
          supported: false,
          default: isDefault,
          forced: isForced,
          url: null,
        };
      }

      return {
        codecName,
        format: "vtt",
        id,
        index: stream.index,
        label,
        language,
        name: label,
        segmented: true,
        source: "embedded",
        supported: true,
        default: isDefault,
        forced: isForced,
        url: null,
      };
    });

    session.embeddedSubtitles = embeddedSubtitles;
    session.embeddedSubtitleStatus = "ready";

    return embeddedSubtitles;
  })();

  try {
    return await session.embeddedSubtitlePromise;
  } finally {
    session.embeddedSubtitlePromise = null;
  }
}

function getWatchSessionResponse(session) {
  const subtitles = sortSubtitlesByPreference([
    ...(session.subtitles ?? []),
    ...(session.embeddedSubtitles ?? []),
  ]);

  return {
    sessionId: session.sessionId,
    torrentName: session.torrent.name,
    fileIndex: session.fileIndex,
    fileName: session.fileName,
    fileSize: session.fileSize,
    fileComplete: session.selectedFile?.done ?? false,
    fileProgress: session.selectedFile?.progress ?? 0,
    subtitles,
    embeddedSubtitleStatus: session.embeddedSubtitleStatus ?? "idle",
    mediaDuration: session.mediaDuration,
    subtitleSegmentDuration: SUBTITLE_SEGMENT_SECONDS,
    tempFolderPath: session.tempFolderPath,
    streamUrl: session.streamUrl,
  };
}

function destroyTorrent(torrent, destroyStore) {
  return new Promise((resolve, reject) => {
    if (!torrent || torrent.destroyed) {
      resolve();
      return;
    }

    torrent.destroy({ destroyStore }, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }

    server.close(() => {
      resolve();
    });
  });
}

function sendWatchFileProgress(session) {
  if (!session.webContents || session.webContents.isDestroyed()) {
    return;
  }

  session.webContents.send("watch-file-progress", {
    complete: session.selectedFile.done,
    downloaded: session.selectedFile.downloaded,
    progress: session.selectedFile.progress,
    sessionId: session.sessionId,
    totalSize: session.selectedFile.length,
  });
}

function startWatchFileProgress(session) {
  sendWatchFileProgress(session);
  session.watchProgressInterval = setInterval(() => {
    sendWatchFileProgress(session);
  }, 1000);
}

function createWatchSessionId(infoHash, fileIndex) {
  nextWatchSessionSerial += 1;

  return `watch-${infoHash}-${fileIndex}-${nextWatchSessionSerial}`;
}

function retainWatchSession(session, webContents) {
  session.consumerCount = (session.consumerCount ?? 0) + 1;
  session.webContents = webContents;
  sendWatchFileProgress(session);
}

async function releaseWatchSession(sessionId) {
  const session = watchSessions.get(sessionId);

  if (!session) {
    return { ok: true };
  }

  session.consumerCount = Math.max(0, (session.consumerCount ?? 1) - 1);

  if (session.consumerCount > 0) {
    return {
      activeConsumers: session.consumerCount,
      ok: true,
    };
  }

  return {
    retained: true,
    ok: true,
  };
}

async function cleanupWatchSession(sessionId) {
  const session = watchSessions.get(sessionId);

  if (!session) {
    return { ok: true };
  }

  watchSessions.delete(sessionId);
  clearInterval(session.watchProgressInterval);

  const infoHash = session.torrent?.infoHash;
  const cleanupPromise = (async () => {
    for (const processTask of session.subtitleProcesses) {
      processTask.canceled = true;
      processTask.process.kill();
    }

    await Promise.allSettled(
      Array.from(session.subtitleSegmentPromises.values()).map(
        (request) => request.promise,
      ),
    );

    await closeServer(session.server);

    if (session.savePromise) {
      await Promise.allSettled([session.savePromise]);
    }

    if (session.ownsTorrent) {
      await destroyTorrent(session.torrent, true);
    }

    if (session.tempFolderPath) {
      await removeTempFolder(session.tempFolderPath);
    }

    return { ok: true };
  })();

  if (infoHash) {
    watchCleanupPromises.set(infoHash, cleanupPromise);
  }

  try {
    return await cleanupPromise;
  } finally {
    if (infoHash && watchCleanupPromises.get(infoHash) === cleanupPromise) {
      watchCleanupPromises.delete(infoHash);
    }
  }
}

async function promoteWatchSessionToDownload(session, webContents) {
  watchSessions.delete(session.sessionId);
  clearInterval(session.watchProgressInterval);

  for (const processTask of session.subtitleProcesses) {
    processTask.canceled = true;
    processTask.process.kill();
  }

  await Promise.allSettled(
    Array.from(session.subtitleSegmentPromises.values()).map(
      (request) => request.promise,
    ),
  );
  await closeServer(session.server);

  session.consumerCount = 0;
  session.server = null;
  session.webContents = webContents;

  return session;
}

async function cleanupAllWatchSessions() {
  const sessionIds = Array.from(watchSessions.keys());

  await Promise.all(sessionIds.map((sessionId) => cleanupWatchSession(sessionId)));
  await Promise.allSettled(Array.from(watchCleanupPromises.values()));
}

function createWatchServer(sessionId, selectedFile, torrent) {
  return http.createServer(async (request, response) => {
    const requestUrl = new URL(request.url, "http://127.0.0.1");
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
    };

    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        ...corsHeaders,
        "Access-Control-Allow-Headers": "Range",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      });
      response.end();
      return;
    }

    if (requestUrl.pathname.startsWith(`/subtitle/${sessionId}/`)) {
      const subtitleIndex = Number(requestUrl.pathname.split("/").at(-1));
      const subtitleFile = torrent.files[subtitleIndex];
      const subtitleFormat = subtitleFile
        ? getSubtitleFormat(subtitleFile.name)
        : null;

      if (
        !subtitleFile ||
        !subtitleFormat ||
        !isBrowserSubtitleFormat(subtitleFormat)
      ) {
        response.writeHead(404, {
          ...corsHeaders,
          "Content-Type": "text/plain",
        });
        response.end("Subtitle not found");
        return;
      }

      try {
        const requestedLine = Number(requestUrl.searchParams.get("line"));
        const linePercentage = Number.isFinite(requestedLine)
          ? Math.min(94, Math.max(70, requestedLine))
          : 94;

        if (request.method === "HEAD") {
          response.writeHead(200, {
            ...corsHeaders,
            "Cache-Control": "no-cache",
            "Content-Type": "text/vtt; charset=utf-8",
          });
          response.end();
          return;
        }

        const subtitleText = await readTorrentFileAsText(subtitleFile);
        const webVttText =
          subtitleFormat === "vtt"
            ? positionWebVttCues(subtitleText, linePercentage)
            : convertSrtToWebVtt(subtitleText, linePercentage);

        response.writeHead(200, {
          ...corsHeaders,
          "Cache-Control": "no-cache",
          "Content-Type": "text/vtt; charset=utf-8",
        });
        response.end(webVttText);
      } catch (error) {
        response.writeHead(500, {
          ...corsHeaders,
          "Content-Type": "text/plain",
        });
        response.end(error.message);
      }

      return;
    }

    if (requestUrl.pathname !== `/watch/${sessionId}`) {
      response.writeHead(404, {
        ...corsHeaders,
        "Content-Type": "text/plain",
      });
      response.end("Not found");
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, {
        ...corsHeaders,
        "Content-Type": "text/plain",
      });
      response.end("Method not allowed");
      return;
    }

    const fileSize = selectedFile.length;
    const contentType = getVideoContentType(selectedFile.name);
    const range = request.headers.range;

    if (!range) {
      response.writeHead(200, {
        ...corsHeaders,
        "Accept-Ranges": "bytes",
        "Content-Length": fileSize,
        "Content-Type": contentType,
      });

      if (request.method === "HEAD") {
        response.end();
        return;
      }

      selectedFile.createReadStream().pipe(response);
      return;
    }

    const match = range.match(/^bytes=(\d*)-(\d*)$/);

    if (!match) {
      response.writeHead(416, {
        ...corsHeaders,
        "Content-Range": `bytes */${fileSize}`,
      });
      response.end();
      return;
    }

    const start = Number(match[1] || 0);
    const end = match[2] ? Number(match[2]) : fileSize - 1;

    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end >= fileSize ||
      start > end
    ) {
      response.writeHead(416, {
        ...corsHeaders,
        "Content-Range": `bytes */${fileSize}`,
      });
      response.end();
      return;
    }

    response.writeHead(206, {
      ...corsHeaders,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Content-Type": contentType,
    });

    if (request.method === "HEAD") {
      response.end();
      return;
    }

    const stream = selectedFile.createReadStream({ start, end });

    stream.on("error", () => {
      response.end();
    });

    response.on("close", () => {
      if (typeof stream.destroy === "function") {
        stream.destroy();
      }
    });

    stream.pipe(response);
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

  const requestedFileIndex =
    fileIndex === undefined || fileIndex === null ? null : Number(fileIndex);

  if (
    requestedFileIndex !== null &&
    (!Number.isInteger(requestedFileIndex) || requestedFileIndex < 0)
  ) {
    return { error: "Invalid watch file index" };
  }

  let infoHash = null;

  try {
    infoHash = getMagnetInfo(magnet).infoHash;
  } catch (error) {
    return { error: error.message };
  }

  const previousStart = watchSessionStartQueue;
  let finishStart = null;

  watchSessionStartQueue = new Promise((resolve) => {
    finishStart = resolve;
  });

  await previousStart;

  try {
    const pendingCleanup = watchCleanupPromises.get(infoHash);

    if (pendingCleanup) {
      try {
        await pendingCleanup;
      } catch (error) {
        return {
          error: `Could not finish the previous watch session: ${error.message}`,
        };
      }
    }

    const existingSession = Array.from(watchSessions.values()).find(
      (session) =>
        session.torrent?.infoHash === infoHash &&
        (requestedFileIndex === null ||
          session.fileIndex === requestedFileIndex),
    );

    if (existingSession) {
      retainWatchSession(existingSession, event.sender);

      return getWatchSessionResponse(existingSession);
    }

    const tempFolderPath = path.join(
      os.tmpdir(),
      "nyaanime-watch",
      `watch-${infoHash}`,
    );

    await fs.mkdir(tempFolderPath, { recursive: true });

    const existingTorrent = await torrentClient.get(magnet);
    let torrent = existingTorrent;
    let ownsTorrent = false;

    if (
      torrent &&
      !downloadInfoHashes.has(torrent.infoHash || infoHash) &&
      activeDownloadJob?.infoHash !== infoHash
    ) {
      await destroyTorrent(torrent, false);
      torrent = null;
    }

    if (!torrent) {
      torrent = await new Promise((resolve) => {
        torrentClient.add(
          magnet,
          {
            announce: ADDITIONAL_TRACKERS,
            deselect: true,
            destroyStoreOnDestroy: true,
            path: tempFolderPath,
          },
          resolve,
        );
      });
      ownsTorrent = true;
    }

    await waitForTorrentReady(torrent);
    cacheTorrentMetadata(torrent);

    const selectedFileIndex =
      requestedFileIndex ??
      torrent.files.findIndex((file) => isVideoFileName(file.name));
    const selectedFile = torrent.files[selectedFileIndex];

    if (!selectedFile) {
      return { error: "Selected watch file was not found" };
    }

    const sessionId = createWatchSessionId(infoHash, selectedFileIndex);

    const server = createWatchServer(sessionId, selectedFile, torrent);

    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    const origin = `http://127.0.0.1:${address.port}`;
    const streamUrl = `${origin}/watch/${sessionId}`;
    const videoFileCount = torrent.files.filter((file) =>
      isVideoFileName(file.name),
    ).length;
    const subtitles = torrent.files
      .map((file, index) => {
        const format = getSubtitleFormat(file.name);

        if (
          !format ||
          !isSubtitleAssociatedWithVideo(file, selectedFile, videoFileCount)
        ) {
          return null;
        }

        const supported = isBrowserSubtitleFormat(format);
        const language = getSubtitleLanguageFromName(file.name);

        return {
          default: false,
          format,
          forced: /\bforced\b/i.test(file.name),
          id: `${sessionId}-subtitle-${index}`,
          index,
          label: file.name,
          language,
          name: file.name,
          source: "external",
          supported,
          url: supported
            ? `http://127.0.0.1:${address.port}/subtitle/${sessionId}/${index}`
            : null,
        };
      })
      .filter(Boolean);

    const preferredSidecar = sortSubtitlesByPreference(subtitles).find(
      (subtitle) => subtitle.supported,
    );
    const preferredSubtitleFile = preferredSidecar
      ? torrent.files[preferredSidecar.index]
      : null;

    if (preferredSubtitleFile && !preferredSubtitleFile.done) {
      preferredSubtitleFile.select(20);
      preferredSubtitleFile.once("done", () => {
        if (!torrent.destroyed) {
          preferredSubtitleFile.deselect();
        }
      });
    }

    const session = {
      sessionId,
      torrent,
      fileIndex: selectedFileIndex,
      fileName: selectedFile.name,
      fileSize: selectedFile.length,
      embeddedSubtitleStatus: "idle",
      embeddedSubtitles: [],
      consumerCount: 1,
      mediaDuration: null,
      origin,
      ownsTorrent,
      server,
      selectedFile,
      savePromise: null,
      savedFilePath: null,
      streamUrl,
      subtitles,
      subtitleProcesses: new Set(),
      subtitleSegmentCache: new Map(),
      subtitleSegmentPromises: new Map(),
      tempFolderPath,
      watchProgressInterval: null,
      webContents: event.sender,
    };

    watchSessions.set(sessionId, session);
    startWatchFileProgress(session);

    extractEmbeddedSubtitles(session).catch(() => {
      session.embeddedSubtitleStatus = "error";
    });

    return getWatchSessionResponse(session);
  } finally {
    finishStart();
  }
});

ipcMain.handle(
  "get-watch-subtitle-segment",
  async (event, sessionId, subtitleIndex, timeSeconds, priority) => {
    if (typeof sessionId !== "string") {
      return { error: "Invalid watch session ID" };
    }

    const session = watchSessions.get(sessionId);

    if (!session) {
      return { error: "Watch session was not found" };
    }

    const numericSubtitleIndex = Number(subtitleIndex);
    const numericTime = Number(timeSeconds);

    if (!Number.isInteger(numericSubtitleIndex) || numericSubtitleIndex < 0) {
      return { error: "Invalid subtitle stream index" };
    }

    if (!Number.isFinite(numericTime) || numericTime < 0) {
      return { error: "Invalid subtitle time" };
    }

    const requestPriority =
      priority === "background" ? "background" : "foreground";

    try {
      return await extractEmbeddedSubtitleSegment(
        session,
        numericSubtitleIndex,
        numericTime,
        requestPriority,
      );
    } catch (error) {
      return {
        canceled: error.code === "SUBTITLE_PREFETCH_CANCELED",
        error: error.message,
      };
    }
  },
);

ipcMain.handle("cancel-watch-subtitle-prefetch", (event, sessionId) => {
  if (typeof sessionId !== "string") {
    return { error: "Invalid watch session ID" };
  }

  const session = watchSessions.get(sessionId);

  if (!session) {
    return { error: "Watch session was not found" };
  }

  cancelBackgroundSubtitleProcesses(session);

  return { ok: true };
});

ipcMain.handle("save-watch-file", async (event, sessionId) => {
  if (typeof sessionId !== "string") {
    return { error: "Invalid watch session ID" };
  }

  const session = watchSessions.get(sessionId);

  if (!session || session.webContents.id !== event.sender.id) {
    return { error: "Watch session was not found" };
  }

  if (!session.selectedFile.done) {
    return { error: "The video file is not fully downloaded yet" };
  }

  if (session.savedFilePath) {
    return { filePath: session.savedFilePath, ok: true };
  }

  const result = await dialog.showOpenDialog({
    properties: ["openDirectory"],
    title: "Save watched video",
  });

  if (result.canceled || !result.filePaths[0]) {
    return { canceled: true };
  }

  const sourceRoot = path.resolve(session.torrent.path);
  const sourcePath = path.resolve(
    session.torrent.path,
    session.selectedFile.path,
  );
  const sourceRelativePath = path.relative(sourceRoot, sourcePath);

  if (
    sourceRelativePath.startsWith("..") ||
    path.isAbsolute(sourceRelativePath)
  ) {
    return { error: "The temporary video path is invalid" };
  }

  const destinationPath = path.join(
    result.filePaths[0],
    path.basename(session.selectedFile.name),
  );

  if (path.resolve(destinationPath) === sourcePath) {
    return { error: "Choose a folder outside the temporary watch folder" };
  }

  session.savePromise = fs.copyFile(
    sourcePath,
    destinationPath,
    fsConstants.COPYFILE_EXCL,
  );

  try {
    await session.savePromise;
    session.savedFilePath = destinationPath;

    return { filePath: destinationPath, ok: true };
  } catch (error) {
    if (error.code === "EEXIST") {
      return { error: "A file with this name already exists in that folder" };
    }

    await fs.rm(destinationPath, { force: true });
    return { error: error.message };
  } finally {
    session.savePromise = null;
  }
});

ipcMain.handle("stop-watch-session", async (event, sessionId) => {
  if (typeof sessionId !== "string") {
    return { error: "Invalid watch session ID" };
  }

  try {
    return await releaseWatchSession(sessionId);
  } catch (error) {
    return { error: error.message };
  }
});

ipcMain.handle("cleanup-watch-sessions", async () => {
  try {
    await cleanupAllWatchSessions();

    return { ok: true };
  } catch (error) {
    return { error: error.message, ok: false };
  }
});

ipcMain.handle("extract-embedded-subtitles", async (event, sessionId) => {
  if (typeof sessionId !== "string") {
    return { error: "Invalid watch session ID" };
  }

  const session = watchSessions.get(sessionId);

  if (!session) {
    return { error: "Watch session was not found" };
  }

  if (!ffmpegPath || !ffprobePath) {
    return { error: "FFmpeg or ffprobe is not available" };
  }

  try {
    await extractEmbeddedSubtitles(session);

    return getWatchSessionResponse(session);
  } catch (error) {
    session.embeddedSubtitleStatus = "error";

    return { error: error.message };
  }
});

ipcMain.handle("inspect-watch-torrent", async (event, magnet) => {
  if (!torrentClient) {
    return { error: "WebTorrent client is not ready" };
  }

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return { error: "Invalid magnet URI" };
  }

  let infoHash = null;

  try {
    infoHash = getMagnetInfo(magnet).infoHash;
  } catch (error) {
    return { error: error.message };
  }

  const cachedMetadata = torrentMetadataCache.get(infoHash);

  if (cachedMetadata?.expiresAt > Date.now()) {
    return cachedMetadata.value;
  }

  const pendingInspection = torrentInspectionPromises.get(infoHash);

  if (pendingInspection) {
    try {
      return await pendingInspection;
    } catch (error) {
      return { error: error.message };
    }
  }

  const inspectionPromise = (async () => {
    const existingTorrent = await torrentClient.get(magnet);

    if (existingTorrent) {
      await waitForTorrentMetadata(existingTorrent);
      return cacheTorrentMetadata(existingTorrent);
    }

    const torrent = torrentClient.add(magnet, {
      announce: ADDITIONAL_TRACKERS,
      deselect: true,
    });

    try {
      await waitForTorrentMetadata(torrent);
      return cacheTorrentMetadata(torrent);
    } finally {
      await destroyTorrent(torrent, false);
    }
  })();

  torrentInspectionPromises.set(infoHash, inspectionPromise);

  try {
    return await inspectionPromise;
  } catch (error) {
    return { error: error.message };
  } finally {
    if (torrentInspectionPromises.get(infoHash) === inspectionPromise) {
      torrentInspectionPromises.delete(infoHash);
    }
  }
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

async function fetchTorrentFile(torrentUrl) {
  if (
    typeof torrentUrl !== "string" ||
    !/^https?:\/\//i.test(torrentUrl)
  ) {
    throw new Error("Torrent file URL is invalid");
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS,
  );

  try {
    const response = await fetch(torrentUrl, { signal: controller.signal });

    if (!response.ok) {
      throw new Error(`Torrent file request failed: ${response.status}`);
    }

    const torrentFile = Buffer.from(await response.arrayBuffer());

    if (torrentFile.length === 0 || torrentFile.length > 20 * 1024 * 1024) {
      throw new Error("Torrent file response was invalid");
    }

    return torrentFile;
  } finally {
    clearTimeout(timeout);
  }
}

function addTorrentForDownload(job, torrentSource, options, timeoutMilliseconds) {
  return new Promise((resolve, reject) => {
    let addedTorrent = null;
    let settled = false;
    let timeout = null;

    const rejectStart = (error) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeout);
      job.cancelStart = null;
      destroyTorrent(addedTorrent, false).finally(() => {
        if (job.torrent === addedTorrent) {
          job.torrent = null;
        }

        reject(error);
      });
    };

    addedTorrent = torrentClient.add(torrentSource, options, (readyTorrent) => {
      if (settled) {
        return;
      }

      if (readyTorrent.infoHash !== job.infoHash) {
        rejectStart(new Error("Torrent file did not match the selected release"));
        return;
      }

      settled = true;
      clearTimeout(timeout);
      job.cancelStart = null;
      job.torrent = readyTorrent;
      resolve(readyTorrent);
    });
    job.torrent = addedTorrent;

    if (!settled) {
      job.cancelStart = () => rejectStart(new Error("Download canceled"));
      timeout = setTimeout(() => {
        rejectStart(new Error("Torrent metadata source timed out"));
      }, timeoutMilliseconds);
    }

    addedTorrent.once("error", rejectStart);
  });
}

async function startQueuedDownload(job) {
  const { fileIndex, folderPath, magnet, torrentUrl } = job;
  const event = { sender: job.webContents };

  if (!torrentClient) {
    return { error: "WebTorrent client is not ready", ok: false };
  }

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return { error: "Invalid magnet URI", ok: false };
  }

  let infoHash = null;

  try {
    infoHash = getMagnetInfo(magnet).infoHash;
  } catch (error) {
    return { error: error.message, ok: false };
  }

  if (!folderPath) {
    return { error: "Missing download folder", ok: false };
  }

  const requestedFileIndex =
    fileIndex === undefined || fileIndex === null ? null : Number(fileIndex);

  if (
    requestedFileIndex !== null &&
    (!Number.isInteger(requestedFileIndex) || requestedFileIndex < 0)
  ) {
    return { error: "Invalid download file index", ok: false };
  }

  const sendStartStatus = (message, details = {}) => {
    sendDownloadStartupProgress(event.sender, infoHash, message, {
      destinationFolderPath: folderPath,
      magnetUri: magnet,
      name: job.name,
      queueOrder: job.queueOrder,
      queuePosition: 0,
      ...details,
    });
  };
  const failStart = (message) => {
    sendStartStatus(message, {
      eta: "Stopped",
      message,
      status: "error",
    });

    return { error: message, ok: false };
  };

  sendStartStatus("Preparing download...");

  if (job.cancelRequested) {
    return { error: "Download canceled", ok: false };
  }

  const activeWatchSession = Array.from(watchSessions.values()).find(
    (session) => session.torrent?.infoHash === infoHash,
  );
  const canPromoteWatchSession = Boolean(
    activeWatchSession?.ownsTorrent &&
      !activeWatchSession.torrent?.destroyed &&
      !downloadInfoHashes.has(infoHash),
  );

  try {
    if (canPromoteWatchSession) {
      sendStartStatus("Keeping the preview connection alive for download...");
      await promoteWatchSessionToDownload(activeWatchSession, event.sender);

      const torrent = activeWatchSession.torrent;
      job.tempFolderPath = activeWatchSession.tempFolderPath;
      job.torrent = torrent;

      sendStartStatus("Checking the preview torrent file list...");
      await waitForTorrentReady(torrent);

      if (job.cancelRequested) {
        await destroyTorrent(torrent, true);
        await removeTempFolder(activeWatchSession.tempFolderPath);
        return { error: "Download canceled", ok: false };
      }

      const selectedFile =
        requestedFileIndex === null ? null : torrent.files[requestedFileIndex];

      if (requestedFileIndex !== null && !selectedFile) {
        await destroyTorrent(torrent, true);
        await removeTempFolder(activeWatchSession.tempFolderPath);
        return failStart("Selected download file was not found");
      }

      if (selectedFile && !isVideoFileName(selectedFile.name)) {
        await destroyTorrent(torrent, true);
        await removeTempFolder(activeWatchSession.tempFolderPath);
        return failStart("Selected file is not a supported video");
      }

      sendStartStatus("Requesting download pieces from connected peers...");
      selectDownloadContent(torrent, selectedFile);
      kickstartDownload(torrent);

      downloadInfoHashes.add(torrent.infoHash);
      downloadFileIndexes.set(torrent.infoHash, requestedFileIndex);
      console.log(`Promoted watch session to download: ${selectedFile?.name || torrent.name}`);
      console.log(`Saving to: ${folderPath}`);
      startDownloadProgressLogs(torrent, event.sender, selectedFile, {
        copyOnComplete: { folderPath },
        destinationFolderPath: folderPath,
        magnetUri: magnet,
        message: "Downloading with the preview peer connection.",
        queueOrder: job.queueOrder,
        tempFolderPath: activeWatchSession.tempFolderPath,
      });

      return {
        fileIndex: requestedFileIndex,
        infoHash: torrent.infoHash,
        message: `Download started for ${selectedFile?.name || torrent.name}`,
        ok: true,
        reusedWatchSession: true,
      };
    }

    if (activeWatchSession) {
      sendStartStatus("Stopping the preview stream before download...");
      await cleanupWatchSession(activeWatchSession.sessionId);
    }

    const pendingCleanup = watchCleanupPromises.get(infoHash);

    if (pendingCleanup) {
      sendStartStatus("Waiting for preview cleanup to finish...");
      await pendingCleanup;
    }

    if (job.cancelRequested) {
      return { error: "Download canceled", ok: false };
    }
  } catch (error) {
    return failStart(
      `Could not finish the previous watch session: ${error.message}`,
    );
  }

  sendStartStatus("Checking for an existing download...");
  let existingTorrent = await torrentClient.get(magnet);

  if (existingTorrent && downloadInfoHashes.has(infoHash)) {
    job.torrent = existingTorrent;
    const activeFileIndex = downloadFileIndexes.get(infoHash) ?? null;

    if (activeFileIndex !== requestedFileIndex) {
      return failStart("A different file from this torrent is already downloading");
    }

    await waitForTorrentReady(existingTorrent);
    const selectedFile =
      requestedFileIndex === null
        ? null
        : existingTorrent.files[requestedFileIndex];

    if (requestedFileIndex !== null && !selectedFile) {
      return failStart("Selected download file was not found");
    }

    kickstartDownload(existingTorrent);
    startDownloadProgressLogs(existingTorrent, event.sender, selectedFile, {
      destinationFolderPath: folderPath,
      magnetUri: magnet,
      queueOrder: job.queueOrder,
    });

    return {
      infoHash: existingTorrent.infoHash || infoHash,
      message: `Download resumed for ${selectedFile?.name || existingTorrent.name}`,
      ok: true,
    };
  }

  if (existingTorrent) {
    sendStartStatus("Clearing the previous torrent preview...");
    await destroyTorrent(existingTorrent, false);
    existingTorrent = null;
  }

  try {
    const torrentOptions = {
      announce: ADDITIONAL_TRACKERS,
      deselect: requestedFileIndex !== null,
      path: folderPath,
      strategy: "sequential",
    };
    const metadataSources = [];
    const cachedMetadata = torrentMetadataCache.get(infoHash);

    if (
      cachedMetadata?.expiresAt > Date.now() &&
      cachedMetadata.torrentFile
    ) {
      metadataSources.push({
        label: "cached torrent metadata",
        source: cachedMetadata.torrentFile,
        timeout: TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS,
      });
    }

    if (metadataSources.length === 0 && torrentUrl) {
      sendStartStatus("Fetching the torrent file for a faster start...");

      try {
        const torrentFile = await fetchTorrentFile(torrentUrl);
        metadataSources.push({
          label: "release torrent file",
          source: torrentFile,
          timeout: TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS,
        });
      } catch (error) {
        console.warn("Could not fetch release torrent file:", error.message);
      }
    }

    metadataSources.push({
      label: "magnet peer discovery",
      source: magnet,
      timeout: TORRENT_METADATA_TIMEOUT_MILLISECONDS,
    });

    let torrent = null;
    let lastMetadataError = null;

    for (const [sourceIndex, metadataSource] of metadataSources.entries()) {
      if (job.cancelRequested) {
        return { error: "Download canceled", ok: false };
      }

      sendStartStatus(`Connecting with ${metadataSource.label}...`);

      try {
        torrent = await addTorrentForDownload(
          job,
          metadataSource.source,
          torrentOptions,
          metadataSource.timeout,
        );
        break;
      } catch (error) {
        lastMetadataError = error;

        if (job.cancelRequested) {
          return { error: "Download canceled", ok: false };
        }

        if (sourceIndex < metadataSources.length - 1) {
          sendStartStatus(
            "That metadata source did not respond. Trying the next one...",
          );
        }
      }
    }

    if (!torrent) {
      throw new Error(
        `${lastMetadataError?.message || "Torrent metadata could not be loaded"}. The next queued download will start.`,
      );
    }

    if (job.cancelRequested) {
      await destroyTorrent(torrent, false);
      return { error: "Download canceled", ok: false };
    }

    cacheTorrentMetadata(torrent);
    sendStartStatus("Selecting the requested file...");
    const selectedFile =
      requestedFileIndex === null ? null : torrent.files[requestedFileIndex];

    if (requestedFileIndex !== null && !selectedFile) {
      await destroyTorrent(torrent, false);
      return failStart("Selected download file was not found");
    }

    if (selectedFile && !isVideoFileName(selectedFile.name)) {
      await destroyTorrent(torrent, false);
      return failStart("Selected file is not a supported video");
    }

    selectDownloadContent(torrent, selectedFile);
    kickstartDownload(torrent);

    downloadInfoHashes.add(torrent.infoHash);
    downloadFileIndexes.set(torrent.infoHash, requestedFileIndex);
    console.log(`Started downloading: ${selectedFile?.name || torrent.name}`);
    console.log(`Saving to: ${folderPath}`);
    startDownloadProgressLogs(torrent, event.sender, selectedFile, {
      destinationFolderPath: folderPath,
      magnetUri: magnet,
      queueOrder: job.queueOrder,
    });

    return {
      fileIndex: requestedFileIndex,
      infoHash: torrent.infoHash,
      message: `Download started for ${selectedFile?.name || torrent.name}`,
      ok: true,
    };
  } catch (error) {
    return failStart(error.message);
  }
}

ipcMain.handle(
  "start-download",
  async (event, magnet, folderPath, fileIndex, torrentUrl) => {
  if (!torrentClient) {
    return { error: "WebTorrent client is not ready", ok: false };
  }

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return { error: "Invalid magnet URI", ok: false };
  }

  if (!folderPath) {
    return { error: "Missing download folder", ok: false };
  }

  let infoHash = null;

  try {
    infoHash = getMagnetInfo(magnet).infoHash;
  } catch (error) {
    return { error: error.message, ok: false };
  }

  const requestedFileIndex =
    fileIndex === undefined || fileIndex === null ? null : Number(fileIndex);

  if (
    requestedFileIndex !== null &&
    (!Number.isInteger(requestedFileIndex) || requestedFileIndex < 0)
  ) {
    return { error: "Invalid download file index", ok: false };
  }

  const duplicateJob = [activeDownloadJob, ...queuedDownloads].find(
    (job) => job?.infoHash === infoHash,
  );

  if (duplicateJob) {
    if (duplicateJob.fileIndex !== requestedFileIndex) {
      return {
        error: "A different file from this torrent is already queued",
        ok: false,
      };
    }

    duplicateJob.webContents = event.sender;

    if (duplicateJob === activeDownloadJob) {
      const monitor = getActiveDownloadMonitor(infoHash);

      if (monitor) {
        monitor.webContents = event.sender;
        monitor.reportProgress();
      } else {
        sendQueuedDownloadProgress(duplicateJob, {
          message: "This download is already starting...",
          status: "starting",
        });
      }
    } else {
      sendQueuedDownloadProgress(duplicateJob);
    }

    return {
      infoHash,
      message:
        duplicateJob === activeDownloadJob
          ? "Download is already active."
          : "Download is already queued.",
      ok: true,
      queueOrder: duplicateJob.queueOrder,
      queued: duplicateJob !== activeDownloadJob,
    };
  }

  nextDownloadQueueOrder += 1;
  const job = {
    cancelRequested: false,
    fileIndex: requestedFileIndex,
    folderPath,
    infoHash,
    magnet,
    name: getMagnetDisplayName(magnet),
    queueOrder: nextDownloadQueueOrder,
    torrent: null,
    torrentUrl,
    webContents: event.sender,
  };

  queuedDownloads.push(job);
  sendQueuedDownloadProgress(job);
  processDownloadQueue();

  return {
    infoHash,
    message:
      activeDownloadJob === job
        ? "Download is starting."
        : `Added to download queue at position ${queuedDownloads.indexOf(job) + 1}.`,
    ok: true,
    queueOrder: job.queueOrder,
    queued: activeDownloadJob !== job,
  };
  },
);

ipcMain.handle("pause-download", (event, infoHash) => {
  const monitor = getActiveDownloadMonitor(infoHash);

  if (!monitor || !downloadInfoHashes.has(infoHash.toLowerCase())) {
    return { error: "Download was not found", ok: false };
  }

  try {
    monitor.webContents = event.sender;
    monitor.status = "paused";
    monitor.torrent.pause();
    deselectDownloadContent(monitor.torrent, monitor.selectedFile);
    monitor.reportProgress("paused", {
      message: "Download paused.",
    });

    return { ok: true, status: "paused" };
  } catch (error) {
    return { error: error.message, ok: false };
  }
});

ipcMain.handle("resume-download", (event, infoHash) => {
  const monitor = getActiveDownloadMonitor(infoHash);

  if (!monitor || !downloadInfoHashes.has(infoHash.toLowerCase())) {
    return { error: "Download was not found", ok: false };
  }

  try {
    monitor.webContents = event.sender;
    selectDownloadContent(monitor.torrent, monitor.selectedFile);
    kickstartDownload(monitor.torrent);
    monitor.reportProgress("downloading", {
      message: "Download resumed.",
    });

    return { ok: true, status: "downloading" };
  } catch (error) {
    return { error: error.message, ok: false };
  }
});

ipcMain.handle("cancel-download", async (event, infoHash) => {
  const normalizedInfoHash =
    typeof infoHash === "string" ? infoHash.toLowerCase() : "";
  const queuedIndex = queuedDownloads.findIndex(
    (job) => job.infoHash === normalizedInfoHash,
  );

  if (queuedIndex >= 0) {
    const [job] = queuedDownloads.splice(queuedIndex, 1);
    job.webContents = event.sender;
    sendQueuedDownloadProgress(job, {
      eta: "Canceled",
      message: "Queued download canceled.",
      queuePosition: 0,
      status: "canceled",
    });
    refreshQueuedDownloadPositions();

    return { ok: true, status: "canceled" };
  }

  const monitor = getActiveDownloadMonitor(infoHash);

  if (!monitor && activeDownloadJob?.infoHash === normalizedInfoHash) {
    activeDownloadJob.cancelRequested = true;
    activeDownloadJob.webContents = event.sender;
    sendQueuedDownloadProgress(activeDownloadJob, {
      eta: "Canceled",
      message: "Download canceled.",
      status: "canceled",
    });

    if (activeDownloadJob.cancelStart) {
      activeDownloadJob.cancelStart();
    } else if (activeDownloadJob.torrent) {
      destroyTorrent(
        activeDownloadJob.torrent,
        Boolean(activeDownloadJob.tempFolderPath),
      ).catch((error) => {
        console.error("Could not stop starting download:", error);
      });
    }

    return { ok: true, status: "canceled" };
  }

  if (!monitor || !downloadInfoHashes.has(normalizedInfoHash)) {
    return { error: "Download was not found", ok: false };
  }

  try {
    monitor.webContents = event.sender;
    monitor.settled = true;
    monitor.reportProgress("canceled", {
      message: "Download canceled.",
    });
    clearDownloadTracking(monitor.torrent.infoHash);
    await destroyTorrent(monitor.torrent, Boolean(monitor.copyOnComplete));
    await removeTempFolder(monitor.tempFolderPath);
    finishActiveDownloadJob(monitor.torrent.infoHash);

    return { ok: true, status: "canceled" };
  } catch (error) {
    return { error: error.message, ok: false };
  }
});

ipcMain.handle("get-download-settings", () => ({
  downloadSpeedLimitBytesPerSecond,
  ok: true,
}));

ipcMain.handle("set-download-speed-limit", (event, bytesPerSecond) => {
  const requestedLimit = Number(bytesPerSecond);

  if (
    !Number.isFinite(requestedLimit) ||
    (requestedLimit !== -1 && requestedLimit <= 0)
  ) {
    return { error: "Invalid download speed limit", ok: false };
  }

  downloadSpeedLimitBytesPerSecond =
    requestedLimit < 0 ? -1 : Math.round(requestedLimit);
  torrentClient?.throttleDownload(downloadSpeedLimitBytesPerSecond);

  return {
    downloadSpeedLimitBytesPerSecond,
    ok: true,
  };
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

app.on("before-quit", async (event) => {
  if (isQuittingAfterCleanup) {
    return;
  }

  event.preventDefault();

  try {
    await Promise.allSettled([
      cleanupAllDownloads(),
      cleanupAllWatchSessions(),
    ]);
  } catch (error) {
    console.error("Could not clean up temporary sessions:", error);
  } finally {
    isQuittingAfterCleanup = true;
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
