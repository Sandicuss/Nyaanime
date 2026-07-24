const { app, BrowserWindow, ipcMain, dialog, nativeTheme } = require("electron");
const { constants: fsConstants } = require("fs");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFile, spawn } = require("child_process");
const { promisify } = require("util");
const { autoUpdater } = require("electron-updater");
const bundledFfmpegPath = require("ffmpeg-static");
const bundledFfprobePath = require("ffprobe-static").path;
const {
  addTorrentWithCancellation,
  calculatePlaybackPieceRange,
  calculateTorrentFilePieceRange,
  parseHttpByteRange,
  resetExpiredStalledTransferRecoveryBudget,
  resetTransferRecoveryState,
  shouldPrefetchWatchFile,
  shouldRecoverStalledTransfer,
} = require("./watch-utils.cjs");
const {
  createVerifiedLiveStats,
  parseNyaaRss,
} = require("./release-utils.cjs");
const {
  getUpdateErrorMessage,
  normalizeReleaseNotes,
  shouldIgnoreRepeatedUpdateAvailability,
  shouldStartUpdateCheck,
} = require("./update-utils.cjs");
const {
  areDownloadFileSelectionsEqual,
  createDownloadFileSelection,
  normalizeDownloadFileIndexes,
} = require("./download-selection.cjs");

const execFileAsync = promisify(execFile);

function getPackagedExecutablePath(executablePath) {
  if (!app.isPackaged || !executablePath) {
    return executablePath;
  }

  return executablePath.replace("app.asar", "app.asar.unpacked");
}

const ffmpegPath = getPackagedExecutablePath(bundledFfmpegPath);
const ffprobePath = getPackagedExecutablePath(bundledFfprobePath);

let WebTorrent = null;
let TrackerClient = null;
let torrentClient = null;
let mainWindow = null;
let updateCheckInterval = null;
const downloadLogIntervals = new Map();
const watchSessions = new Map();
const watchCleanupPromises = new Map();
const watchSessionCleanupPromises = new Map();
const watchInfoHashLocks = new Map();
const watchPreparationRequests = new Map();
const watchTorrentResources = new Map();
const downloadTerminalPromises = new WeakMap();
const downloadInfoHashes = new Set();
const downloadFileIndexes = new Map();
const torrentInspectionPromises = new Map();
const torrentMetadataCache = new Map();
const liveStatsCache = new Map();
const liveStatsPromises = new Map();
const liveStatsWaiters = [];
const nyaaSearchCache = new Map();
const nyaaSearchPromises = new Map();
const queuedDownloads = [];
let activeDownloadJob = null;
let activeLiveStatsRequests = 0;
let downloadSpeedLimitBytesPerSecond = -1;
let lastWindowActivationRecoveryAt = 0;
let nextDownloadQueueOrder = 0;
let isQuittingAfterCleanup = false;
let nextWatchSessionSerial = 0;
let nextWatchLeaseSerial = 0;
let nextWatchPreparationSerial = 0;
let updateState = {
  currentVersion: app.getVersion(),
  error: null,
  isPackaged: app.isPackaged,
  status: app.isPackaged ? "idle" : "disabled",
};

const SUBTITLE_SEGMENT_SECONDS = 10;
const SUBTITLE_SEGMENT_OVERLAP_SECONDS = 1;
const SUBTITLE_FAST_SEEK_PREROLL_SECONDS = 10;
const SUBTITLE_EXTRACTION_TIMEOUT_MILLISECONDS = 45 * 1000;
const MEDIA_PROBE_TIMEOUT_MILLISECONDS = 30 * 1000;
const WATCH_IDLE_GRACE_MILLISECONDS = 2 * 1000;
const WATCH_SERVER_CLOSE_TIMEOUT_MILLISECONDS = 1500;
const WATCH_TORRENT_DESTROY_TIMEOUT_MILLISECONDS = 3 * 1000;
const WATCH_PLAYBACK_LOOKAHEAD_BYTES = 16 * 1024 * 1024;
const WATCH_PLAYBACK_PRIORITY = 100;
const WATCH_BACKGROUND_DOWNLOAD_PRIORITY = 0;
const WATCH_PEER_REFRESH_INTERVAL_MILLISECONDS = 45 * 1000;
const STALLED_TRANSFER_MILLISECONDS = 12 * 1000;
const PEER_RECOVERY_COOLDOWN_MILLISECONDS = 20 * 1000;
const PEER_RECOVERY_BUDGET_RESET_MILLISECONDS = 2 * 60 * 1000;
const MAX_PEER_RECOVERY_ATTEMPTS = 3;
const WINDOW_ACTIVATION_RECOVERY_COOLDOWN_MILLISECONDS = 1000;
const LIVE_STATS_CACHE_MILLISECONDS = 2 * 60 * 1000;
const LIVE_STATS_FAILURE_CACHE_MILLISECONDS = 5 * 1000;
const METADATA_CACHE_MILLISECONDS = 10 * 60 * 1000;
const MAX_CONCURRENT_LIVE_STATS_REQUESTS = 2;
const TORRENT_METADATA_TIMEOUT_MILLISECONDS = 90 * 1000;
const TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS = 15 * 1000;
const NYAA_SEARCH_TIMEOUT_MILLISECONDS = 15 * 1000;
const NYAA_SEARCH_CACHE_MILLISECONDS = 2 * 60 * 1000;
const UPDATE_CHECK_INTERVAL_MILLISECONDS = 4 * 60 * 60 * 1000;
const UPDATE_STARTUP_DELAY_MILLISECONDS = 15 * 1000;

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
    job.startPromise = startQueuedDownload(job);
    const response = await job.startPromise;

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
  } finally {
    job.startPromise = null;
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

function requestFreshTorrentPeers(torrent, numwant = 80) {
  if (!torrent || torrent.destroyed) {
    return;
  }

  try {
    torrent.discovery?.tracker?.start?.();
  } catch {
    // This tracker may already be running or shutting down.
  }

  try {
    torrent.discovery?.tracker?.update?.({ numwant });
  } catch {
    // Other discovery mechanisms can still provide peers.
  }

  try {
    torrent.discovery?._dhtAnnounce?.();
  } catch {
    // DHT may be disabled or temporarily unavailable.
  }
}

function kickstartDownload(torrent) {
  if (!torrent || torrent.destroyed) {
    return;
  }

  torrent.resume();
  requestFreshTorrentPeers(torrent);
}

function createUserDownloadStoragePolicy() {
  return {
    destroyStoreOnFinalRelease: false,
    ownsTempFolder: false,
    storeKind: "user",
    tempFolderPath: null,
  };
}

function createTemporaryDownloadStoragePolicy(tempFolderPath) {
  return {
    destroyStoreOnFinalRelease: true,
    ownsTempFolder: true,
    storeKind: "temp",
    tempFolderPath,
  };
}

function applyStoragePolicy(target, storagePolicy) {
  target.destroyStoreOnFinalRelease =
    storagePolicy.destroyStoreOnFinalRelease;
  target.ownsTempFolder = storagePolicy.ownsTempFolder;
  target.storeKind = storagePolicy.storeKind;
  target.tempFolderPath = storagePolicy.tempFolderPath;
}

function getDownloadStoragePolicyForTorrent(torrent) {
  const infoHash = torrent?.infoHash;
  const monitor = infoHash ? downloadLogIntervals.get(infoHash) : null;

  if (monitor?.torrent === torrent && monitor.storagePolicy) {
    return monitor.storagePolicy;
  }

  if (activeDownloadJob?.torrent === torrent && activeDownloadJob.storagePolicy) {
    return activeDownloadJob.storagePolicy;
  }

  return createUserDownloadStoragePolicy();
}

function getWatchTorrentResourceForTorrent(torrent) {
  if (!torrent?.infoHash) {
    return null;
  }

  const resource = watchTorrentResources.get(torrent.infoHash);

  if (
    !resource ||
    resource.torrent !== torrent ||
    resource.cleanupPromise ||
    torrent.destroyed
  ) {
    return null;
  }

  return resource;
}

function watchResourceHasPlaybackUsers(resource) {
  return Boolean(
    resource &&
      (resource.preparationCount > 0 || resource.sessionIds.size > 0),
  );
}

function claimDownloadTorrentRole(torrent, storagePolicy) {
  if (!torrent || torrent.destroyed) {
    return null;
  }

  downloadTerminalPromises.delete(torrent);

  const resource = getWatchTorrentResourceForTorrent(torrent);

  if (!resource) {
    return null;
  }

  if (!resource.downloadActive) {
    clearWatchBackgroundDownloadSelections(resource);
  }

  resource.cleanupRequested = false;
  resource.downloadActive = true;
  resource.lifetimeManaged = true;
  resource.ownsTorrent = false;
  applyStoragePolicy(resource, storagePolicy);

  for (const sessionId of resource.sessionIds) {
    const session = watchSessions.get(sessionId);

    if (session) {
      session.ownsTorrent = false;
      session.tempFolderPath = storagePolicy.tempFolderPath;
    }
  }

  return resource;
}

function pauseTorrentForInactiveWatchResource(resource) {
  if (
    !resource?.downloadActive ||
    watchResourceHasPlaybackUsers(resource) ||
    resource.torrent.destroyed
  ) {
    return;
  }

  const monitor = downloadLogIntervals.get(resource.infoHash);

  if (monitor?.torrent === resource.torrent && monitor.status === "paused") {
    resource.torrent.pause();
  }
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
    const selectedFiles = selectedFile.files ?? [selectedFile];

    for (const file of selectedFiles) {
      await copyTorrentFileToFolder(
        torrent,
        file,
        folderPath,
        selectedFiles.length === 1 ? path.basename(file.name) : file.path,
      );
    }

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

function releaseDownloadTorrentRole(
  torrent,
  selectedFile,
  storagePolicy = createUserDownloadStoragePolicy(),
) {
  if (!torrent) {
    return Promise.resolve({ ok: true });
  }

  const existingFinalization = downloadTerminalPromises.get(torrent);

  if (existingFinalization) {
    return existingFinalization;
  }

  const finalize = async () => {
    deselectDownloadContent(torrent, selectedFile);

    const resource = getWatchTorrentResourceForTorrent(torrent);

    if (resource) {
      resource.downloadActive = false;
      resource.lifetimeManaged = true;
      resource.ownsTorrent = true;
      applyStoragePolicy(resource, storagePolicy);

      for (const sessionId of resource.sessionIds) {
        const session = watchSessions.get(sessionId);

        if (session) {
          session.ownsTorrent = true;
          session.tempFolderPath = storagePolicy.tempFolderPath;
        }
      }

      rebuildWatchBackgroundDownloadSelections(resource);

      if (watchResourceHasPlaybackUsers(resource) && !torrent.destroyed) {
        torrent.resume();
      }

      await cleanupWatchTorrentResource(resource);

      return {
        ok: true,
        retainedForWatch: watchResourceHasPlaybackUsers(resource),
      };
    }

    let cleanupError = null;

    try {
      await destroyTorrent(torrent, storagePolicy.destroyStoreOnFinalRelease);
    } catch (error) {
      cleanupError = error;
    }

    if (storagePolicy.ownsTempFolder) {
      try {
        await removeTempFolder(storagePolicy.tempFolderPath);
      } catch (error) {
        cleanupError ??= error;
      }
    }

    if (cleanupError) {
      throw cleanupError;
    }

    return { ok: true, retainedForWatch: false };
  };
  const infoHash = torrent.infoHash;
  const finalizationPromise = infoHash
    ? runWithWatchInfoHashLock(infoHash, finalize)
    : finalize();

  downloadTerminalPromises.set(torrent, finalizationPromise);

  return finalizationPromise;
}

function finalizeDownloadMonitor(progressMonitor, outcome) {
  if (progressMonitor.finalizePromise) {
    return progressMonitor.finalizePromise;
  }

  const finalizationPromise = (async () => {
    progressMonitor.settled = true;
    clearInterval(progressMonitor.interval);
    progressMonitor.doneEmitter?.removeListener(
      "done",
      progressMonitor.handleDone,
    );
    progressMonitor.torrent.removeListener(
      "error",
      progressMonitor.handleError,
    );

    if (outcome.status === "complete") {
      try {
        if (progressMonitor.copyOnComplete) {
          progressMonitor.reportProgress("saving", {
            message: "Copying the finished file to your selected folder...",
          });
          await copyCompletedDownload(
            progressMonitor.torrent,
            progressMonitor.selectedFile,
            progressMonitor.copyOnComplete.folderPath,
          );
        }

        progressMonitor.reportProgress("complete", {
          message: "Download complete.",
        });
      } catch (error) {
        progressMonitor.reportProgress("error", {
          message: error.message || "Could not finish this download.",
        });
        console.error("Could not finish completed download:", error);
      }
    } else {
      progressMonitor.reportProgress(outcome.status, {
        message: outcome.message,
      });
    }

    clearDownloadTracking(progressMonitor.torrent.infoHash);

    try {
      await releaseDownloadTorrentRole(
        progressMonitor.torrent,
        progressMonitor.selectedFile,
        progressMonitor.storagePolicy,
      );
    } catch (error) {
      console.error("Could not clean up finished download:", error);
    } finally {
      finishActiveDownloadJob(progressMonitor.torrent.infoHash);
    }

    return { ok: true, status: outcome.status };
  })();

  progressMonitor.finalizePromise = finalizationPromise;

  return finalizationPromise;
}

function updateTransferProgressState(state, downloaded, now) {
  const downloadedBytes = Math.max(0, Number(downloaded) || 0);

  if (downloadedBytes > state.lastDownloadedBytes) {
    state.lastProgressAt = now;
    state.peerRecoveryAttempts = 0;
  }

  state.lastDownloadedBytes = downloadedBytes;
}

function maybeRecoverStalledDownload(progressMonitor) {
  const torrent = progressMonitor.torrent;

  if (!torrent || torrent.destroyed) {
    return;
  }

  const selectedFile = progressMonitor.selectedFile;
  const downloaded = selectedFile?.downloaded ?? torrent.downloaded;
  const complete = selectedFile?.done ?? torrent.done;
  const now = Date.now();

  updateTransferProgressState(progressMonitor, downloaded, now);
  resetExpiredStalledTransferRecoveryBudget(progressMonitor, {
    maxRecoveryAttempts: MAX_PEER_RECOVERY_ATTEMPTS,
    now,
    recoveryResetMs: PEER_RECOVERY_BUDGET_RESET_MILLISECONDS,
  });

  if (
    !shouldRecoverStalledTransfer({
      active: progressMonitor.status === "downloading",
      complete,
      lastProgressAt: progressMonitor.lastProgressAt,
      lastRecoveryAt: progressMonitor.lastPeerRecoveryAt,
      maxRecoveryAttempts: MAX_PEER_RECOVERY_ATTEMPTS,
      now,
      recoveryAttempts: progressMonitor.peerRecoveryAttempts,
      recoveryCooldownMs: PEER_RECOVERY_COOLDOWN_MILLISECONDS,
      stallAfterMs: STALLED_TRANSFER_MILLISECONDS,
    })
  ) {
    return;
  }

  progressMonitor.lastPeerRecoveryAt = now;
  progressMonitor.peerRecoveryAttempts += 1;
  torrent.resume();
  requestFreshTorrentPeers(torrent, 150);
  console.warn(
    `Download stalled; refreshing peer discovery (${progressMonitor.peerRecoveryAttempts}/${MAX_PEER_RECOVERY_ATTEMPTS}) for ${torrent.infoHash}`,
  );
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

    if (options.storagePolicy) {
      monitor.storagePolicy = options.storagePolicy;
    }

    claimDownloadTorrentRole(torrent, monitor.storagePolicy);
    monitor.reportProgress();
    return monitor;
  }

  const storagePolicy =
    options.storagePolicy ?? createUserDownloadStoragePolicy();
  const progressMonitor = {
    copyOnComplete: options.copyOnComplete ?? null,
    destinationFolderPath: options.destinationFolderPath ?? "",
    doneEmitter: selectedFile?.files ? null : (selectedFile ?? torrent),
    finalizePromise: null,
    handleDone: null,
    handleError: null,
    interval: null,
    lastDownloadedBytes:
      selectedFile?.downloaded ?? torrent.downloaded ?? 0,
    lastPeerRecoveryAt: 0,
    lastProgressAt: Date.now(),
    magnetUri: options.magnetUri ?? torrent.magnetURI,
    message: options.message ?? "",
    peerRecoveryAttempts: 0,
    queueOrder: options.queueOrder ?? null,
    selectedFile,
    settled: false,
    status: "downloading",
    storagePolicy,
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
        staged: progressMonitor.storagePolicy.storeKind === "temp",
        ...details,
      },
    );
  };
  progressMonitor.handleDone = () => {
    void finalizeDownloadMonitor(progressMonitor, {
      status: "complete",
    });
  };
  progressMonitor.handleError = (error) => {
    console.error("Download error:", error);
    void finalizeDownloadMonitor(progressMonitor, {
      message: "The download stopped because of an error.",
      status: "error",
    });
  };

  claimDownloadTorrentRole(torrent, storagePolicy);
  progressMonitor.reportProgress();

  progressMonitor.interval = setInterval(() => {
    if (
      progressMonitor.selectedFile?.done ||
      (!progressMonitor.selectedFile && torrent.done)
    ) {
      progressMonitor.handleDone();
      return;
    }

    maybeRecoverStalledDownload(progressMonitor);
    progressMonitor.reportProgress();
  }, 1000);
  downloadLogIntervals.set(key, progressMonitor);

  if (selectedFile?.done || (!selectedFile && torrent.done)) {
    progressMonitor.handleDone();
    return progressMonitor;
  }

  progressMonitor.doneEmitter?.once("done", progressMonitor.handleDone);
  torrent.once("error", progressMonitor.handleError);

  return progressMonitor;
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
  const startingJob = activeDownloadJob;

  queuedDownloads.splice(0, queuedDownloads.length);

  if (startingJob) {
    startingJob.cancelRequested = true;
    startingJob.abortController.abort();
    startingJob.cancelStart?.();
  }

  await Promise.allSettled(
    monitors.map(async (monitor) => {
      if (!monitor.torrent || seenTorrents.has(monitor.torrent)) {
        return;
      }

      seenTorrents.add(monitor.torrent);
      await finalizeDownloadMonitor(monitor, {
        message: "Download stopped while the app closed.",
        status: "canceled",
      });
    }),
  );

  if (
    startingJob?.torrent &&
    !seenTorrents.has(startingJob.torrent)
  ) {
    await releaseDownloadTorrentRole(
      startingJob.torrent,
      null,
      startingJob.storagePolicy,
    );
  }

  if (startingJob?.startPromise) {
    await waitForPromisesWithTimeout(
      [startingJob.startPromise],
      WATCH_TORRENT_DESTROY_TIMEOUT_MILLISECONDS,
    );
  }

  downloadLogIntervals.clear();
  downloadInfoHashes.clear();
  downloadFileIndexes.clear();
  activeDownloadJob = null;
}

async function getLiveReleaseStats(release, forceRefresh = false) {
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

    if (!forceRefresh && cachedStats?.expiresAt > Date.now()) {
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
          ...createVerifiedLiveStats(bestResult),
          infoHash,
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
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, "icon.png")
    : path.join(__dirname, "..", "src", "assets", "cat-logo-icon.png");

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    autoHideMenuBar: true,
    backgroundColor: "#0f1012",
    icon: iconPath,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#0f1012",
      symbolColor: "#f4f2ed",
      height: 34,
    },

    webPreferences: {
      backgroundThrottling: false,
      preload: `${__dirname}/preload.cjs`,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.on("focus", recoverActiveTransfersAfterWindowActivation);
  mainWindow.on("restore", recoverActiveTransfersAfterWindowActivation);
  mainWindow.on("show", recoverActiveTransfersAfterWindowActivation);

  if (app.isPackaged) {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  } else {
    mainWindow.loadURL(
      process.env.VITE_DEV_SERVER_URL || "http://localhost:5173",
    );
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function sendUpdateState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("app-update-state", { ...updateState });
  }
}

function setUpdateState(patch) {
  updateState = {
    ...updateState,
    ...patch,
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
  };
  sendUpdateState();

  return { ...updateState };
}

function hasUpdateBlockingActivity() {
  return Boolean(
    activeDownloadJob ||
      downloadInfoHashes.size > 0 ||
      watchSessions.size > 0 ||
      watchPreparationRequests.size > 0,
  );
}

async function checkForAppUpdates(manual = false) {
  if (!app.isPackaged) {
    return setUpdateState({
      error: null,
      manual,
      status: "disabled",
    });
  }

  if (!shouldStartUpdateCheck(updateState)) {
    return { ...updateState };
  }

  setUpdateState({
    error: null,
    manual,
    status: "checking",
  });

  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    setUpdateState({
      error: getUpdateErrorMessage(error),
      status: "error",
    });
  }

  return { ...updateState };
}

function configureAutoUpdater() {
  if (!app.isPackaged) {
    return;
  }

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;

  autoUpdater.on("update-available", (info) => {
    if (
      shouldIgnoreRepeatedUpdateAvailability(
        updateState,
        info.version,
      )
    ) {
      return;
    }

    setUpdateState({
      error: null,
      progressPercent: 0,
      releaseDate: info.releaseDate ?? null,
      releaseName: info.releaseName ?? null,
      releaseNotes: normalizeReleaseNotes(info.releaseNotes),
      status: "available",
      version: info.version,
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    setUpdateState({
      error: null,
      releaseDate: info?.releaseDate ?? null,
      releaseName: null,
      releaseNotes: "",
      status: "current",
      version: info?.version ?? app.getVersion(),
    });
  });

  autoUpdater.on("download-progress", (progress) => {
    setUpdateState({
      bytesPerSecond: progress.bytesPerSecond ?? 0,
      progressPercent: progress.percent ?? 0,
      status: "downloading",
      transferred: progress.transferred ?? 0,
      total: progress.total ?? 0,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    setUpdateState({
      error: null,
      progressPercent: 100,
      releaseDate: info.releaseDate ?? updateState.releaseDate ?? null,
      releaseName: info.releaseName ?? updateState.releaseName ?? null,
      releaseNotes:
        normalizeReleaseNotes(info.releaseNotes) ||
        updateState.releaseNotes ||
        "",
      status: "downloaded",
      version: info.version,
    });
  });

  autoUpdater.on("error", (error) => {
    setUpdateState({
      error: getUpdateErrorMessage(error),
      status: "error",
    });
  });

  setTimeout(() => {
    checkForAppUpdates(false);
  }, UPDATE_STARTUP_DELAY_MILLISECONDS);
  updateCheckInterval = setInterval(() => {
    checkForAppUpdates(false);
  }, UPDATE_CHECK_INTERVAL_MILLISECONDS);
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

async function readTorrentFileAsText(file, session) {
  const chunks = [];
  const stream = file.createReadStream();

  session?.activeStreams?.add(stream);

  try {
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
  } finally {
    session?.activeStreams?.delete(stream);

    if (typeof stream.destroy === "function" && !stream.destroyed) {
      stream.destroy();
    }
  }

  return Buffer.concat(chunks).toString("utf8");
}

function getWatchConsumerUrl(session, consumer) {
  const consumerUrl = new URL(session.streamUrl);

  consumerUrl.searchParams.set("consumer", consumer);

  return consumerUrl.toString();
}

async function inspectMediaStreams(session) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, MEDIA_PROBE_TIMEOUT_MILLISECONDS);

  session.mediaProbeController = controller;

  try {
    const { stdout } = await execFileAsync(
      ffprobePath,
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        getWatchConsumerUrl(session, "probe"),
      ],
      {
        maxBuffer: 10 * 1024 * 1024,
        signal: controller.signal,
        windowsHide: true,
      },
    );

    return JSON.parse(stdout);
  } catch (error) {
    if (timedOut) {
      throw new Error("Embedded subtitle inspection timed out");
    }

    if (controller.signal.aborted) {
      const canceledError = new Error("Embedded subtitle inspection was canceled");

      canceledError.code = "MEDIA_PROBE_CANCELED";
      throw canceledError;
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);

    if (session.mediaProbeController === controller) {
      session.mediaProbeController = null;
    }
  }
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
      processTask.canceled = true;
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
      session.subtitleProcesses.delete(processTask);

      if (!settled) {
        settled = true;
        clearTimeout(timeoutId);
        reject(error);
      }
    });

    ffmpegProcess.on("close", (code) => {
      session.subtitleProcesses.delete(processTask);

      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeoutId);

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

function cancelAllSubtitleSegmentProcesses(session) {
  for (const processTask of session.subtitleProcesses) {
    processTask.canceled = true;
    processTask.process.kill();

    if (processTask.cacheKey) {
      session.subtitleSegmentPromises.delete(processTask.cacheKey);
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
        getWatchConsumerUrl(session, "subtitle"),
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
    const probeData = await inspectMediaStreams(session);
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

function getWatchSessionResponse(session, leaseId = null, requestId = null) {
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
    fileDownloaded: session.selectedFile?.downloaded ?? 0,
    fileProgress: session.selectedFile?.progress ?? 0,
    connectedSeeders: getConnectedSeederCount(session.torrent),
    downloadSpeed: session.torrent.downloadSpeed ?? 0,
    leaseId,
    numPeers: session.torrent.numPeers ?? 0,
    requestId,
    subtitles,
    embeddedSubtitleStatus: session.embeddedSubtitleStatus ?? "idle",
    mediaDuration: session.mediaDuration,
    subtitleSegmentDuration: SUBTITLE_SEGMENT_SECONDS,
    tempFolderPath: session.tempFolderPath,
    streamUrl: session.streamUrl,
    uploaded: session.torrent.uploaded ?? 0,
    uploadSpeed: session.torrent.uploadSpeed ?? 0,
  };
}

function destroyTorrent(torrent, destroyStore) {
  return new Promise((resolve, reject) => {
    if (!torrent || torrent.destroyed) {
      resolve();
      return;
    }

    let settled = false;
    const finish = (error) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeoutId);

      if (error) {
        reject(error);
        return;
      }

      resolve();
    };
    const timeoutId = setTimeout(() => {
      finish(new Error("Torrent cleanup timed out"));
    }, WATCH_TORRENT_DESTROY_TIMEOUT_MILLISECONDS);

    timeoutId.unref?.();

    try {
      torrent.destroy({ destroyStore }, finish);
    } catch (error) {
      finish(error);
    }
  });
}

function closeServer(server, sockets = new Set()) {
  return new Promise((resolve) => {
    if (!server) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeoutId);
      resolve();
    };
    const timeoutId = setTimeout(() => {
      server.closeAllConnections?.();

      for (const socket of sockets) {
        socket.destroy();
      }

      finish();
    }, WATCH_SERVER_CLOSE_TIMEOUT_MILLISECONDS);

    timeoutId.unref?.();

    for (const socket of sockets) {
      if (!socket.destroyed) {
        socket.end();
      }
    }

    if (!server.listening) {
      finish();
      return;
    }

    server.close(finish);
    server.closeIdleConnections?.();
  });
}

function sendWatchFileProgress(session) {
  maybeRecoverStalledWatch(session);

  const payload = {
    complete: session.selectedFile.done,
    connectedSeeders: getConnectedSeederCount(session.torrent),
    downloadSpeed: session.torrent.downloadSpeed ?? 0,
    downloaded: session.selectedFile.downloaded,
    fileIndex: session.fileIndex,
    fileName: session.fileName,
    fileSize: session.fileSize,
    numPeers: session.torrent.numPeers ?? 0,
    progress: session.selectedFile.progress,
    sessionId: session.sessionId,
    totalSize: session.selectedFile.length,
    uploaded: session.torrent.uploaded ?? 0,
    uploadSpeed: session.torrent.uploadSpeed ?? 0,
  };
  const recipients = new Set(
    Array.from(session.leases?.values() ?? [], (lease) => lease.webContents),
  );

  for (const webContents of recipients) {
    if (webContents && !webContents.isDestroyed()) {
      webContents.send("watch-file-progress", payload);
    }
  }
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

function createWatchLeaseId(session) {
  nextWatchLeaseSerial += 1;

  return `lease-${session.sessionId}-${nextWatchLeaseSerial}`;
}

function addWatchSessionLease(session, webContents) {
  clearTimeout(session.idleCleanupTimer);
  session.idleCleanupTimer = null;

  const leaseId = createWatchLeaseId(session);
  const lease = {
    createdAt: Date.now(),
    handleWebContentsDestroyed: null,
    webContents,
  };
  const handleWebContentsDestroyed = () => {
    void releaseWatchSession(session.sessionId, leaseId, null, {
      immediate: true,
    }).catch((error) => {
      console.error(
        `Could not release watch lease ${leaseId} after its window closed:`,
        error,
      );
    });
  };

  lease.handleWebContentsDestroyed = handleWebContentsDestroyed;
  session.leases.set(leaseId, lease);
  webContents.once("destroyed", handleWebContentsDestroyed);
  session.consumerCount = session.leases.size;
  session.webContents = webContents;
  rebuildWatchBackgroundDownloadSelections(session.resource);
  sendWatchFileProgress(session);

  return leaseId;
}

function getWatchLeaseIdForWebContents(session, webContents) {
  if (!webContents) {
    return null;
  }

  for (const [leaseId, lease] of session.leases) {
    if (lease.webContents?.id === webContents.id) {
      return leaseId;
    }
  }

  return null;
}

async function releaseWatchSession(
  sessionId,
  leaseId,
  webContents,
  options = {},
) {
  const session = watchSessions.get(sessionId);

  if (!session) {
    return { ok: true };
  }

  let leaseToRelease = leaseId;

  if (typeof leaseToRelease !== "string" || !leaseToRelease) {
    leaseToRelease = getWatchLeaseIdForWebContents(session, webContents);
  }

  const lease = leaseToRelease ? session.leases.get(leaseToRelease) : null;

  if (!lease) {
    return { alreadyReleased: true, ok: true };
  }

  if (lease && webContents && lease.webContents?.id !== webContents.id) {
    return { error: "Watch session lease was not found", ok: false };
  }

  if (leaseToRelease) {
    lease.webContents?.removeListener(
      "destroyed",
      lease.handleWebContentsDestroyed,
    );
    session.leases.delete(leaseToRelease);
  }

  session.consumerCount = session.leases.size;
  rebuildWatchBackgroundDownloadSelections(session.resource);

  if (session.consumerCount > 0) {
    return {
      activeConsumers: session.consumerCount,
      ok: true,
    };
  }

  if (options.immediate) {
    clearTimeout(session.idleCleanupTimer);
    session.idleCleanupTimer = null;
    return cleanupWatchSession(sessionId);
  }

  if (session.idleCleanupTimer) {
    return {
      alreadyReleased: true,
      cleanupDelayMilliseconds: WATCH_IDLE_GRACE_MILLISECONDS,
      retained: true,
      ok: true,
    };
  }

  clearTimeout(session.idleCleanupTimer);

  session.idleCleanupTimer = setTimeout(() => {
    cleanupWatchSession(sessionId).catch((error) => {
      console.error(`Could not clean up watch session ${sessionId}:`, error);
    });
  }, WATCH_IDLE_GRACE_MILLISECONDS);
  session.idleCleanupTimer.unref?.();

  return {
    cleanupDelayMilliseconds: WATCH_IDLE_GRACE_MILLISECONDS,
    retained: true,
    ok: true,
  };
}

function destroyWatchSessionStreams(session) {
  cancelSupersededPlayerStreams(session);

  for (const stream of session.activeStreams) {
    if (typeof stream.destroy === "function" && !stream.destroyed) {
      stream.destroy();
    }
  }

  session.activeStreams.clear();
  session.playerStreams.clear();
}

function cancelWatchSessionProcesses(session) {
  session.mediaProbeController?.abort();

  for (const processTask of session.subtitleProcesses) {
    processTask.canceled = true;
    processTask.process.kill();
  }
}

async function waitForPromisesWithTimeout(promises, timeoutMilliseconds) {
  if (promises.length === 0) {
    return;
  }

  let timeoutId = null;

  await Promise.race([
    Promise.allSettled(promises),
    new Promise((resolve) => {
      timeoutId = setTimeout(resolve, timeoutMilliseconds);
      timeoutId.unref?.();
    }),
  ]);
  clearTimeout(timeoutId);
}

async function cleanupWatchTorrentResource(resource) {
  if (!resource) {
    return { ok: true };
  }

  if (resource.cleanupPromise) {
    return resource.cleanupPromise;
  }

  if (
    resource.preparationCount > 0 ||
    resource.sessionIds.size > 0 ||
    resource.downloadActive
  ) {
    resource.cleanupRequested = true;
    pauseTorrentForInactiveWatchResource(resource);
    return { deferred: true, ok: true };
  }

  if (watchTorrentResources.get(resource.infoHash) === resource) {
    watchTorrentResources.delete(resource.infoHash);
  }

  if (!resource.lifetimeManaged) {
    return { ok: true };
  }

  const cleanupPromise = (async () => {
    let cleanupError = null;

    try {
      await destroyTorrent(
        resource.torrent,
        resource.destroyStoreOnFinalRelease,
      );
    } catch (error) {
      cleanupError = error;
    }

    if (resource.ownsTempFolder) {
      try {
        await removeTempFolder(resource.tempFolderPath);
      } catch (error) {
        cleanupError ??= error;
      }
    }

    if (cleanupError) {
      throw cleanupError;
    }

    return { ok: true };
  })();

  resource.cleanupPromise = cleanupPromise;
  watchCleanupPromises.set(resource.infoHash, cleanupPromise);

  try {
    return await cleanupPromise;
  } finally {
    if (watchCleanupPromises.get(resource.infoHash) === cleanupPromise) {
      watchCleanupPromises.delete(resource.infoHash);
    }
  }
}

async function cleanupWatchSession(sessionId, options = {}) {
  const existingCleanup = watchSessionCleanupPromises.get(sessionId);

  if (existingCleanup) {
    return existingCleanup.promise;
  }

  const session = watchSessions.get(sessionId);

  if (!session) {
    return { ok: true };
  }

  if (session.cleanupPromise) {
    return session.cleanupPromise;
  }

  watchSessions.delete(sessionId);
  session.resource?.sessionIds.delete(sessionId);
  rebuildWatchBackgroundDownloadSelections(session.resource);
  clearInterval(session.watchProgressInterval);
  clearTimeout(session.idleCleanupTimer);

  for (const lease of session.leases.values()) {
    lease.webContents?.removeListener(
      "destroyed",
      lease.handleWebContentsDestroyed,
    );
  }

  session.leases.clear();
  session.consumerCount = 0;

  const cleanupPromise = (async () => {
    cancelWatchSessionProcesses(session);
    destroyWatchSessionStreams(session);

    clearPlaybackLookahead(session);

    const pendingWork = [
      ...Array.from(
        session.subtitleSegmentPromises.values(),
        (request) => request.promise,
      ),
    ];

    if (session.embeddedSubtitlePromise) {
      pendingWork.push(session.embeddedSubtitlePromise);
    }

    await Promise.all([
      closeServer(session.server, session.serverSockets),
      waitForPromisesWithTimeout(
        pendingWork,
        WATCH_SERVER_CLOSE_TIMEOUT_MILLISECONDS,
      ),
    ]);

    if (session.savePromise) {
      await Promise.allSettled([session.savePromise]);
    }

    session.server = null;

    if (!options.skipResourceCleanup) {
      await cleanupWatchTorrentResource(session.resource);
    }

    return { ok: true };
  })();

  session.cleanupPromise = cleanupPromise;
  const cleanupRecord = {
    infoHash: session.torrent?.infoHash ?? null,
    promise: cleanupPromise,
  };

  watchSessionCleanupPromises.set(sessionId, cleanupRecord);

  try {
    return await cleanupPromise;
  } finally {
    if (watchSessionCleanupPromises.get(sessionId) === cleanupRecord) {
      watchSessionCleanupPromises.delete(sessionId);
    }
  }
}

async function promoteWatchSessionToDownload(
  session,
  webContents,
  storagePolicy,
) {
  const resource = session.resource;

  if (resource) {
    claimDownloadTorrentRole(resource.torrent, storagePolicy);
  }

  session.webContents = webContents;

  return session;
}

async function cleanupAllWatchSessions() {
  for (const preparation of watchPreparationRequests.values()) {
    cancelWatchPreparationRequest(
      preparation,
      new Error("Watch preparation canceled during cleanup"),
    );
  }

  await Promise.allSettled(
    Array.from(
      watchPreparationRequests.values(),
      (preparation) => preparation.completionPromise,
    ).filter(Boolean),
  );

  const sessionIds = Array.from(watchSessions.keys());
  const cleanupResults = await Promise.allSettled(
    sessionIds.map((sessionId) => cleanupWatchSession(sessionId)),
  );

  cleanupResults.push(
    ...(await Promise.allSettled(
      Array.from(
        watchSessionCleanupPromises.values(),
        (cleanup) => cleanup.promise,
      ),
    )),
  );
  cleanupResults.push(
    ...(await Promise.allSettled(
      Array.from(watchTorrentResources.values(), (resource) =>
        cleanupWatchTorrentResource(resource),
      ),
    )),
  );
  cleanupResults.push(
    ...(await Promise.allSettled(Array.from(watchCleanupPromises.values()))),
  );

  const failure = cleanupResults.find((result) => result.status === "rejected");

  if (failure) {
    throw failure.reason;
  }
}

function cancelSupersededPlayerStreams(session) {
  for (const streamTask of Array.from(session.playerStreams)) {
    streamTask.cancel();
  }

  session.playerStreams.clear();
}

function refreshWatchPeerDiscovery(
  session,
  { force = false, numwant = 80 } = {},
) {
  if (
    !force &&
    Date.now() - session.lastPeerDiscoveryRefreshAt <
      WATCH_PEER_REFRESH_INTERVAL_MILLISECONDS
  ) {
    return;
  }

  session.lastPeerDiscoveryRefreshAt = Date.now();
  requestFreshTorrentPeers(session.torrent, numwant);
}

function clearWatchBackgroundDownloadSelections(resource) {
  const selections = resource?.watchBackgroundSelections;
  const torrent = resource?.torrent;

  if (!(selections instanceof Map)) {
    return;
  }

  if (
    torrent &&
    !torrent.destroyed &&
    typeof torrent._deselect === "function"
  ) {
    for (const selection of selections.values()) {
      try {
        torrent._deselect(
          selection.startPiece,
          selection.endPiece,
          false,
        );
      } catch {
        // A completed selection may already have been garbage-collected.
      }
    }
  }

  selections.clear();
}

function rebuildWatchBackgroundDownloadSelections(resource) {
  if (!resource) {
    return 0;
  }

  resource.watchBackgroundSelections ??= new Map();
  clearWatchBackgroundDownloadSelections(resource);

  const { torrent } = resource;

  if (
    resource.downloadActive ||
    !torrent ||
    torrent.destroyed ||
    typeof torrent._select !== "function"
  ) {
    return 0;
  }

  for (const sessionId of resource.sessionIds) {
    const session = watchSessions.get(sessionId);

    if (
      !session ||
      !shouldPrefetchWatchFile({
        complete: session.selectedFile.done,
        consumerCount: session.leases.size,
        downloadActive: resource.downloadActive,
      })
    ) {
      continue;
    }

    const pieceRange = calculateTorrentFilePieceRange({
      fileOffset: session.selectedFile.offset,
      fileSize: session.selectedFile.length,
      pieceCount: torrent.pieces?.length,
      pieceLength: torrent.pieceLength,
    });

    if (!pieceRange) {
      continue;
    }

    const selectionKey =
      `${pieceRange.startPiece}:${pieceRange.endPiece}`;

    resource.watchBackgroundSelections.set(selectionKey, pieceRange);
  }

  for (const selection of resource.watchBackgroundSelections.values()) {
    try {
      torrent._select(
        selection.startPiece,
        selection.endPiece,
        WATCH_BACKGROUND_DOWNLOAD_PRIORITY,
        null,
        false,
      );
    } catch {
      resource.watchBackgroundSelections.clear();
      return 0;
    }
  }

  if (resource.watchBackgroundSelections.size > 0) {
    torrent.resume();
  }

  return resource.watchBackgroundSelections.size;
}

function maybeRecoverStalledWatch(session) {
  const torrent = session.torrent;

  if (!torrent || torrent.destroyed) {
    return;
  }

  const now = Date.now();

  updateTransferProgressState(
    session,
    session.selectedFile.downloaded,
    now,
  );
  resetExpiredStalledTransferRecoveryBudget(session, {
    maxRecoveryAttempts: MAX_PEER_RECOVERY_ATTEMPTS,
    now,
    recoveryResetMs: PEER_RECOVERY_BUDGET_RESET_MILLISECONDS,
  });
  const backgroundPrefetchActive = shouldPrefetchWatchFile({
    complete: session.selectedFile.done,
    consumerCount: session.leases.size,
    downloadActive: session.resource?.downloadActive,
  });

  if (
    !shouldRecoverStalledTransfer({
      active:
        session.leases.size > 0 &&
        (session.playerStreams.size > 0 || backgroundPrefetchActive),
      complete: session.selectedFile.done,
      lastProgressAt: session.lastProgressAt,
      lastRecoveryAt: session.lastPeerRecoveryAt,
      maxRecoveryAttempts: MAX_PEER_RECOVERY_ATTEMPTS,
      now,
      recoveryAttempts: session.peerRecoveryAttempts,
      recoveryCooldownMs: PEER_RECOVERY_COOLDOWN_MILLISECONDS,
      stallAfterMs: STALLED_TRANSFER_MILLISECONDS,
    })
  ) {
    return;
  }

  session.lastPeerRecoveryAt = now;
  session.peerRecoveryAttempts += 1;
  torrent.resume();

  const activePlayerStream = Array.from(session.playerStreams).at(-1);

  if (activePlayerStream) {
    const pieceRange = calculatePlaybackPieceRange({
      fileOffset: session.selectedFile.offset,
      fileSize: session.selectedFile.length,
      lookaheadBytes: WATCH_PLAYBACK_LOOKAHEAD_BYTES,
      pieceCount: torrent.pieces?.length,
      pieceLength: torrent.pieceLength,
      requestedEnd: activePlayerStream.end,
      start: activePlayerStream.start,
    });

    if (pieceRange) {
      try {
        torrent.critical(
          pieceRange.startPiece,
          Math.min(pieceRange.endPiece, pieceRange.startPiece + 7),
        );
      } catch {
        // The active stream may have changed while recovery was running.
      }
    }
  } else {
    prioritizeNextMissingPieces(torrent, session.selectedFile);
  }

  refreshWatchPeerDiscovery(session, {
    force: true,
    numwant: 150,
  });
  console.warn(
    `Playback stalled; refreshing peer discovery (${session.peerRecoveryAttempts}/${MAX_PEER_RECOVERY_ATTEMPTS}) for ${torrent.infoHash}`,
  );
}

function prioritizeNextMissingPieces(torrent, selectedFile = null) {
  if (
    !torrent ||
    torrent.destroyed ||
    !Array.isArray(torrent.pieces) ||
    torrent.pieces.length === 0 ||
    !Number.isSafeInteger(torrent.pieceLength) ||
    torrent.pieceLength <= 0
  ) {
    return;
  }

  const firstPiece = selectedFile
    ? Math.max(0, Math.floor(selectedFile.offset / torrent.pieceLength))
    : 0;
  const lastPiece = selectedFile
    ? Math.min(
        torrent.pieces.length - 1,
        Math.floor(
          (selectedFile.offset + selectedFile.length - 1) /
            torrent.pieceLength,
        ),
      )
    : torrent.pieces.length - 1;
  let nextMissingPiece = firstPiece;

  while (
    nextMissingPiece <= lastPiece &&
    torrent.bitfield?.get?.(nextMissingPiece)
  ) {
    nextMissingPiece += 1;
  }

  if (nextMissingPiece > lastPiece) {
    return;
  }

  try {
    torrent.critical(
      nextMissingPiece,
      Math.min(lastPiece, nextMissingPiece + 7),
    );
  } catch {
    // The torrent may have completed while the window was activating.
  }
}

function recoverActiveTransfersAfterWindowActivation() {
  const now = Date.now();

  if (
    now - lastWindowActivationRecoveryAt <
    WINDOW_ACTIVATION_RECOVERY_COOLDOWN_MILLISECONDS
  ) {
    return;
  }

  lastWindowActivationRecoveryAt = now;
  const refreshedTorrents = new Set();

  for (const monitor of downloadLogIntervals.values()) {
    const { selectedFile, torrent } = monitor;

    if (
      monitor.status !== "downloading" ||
      monitor.settled ||
      !torrent ||
      torrent.destroyed ||
      (selectedFile?.done ?? torrent.done)
    ) {
      continue;
    }

    resetTransferRecoveryState(
      monitor,
      selectedFile?.downloaded ?? torrent.downloaded,
      now,
    );
    torrent.resume();
    prioritizeNextMissingPieces(torrent, selectedFile);
    refreshedTorrents.add(torrent);
  }

  for (const session of watchSessions.values()) {
    const { selectedFile, torrent } = session;

    if (
      session.leases.size === 0 ||
      !torrent ||
      torrent.destroyed ||
      selectedFile.done
    ) {
      continue;
    }

    resetTransferRecoveryState(session, selectedFile.downloaded, now);
    rebuildWatchBackgroundDownloadSelections(session.resource);
    torrent.resume();

    const activePlayerStream = Array.from(session.playerStreams).at(-1);

    if (activePlayerStream) {
      selectPlaybackLookahead(
        session,
        activePlayerStream.start,
        activePlayerStream.end,
      );
    } else if (session.playbackSelection) {
      try {
        torrent.critical(
          session.playbackSelection.startPiece,
          Math.min(
            session.playbackSelection.endPiece,
            session.playbackSelection.startPiece + 7,
          ),
        );
      } catch {
        // The previous playback selection may have just completed.
      }
    } else {
      prioritizeNextMissingPieces(torrent, selectedFile);
    }

    refreshedTorrents.add(torrent);
  }

  for (const torrent of refreshedTorrents) {
    requestFreshTorrentPeers(torrent, 150);
  }

  if (
    refreshedTorrents.size > 0 &&
    mainWindow &&
    !mainWindow.isDestroyed()
  ) {
    mainWindow.webContents.send("app-foregrounded");
    console.log(
      `Window activated; refreshed ${refreshedTorrents.size} active torrent connection(s).`,
    );
  }
}

function clearPlaybackLookahead(session) {
  const selection = session.playbackSelection;

  session.playbackSelection = null;

  if (
    !selection ||
    session.torrent.destroyed ||
    typeof session.torrent._deselect !== "function"
  ) {
    return;
  }

  try {
    session.torrent._deselect(
      selection.startPiece,
      selection.endPiece,
      true,
    );
  } catch {
    // A concurrent stream teardown may already have removed the selection.
  }
}

function selectPlaybackLookahead(session, start, requestedEnd) {
  const { selectedFile, torrent } = session;

  if (
    torrent.destroyed ||
    typeof torrent._select !== "function" ||
    typeof torrent._deselect !== "function" ||
    !Number.isSafeInteger(torrent.pieceLength) ||
    torrent.pieceLength <= 0 ||
    !Array.isArray(torrent.pieces) ||
    torrent.pieces.length === 0
  ) {
    return;
  }

  const pieceRange = calculatePlaybackPieceRange({
    fileOffset: selectedFile.offset,
    fileSize: selectedFile.length,
    lookaheadBytes: WATCH_PLAYBACK_LOOKAHEAD_BYTES,
    pieceCount: torrent.pieces.length,
    pieceLength: torrent.pieceLength,
    requestedEnd,
    start,
  });

  if (!pieceRange) {
    return;
  }

  const { endPiece, startPiece } = pieceRange;
  const streamStartPiece = Math.floor(
    (selectedFile.offset + start) / torrent.pieceLength,
  );
  const streamEndPiece = Math.min(
    torrent.pieces.length - 1,
    Math.floor(
      (selectedFile.offset + requestedEnd) / torrent.pieceLength,
    ),
  );
  const matchesStreamSelection =
    streamStartPiece === startPiece && streamEndPiece === endPiece;
  const previousSelection = session.playbackSelection;

  if (
    !matchesStreamSelection &&
    previousSelection?.startPiece === startPiece &&
    previousSelection?.endPiece === endPiece
  ) {
    refreshWatchPeerDiscovery(session);
    return;
  }

  if (previousSelection) {
    clearPlaybackLookahead(session);
  }

  session.playbackSelection = null;

  if (matchesStreamSelection) {
    try {
      torrent.critical(startPiece, Math.min(endPiece, startPiece + 3));
    } catch {
      return;
    }

    refreshWatchPeerDiscovery(session);
    return;
  }

  try {
    torrent._select(
      startPiece,
      endPiece,
      WATCH_PLAYBACK_PRIORITY,
      null,
      true,
    );
    torrent.critical(startPiece, Math.min(endPiece, startPiece + 3));
    session.playbackSelection = { endPiece, startPiece };
  } catch {
    return;
  }

  refreshWatchPeerDiscovery(session);
}

function pipeWatchStream(session, request, response, stream, playerRange = null) {
  const streamTask = {
    cancel: null,
    end: playerRange?.end ?? null,
    request,
    response,
    socket: response.socket ?? request.socket ?? null,
    start: playerRange?.start ?? null,
    stream,
  };
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) {
      return;
    }

    cleanedUp = true;
    stream.removeListener("close", handleStreamClose);
    stream.removeListener("end", handleStreamEnd);
    stream.removeListener("error", handleStreamError);
    request.removeListener("aborted", handleRequestAborted);
    response.removeListener("close", handleResponseClose);
    response.removeListener("error", handleResponseError);
    session.activeStreams.delete(stream);
    session.playerStreams.delete(streamTask);
  };
  const destroyStream = () => {
    if (typeof stream.destroy === "function" && !stream.destroyed) {
      stream.destroy();
    }
  };
  const cancel = () => {
    const socket = response.socket ?? request.socket ?? streamTask.socket;

    cleanup();
    destroyStream();

    if (!response.destroyed) {
      response.destroy();
    }

    if (!request.destroyed) {
      request.destroy();
    }

    if (socket && !socket.destroyed) {
      socket.destroy();
    }
  };
  const handleStreamClose = () => cleanup();
  const handleStreamEnd = () => cleanup();
  const handleStreamError = () => {
    cleanup();

    if (!response.destroyed) {
      response.destroy();
    }
  };
  const handleRequestAborted = () => {
    cleanup();
    destroyStream();

    if (!response.destroyed) {
      response.destroy();
    }
  };
  const handleResponseClose = () => {
    cleanup();
    destroyStream();
  };
  const handleResponseError = () => {
    cleanup();
    destroyStream();
  };

  streamTask.cancel = cancel;
  session.activeStreams.add(stream);

  if (playerRange) {
    session.playerStreams.add(streamTask);
  }

  stream.once("close", handleStreamClose);
  stream.once("end", handleStreamEnd);
  stream.once("error", handleStreamError);
  request.once("aborted", handleRequestAborted);
  response.once("close", handleResponseClose);
  response.once("error", handleResponseError);
  stream.pipe(response);
}

function createWatchServer(session) {
  const { selectedFile, sessionId, torrent } = session;
  const handleWatchRequest = async (request, response) => {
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

        const subtitleText = await readTorrentFileAsText(subtitleFile, session);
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
    const isPlayerRequest =
      requestUrl.searchParams.get("consumer") === "player";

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

      if (isPlayerRequest) {
        cancelSupersededPlayerStreams(session);
        clearPlaybackLookahead(session);
      }

      const stream = selectedFile.createReadStream();

      if (isPlayerRequest) {
        selectPlaybackLookahead(
          session,
          0,
          fileSize - 1,
        );
      }

      pipeWatchStream(
        session,
        request,
        response,
        stream,
        isPlayerRequest ? { end: fileSize - 1, start: 0 } : null,
      );
      return;
    }

    const parsedRange = parseHttpByteRange(range, fileSize);

    if (!parsedRange) {
      response.writeHead(416, {
        ...corsHeaders,
        "Content-Range": `bytes */${fileSize}`,
      });
      response.end();
      return;
    }

    const { end, start } = parsedRange;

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

    if (isPlayerRequest) {
      cancelSupersededPlayerStreams(session);
      clearPlaybackLookahead(session);
    }

    const stream = selectedFile.createReadStream({ start, end });

    if (isPlayerRequest) {
      selectPlaybackLookahead(session, start, end);
    }

    pipeWatchStream(
      session,
      request,
      response,
      stream,
      isPlayerRequest ? { end, start } : null,
    );
  };
  const server = http.createServer((request, response) => {
    void handleWatchRequest(request, response).catch((error) => {
      console.error("Watch server request failed:", error);

      if (response.destroyed || response.writableEnded) {
        return;
      }

      if (!response.headersSent) {
        response.writeHead(500, {
          "Access-Control-Allow-Origin": "*",
          "Content-Type": "text/plain",
        });
        response.end("Could not stream the requested media");
        return;
      }

      response.destroy();
    });
  });

  server.on("connection", (socket) => {
    session.serverSockets.add(socket);
    socket.once("close", () => {
      session.serverSockets.delete(socket);
    });
  });
  server.on("clientError", (error, socket) => {
    if (!socket.destroyed) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    }
  });

  return server;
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

function runWithWatchInfoHashLock(infoHash, task, preparation = null) {
  const previousLock = watchInfoHashLocks.get(infoHash) ?? Promise.resolve();
  let releaseLock = null;
  const currentLock = new Promise((resolve) => {
    releaseLock = resolve;
  });
  const releaseCurrentLock = () => {
    releaseLock();

    if (watchInfoHashLocks.get(infoHash) === currentLock) {
      watchInfoHashLocks.delete(infoHash);
    }
  };

  return (async () => {
    watchInfoHashLocks.set(infoHash, currentLock);

    if (preparation) {
      const lockResult = await Promise.race([
        previousLock.then(() => ({ acquired: true })),
        preparation.cancellationPromise.then((error) => ({
          acquired: false,
          error,
        })),
      ]);

      if (!lockResult.acquired) {
        previousLock.then(releaseCurrentLock);
        throw lockResult.error;
      }
    } else {
      await previousLock;
    }

    try {
      return await task();
    } finally {
      releaseCurrentLock();
    }
  })();
}

function createWatchPreparationRequestId() {
  nextWatchPreparationSerial += 1;

  return `watch-preparation-${nextWatchPreparationSerial}`;
}

function getWatchPreparationRequestKey(webContentsId, requestId) {
  return `${webContentsId}:${requestId}`;
}

function sendWatchPreparationStatus(preparation, status) {
  const webContents = preparation?.webContents;

  if (!webContents || webContents.isDestroyed()) {
    return;
  }

  webContents.send("watch-preparation-status", {
    requestId: preparation.requestId,
    ...status,
  });
}

function createWatchPreparationCanceledError(message = "Watch preparation canceled") {
  const error = new Error(message);

  error.code = "WATCH_PREPARATION_CANCELED";

  return error;
}

function cancelWatchPreparationRequest(preparation, reason) {
  if (!preparation || preparation.canceled) {
    return false;
  }

  const cancellationError =
    reason instanceof Error
      ? reason
      : createWatchPreparationCanceledError();

  cancellationError.code ??= "WATCH_PREPARATION_CANCELED";
  preparation.canceled = true;
  preparation.cancelError = cancellationError;
  preparation.resolveCancellation?.(cancellationError);
  preparation.abortController.abort();
  preparation.cancelStartup?.(cancellationError);

  return true;
}

function throwIfWatchPreparationCanceled(preparation) {
  if (preparation.canceled) {
    throw (
      preparation.cancelError ??
      createWatchPreparationCanceledError()
    );
  }
}

function eagerlyCleanupIdleWatchSessions(nextInfoHash) {
  for (const session of watchSessions.values()) {
    if (
      session.torrent?.infoHash !== nextInfoHash &&
      session.leases.size === 0
    ) {
      cleanupWatchSession(session.sessionId).catch((error) => {
        console.error(
          `Could not eagerly clean up watch session ${session.sessionId}:`,
          error,
        );
      });
    }
  }
}

function waitForTorrentReadyForPreparation(torrent, preparation) {
  if (torrent.ready) {
    return Promise.resolve(torrent);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeoutId);
      torrent.removeListener("ready", handleReady);
      torrent.removeListener("error", handleError);

      if (preparation.cancelStartup === handleCancel) {
        preparation.cancelStartup = null;
      }
    };
    const finish = (error) => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();

      if (error) {
        reject(error);
      } else {
        resolve(torrent);
      }
    };
    const handleReady = () => finish();
    const handleError = (error) => finish(error);
    const handleCancel = (error) =>
      finish(error ?? createWatchPreparationCanceledError());
    const timeoutId = setTimeout(() => {
      finish(new Error("Torrent metadata timed out. Try again in a moment."));
    }, TORRENT_METADATA_TIMEOUT_MILLISECONDS);

    timeoutId.unref?.();
    preparation.cancelStartup = handleCancel;
    torrent.once("ready", handleReady);
    torrent.once("error", handleError);

    if (preparation.canceled) {
      handleCancel(preparation.cancelError);
    }
  });
}

async function addWatchTorrentSource(
  preparation,
  source,
  torrentOptions,
  infoHash,
  timeoutMilliseconds,
) {
  throwIfWatchPreparationCanceled(preparation);

  const startup = addTorrentWithCancellation({
    client: torrentClient,
    destroyTorrent: (addedTorrent) => destroyTorrent(addedTorrent, true),
    options: torrentOptions,
    source,
    timeoutMs: timeoutMilliseconds,
    validateTorrent: (readyTorrent) => {
      if (readyTorrent.infoHash?.toLowerCase() !== infoHash) {
        throw new Error("Torrent metadata did not match the selected release");
      }
    },
  });

  preparation.cancelStartup = startup.cancel;

  try {
    const readyTorrent = await startup.promise;

    if (!readyTorrent.ready) {
      await waitForTorrentReadyForPreparation(readyTorrent, preparation);
    }

    if (preparation.canceled) {
      if (readyTorrent === startup.torrent) {
        await destroyTorrent(readyTorrent, true).catch(() => {});
      }

      throwIfWatchPreparationCanceled(preparation);
    }

    return {
      ownsTorrent: readyTorrent === startup.torrent,
      torrent: readyTorrent,
    };
  } finally {
    if (preparation.cancelStartup === startup.cancel) {
      preparation.cancelStartup = null;
    }
  }
}

async function createOwnedWatchTorrent(
  preparation,
  magnet,
  infoHash,
  tempFolderPath,
  torrentUrl,
) {
  const announce = getMagnetInfo(magnet).announce;
  const torrentOptions = {
    announce,
    deselect: true,
    destroyStoreOnDestroy: true,
    path: tempFolderPath,
  };
  const cachedMetadata = torrentMetadataCache.get(infoHash);
  const cachedTorrentFile =
    cachedMetadata?.expiresAt > Date.now()
      ? cachedMetadata.torrentFile
      : null;
  let lastError = null;
  const trySource = async (source, timeoutMilliseconds) => {
    try {
      return await addWatchTorrentSource(
        preparation,
        source,
        torrentOptions,
        infoHash,
        timeoutMilliseconds,
      );
    } catch (error) {
      throwIfWatchPreparationCanceled(preparation);
      lastError = error;
      return null;
    }
  };

  if (cachedTorrentFile) {
    const cachedTorrentResult = await trySource(
      Buffer.from(cachedTorrentFile),
      TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS,
    );

    if (cachedTorrentResult) {
      return cachedTorrentResult;
    }
  }

  if (torrentUrl) {
    sendWatchPreparationStatus(preparation, {
      message: "Downloading the torrent file...",
      tone: "info",
    });

    try {
      const torrentFile = await fetchTorrentFile(
        torrentUrl,
        preparation.abortController.signal,
      );
      const fetchedTorrentResult = await trySource(
        torrentFile,
        TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS,
      );

      if (fetchedTorrentResult) {
        return fetchedTorrentResult;
      }

      sendWatchPreparationStatus(preparation, {
        message: `Could not use the direct torrent file (${lastError?.message ?? "unknown error"}). Trying the magnet link instead; peer discovery can take up to 90 seconds.`,
        tone: "warning",
      });
    } catch (error) {
      throwIfWatchPreparationCanceled(preparation);
      lastError = error;
      console.warn(`Could not use watch torrent file URL: ${error.message}`);
      sendWatchPreparationStatus(preparation, {
        message: `Could not use the direct torrent file (${error.message}). Trying the magnet link instead; peer discovery can take up to 90 seconds.`,
        tone: "warning",
      });
    }
  } else {
    sendWatchPreparationStatus(preparation, {
      message:
        "Connecting through the magnet link. Peer discovery can take up to 90 seconds.",
      tone: "info",
    });
  }

  const magnetTorrentResult = await trySource(
    magnet,
    TORRENT_METADATA_TIMEOUT_MILLISECONDS,
  );

  if (magnetTorrentResult) {
    return magnetTorrentResult;
  }

  throw lastError ?? new Error("Could not prepare torrent metadata");
}

async function acquireWatchTorrentResource(
  preparation,
  magnet,
  infoHash,
  torrentUrl,
) {
  const pendingCleanup = watchCleanupPromises.get(infoHash);

  if (pendingCleanup) {
    await pendingCleanup;
  }

  throwIfWatchPreparationCanceled(preparation);

  let resource = watchTorrentResources.get(infoHash);

  if (resource && !resource.torrent.destroyed) {
    resource.preparationCount += 1;

    if (resource.downloadActive && resource.torrent.paused) {
      resource.torrent.resume();
    }

    return resource;
  }

  if (resource) {
    watchTorrentResources.delete(infoHash);
  }

  let torrent = await torrentClient.get(magnet);
  const isDownloadTorrent = Boolean(
    torrent &&
      (downloadInfoHashes.has(torrent.infoHash || infoHash) ||
        activeDownloadJob?.torrent === torrent),
  );

  if (torrent && isDownloadTorrent) {
    await waitForTorrentReadyForPreparation(torrent, preparation);
    throwIfWatchPreparationCanceled(preparation);

    const storagePolicy = getDownloadStoragePolicyForTorrent(torrent);

    resource = {
      cleanupPromise: null,
      cleanupRequested: false,
      downloadActive: true,
      infoHash,
      lifetimeManaged: true,
      ownsTorrent: false,
      preparationCount: 1,
      sessionIds: new Set(),
      torrent,
      watchBackgroundSelections: new Map(),
    };
    applyStoragePolicy(resource, storagePolicy);
    watchTorrentResources.set(infoHash, resource);
    torrent.resume();

    return resource;
  }

  if (torrent) {
    await destroyTorrent(torrent, false);
    torrent = null;
  }

  throwIfWatchPreparationCanceled(preparation);

  const tempFolderPath = path.join(
    os.tmpdir(),
    "nyaanime-watch",
    `watch-${infoHash}`,
  );

  await fs.mkdir(tempFolderPath, { recursive: true });

  try {
    const addedTorrentResult = await createOwnedWatchTorrent(
      preparation,
      magnet,
      infoHash,
      tempFolderPath,
      torrentUrl,
    );
    const readyTorrent = addedTorrentResult.torrent;
    const readyTorrentIsDownload = Boolean(
      downloadInfoHashes.has(readyTorrent.infoHash || infoHash) ||
        activeDownloadJob?.torrent === readyTorrent,
    );
    const ownsReadyTorrent = Boolean(
      addedTorrentResult.ownsTorrent && !readyTorrentIsDownload,
    );
    const storagePolicy = readyTorrentIsDownload
      ? getDownloadStoragePolicyForTorrent(readyTorrent)
      : ownsReadyTorrent
        ? createTemporaryDownloadStoragePolicy(tempFolderPath)
        : createUserDownloadStoragePolicy();

    torrent = readyTorrent;

    if (
      !ownsReadyTorrent &&
      (!readyTorrent.path ||
        path.resolve(readyTorrent.path) !== path.resolve(tempFolderPath))
    ) {
      await removeTempFolder(tempFolderPath).catch(() => {});
    }

    cacheTorrentMetadata(torrent);
    resource = {
      cleanupPromise: null,
      cleanupRequested: false,
      downloadActive: readyTorrentIsDownload,
      infoHash,
      lifetimeManaged: ownsReadyTorrent || readyTorrentIsDownload,
      ownsTorrent: ownsReadyTorrent,
      preparationCount: 1,
      sessionIds: new Set(),
      torrent,
      watchBackgroundSelections: new Map(),
    };
    applyStoragePolicy(resource, storagePolicy);
    watchTorrentResources.set(infoHash, resource);

    if (readyTorrentIsDownload && readyTorrent.paused) {
      readyTorrent.resume();
    }

    return resource;
  } catch (error) {
    await removeTempFolder(tempFolderPath).catch(() => {});
    throw error;
  }
}

async function releaseWatchResourcePreparation(resource) {
  if (!resource) {
    return;
  }

  resource.preparationCount = Math.max(0, resource.preparationCount - 1);

  if (resource.preparationCount === 0 && resource.sessionIds.size === 0) {
    await cleanupWatchTorrentResource(resource);
  }
}

function getWatchExternalSubtitles(session, origin) {
  const videoFileCount = session.torrent.files.filter((file) =>
    isVideoFileName(file.name),
  ).length;

  return session.torrent.files
    .map((file, index) => {
      const format = getSubtitleFormat(file.name);

      if (
        !format ||
        !isSubtitleAssociatedWithVideo(
          file,
          session.selectedFile,
          videoFileCount,
        )
      ) {
        return null;
      }

      const supported = isBrowserSubtitleFormat(format);

      return {
        default: false,
        format,
        forced: /\bforced\b/i.test(file.name),
        id: `${session.sessionId}-subtitle-${index}`,
        index,
        label: file.name,
        language: getSubtitleLanguageFromName(file.name),
        name: file.name,
        source: "external",
        supported,
        url: supported
          ? `${origin}/subtitle/${session.sessionId}/${index}`
          : null,
      };
    })
    .filter(Boolean);
}

async function listenWatchServer(server) {
  await new Promise((resolve, reject) => {
    const handleError = (error) => {
      server.removeListener("listening", handleListening);
      reject(error);
    };
    const handleListening = () => {
      server.removeListener("error", handleError);
      resolve();
    };

    server.once("error", handleError);
    server.once("listening", handleListening);
    server.listen(0, "127.0.0.1");
  });
}

function resolveWatchFileIndex(torrent, requestedFileIndex) {
  return (
    requestedFileIndex ??
    torrent.files.findIndex((file) => isVideoFileName(file.name))
  );
}

async function createWatchSession(
  preparation,
  resource,
  requestedFileIndex,
  webContents,
) {
  const { infoHash, torrent } = resource;
  const selectedFileIndex = resolveWatchFileIndex(
    torrent,
    requestedFileIndex,
  );
  const selectedFile = torrent.files[selectedFileIndex];

  if (!selectedFile || !isVideoFileName(selectedFile.name)) {
    throw new Error("Selected watch file was not found");
  }

  const idleSessionIds = Array.from(watchSessions.values())
    .filter(
      (session) =>
        session.torrent?.infoHash === infoHash &&
        session.leases.size === 0 &&
        (preparation.forceRecreate ||
          session.fileIndex !== selectedFileIndex),
    )
    .map((session) => session.sessionId);

  await Promise.all(
    idleSessionIds.map((sessionId) => cleanupWatchSession(sessionId)),
  );
  throwIfWatchPreparationCanceled(preparation);

  const sessionId = createWatchSessionId(infoHash, selectedFileIndex);
  const session = {
    activeStreams: new Set(),
    cleanupPromise: null,
    consumerCount: 0,
    embeddedSubtitlePromise: null,
    embeddedSubtitleStatus: "idle",
    embeddedSubtitles: [],
    fileIndex: selectedFileIndex,
    fileName: selectedFile.name,
    fileSize: selectedFile.length,
    idleCleanupTimer: null,
    leases: new Map(),
    lastDownloadedBytes: selectedFile.downloaded ?? 0,
    lastPeerRecoveryAt: 0,
    lastPeerDiscoveryRefreshAt: 0,
    lastProgressAt: Date.now(),
    mediaDuration: null,
    mediaProbeController: null,
    origin: null,
    ownsTorrent: resource.ownsTorrent,
    playbackSelection: null,
    playerStreams: new Set(),
    peerRecoveryAttempts: 0,
    resource,
    savePromise: null,
    savedFilePath: null,
    selectedFile,
    server: null,
    serverSockets: new Set(),
    sessionId,
    streamUrl: null,
    subtitles: [],
    subtitleProcesses: new Set(),
    subtitleSegmentCache: new Map(),
    subtitleSegmentPromises: new Map(),
    tempFolderPath: resource.tempFolderPath,
    torrent,
    watchProgressInterval: null,
    webContents,
  };

  resource.sessionIds.add(sessionId);
  watchSessions.set(sessionId, session);

  try {
    session.server = createWatchServer(session);
    await listenWatchServer(session.server);
    throwIfWatchPreparationCanceled(preparation);

    const address = session.server.address();

    if (!address || typeof address === "string") {
      throw new Error("Could not open the local watch server");
    }

    session.origin = `http://127.0.0.1:${address.port}`;
    session.streamUrl =
      `${session.origin}/watch/${sessionId}?consumer=player`;
    session.subtitles = getWatchExternalSubtitles(session, session.origin);

    const leaseId = addWatchSessionLease(session, webContents);

    startWatchFileProgress(session);

    return getWatchSessionResponse(
      session,
      leaseId,
      preparation.requestId,
    );
  } catch (error) {
    await cleanupWatchSession(sessionId);
    throw error;
  }
}

async function replaceWatchLeasesForWebContents(infoHash, webContents) {
  const releases = [];

  for (const session of watchSessions.values()) {
    if (session.torrent?.infoHash !== infoHash) {
      continue;
    }

    for (const [leaseId, lease] of session.leases) {
      if (lease.webContents?.id === webContents.id) {
        releases.push(
          releaseWatchSession(
            session.sessionId,
            leaseId,
            webContents,
            { immediate: true },
          ),
        );
      }
    }
  }

  await Promise.all(releases);
}

async function prepareWatchSession(
  preparation,
  magnet,
  requestedFileIndex,
  webContents,
  torrentUrl,
) {
  const startingDownload =
    activeDownloadJob?.infoHash === preparation.infoHash &&
    !downloadInfoHashes.has(preparation.infoHash)
      ? activeDownloadJob.startPromise
      : null;

  if (startingDownload) {
    const startResult = await Promise.race([
      startingDownload.then(
        () => ({ canceled: false }),
        () => ({ canceled: false }),
      ),
      preparation.cancellationPromise.then((error) => ({
        canceled: true,
        error,
      })),
    ]);

    if (startResult.canceled) {
      throw startResult.error;
    }
  }

  return runWithWatchInfoHashLock(preparation.infoHash, async () => {
    throwIfWatchPreparationCanceled(preparation);

    const pendingCleanup = watchCleanupPromises.get(preparation.infoHash);

    if (pendingCleanup) {
      await pendingCleanup;
    }

    throwIfWatchPreparationCanceled(preparation);

    if (preparation.forceRecreate) {
      await replaceWatchLeasesForWebContents(
        preparation.infoHash,
        webContents,
      );
      throwIfWatchPreparationCanceled(preparation);
    }

    if (!preparation.forceRecreate) {
      const existingSession = Array.from(watchSessions.values()).find(
        (session) => {
          if (session.torrent?.infoHash !== preparation.infoHash) {
            return false;
          }

          return (
            session.fileIndex ===
            resolveWatchFileIndex(session.torrent, requestedFileIndex)
          );
        },
      );

      if (existingSession) {
        const leaseId = addWatchSessionLease(existingSession, webContents);

        return getWatchSessionResponse(
          existingSession,
          leaseId,
          preparation.requestId,
        );
      }
    }

    let resource = null;

    try {
      resource = await acquireWatchTorrentResource(
        preparation,
        magnet,
        preparation.infoHash,
        torrentUrl,
      );

      return await createWatchSession(
        preparation,
        resource,
        requestedFileIndex,
        webContents,
      );
    } finally {
      await releaseWatchResourcePreparation(resource);
    }
  }, preparation);
}

ipcMain.handle(
  "start-watch-session",
  async (event, magnet, fileIndex, options = {}) => {
    if (!torrentClient) {
      return { error: "WebTorrent client is not ready" };
    }

    if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
      return { error: "Invalid magnet URI" };
    }

    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return { error: "Invalid watch preparation options" };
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

    const requestId =
      options.requestId === undefined
        ? createWatchPreparationRequestId()
        : options.requestId;

    if (
      typeof requestId !== "string" ||
      !requestId ||
      requestId.length > 200
    ) {
      return { error: "Invalid watch preparation request ID" };
    }

    const requestKey = getWatchPreparationRequestKey(
      event.sender.id,
      requestId,
    );

    if (watchPreparationRequests.has(requestKey)) {
      return {
        error: "This watch preparation request is already running",
        requestId,
      };
    }

    let resolveCancellation = null;
    const cancellationPromise = new Promise((resolve) => {
      resolveCancellation = resolve;
    });
    const preparation = {
      abortController: new AbortController(),
      canceled: false,
      cancelError: null,
      cancelStartup: null,
      cancellationPromise,
      completionPromise: null,
      forceRecreate: Boolean(options.forceRecreate),
      infoHash,
      requestId,
      requestKey,
      resolveCancellation,
      webContents: event.sender,
      webContentsId: event.sender.id,
    };
    const handleSenderDestroyed = () => {
      cancelWatchPreparationRequest(
        preparation,
        createWatchPreparationCanceledError(
          "Watch preparation canceled because the window closed",
        ),
      );
    };

    watchPreparationRequests.set(requestKey, preparation);
    event.sender.once("destroyed", handleSenderDestroyed);
    eagerlyCleanupIdleWatchSessions(infoHash);

    preparation.completionPromise = prepareWatchSession(
      preparation,
      magnet,
      requestedFileIndex,
      event.sender,
      options.torrentUrl,
    );

    try {
      return await preparation.completionPromise;
    } catch (error) {
      return {
        canceled: error.code === "WATCH_PREPARATION_CANCELED",
        error: error.message,
        requestId,
      };
    } finally {
      event.sender.removeListener("destroyed", handleSenderDestroyed);

      if (watchPreparationRequests.get(requestKey) === preparation) {
        watchPreparationRequests.delete(requestKey);
      }
    }
  },
);

ipcMain.handle("cancel-watch-preparation", (event, requestId) => {
  if (typeof requestId !== "string" || !requestId) {
    return { error: "Invalid watch preparation request ID", ok: false };
  }

  const preparation = watchPreparationRequests.get(
    getWatchPreparationRequestKey(event.sender.id, requestId),
  );

  if (!preparation) {
    return { ok: true };
  }

  cancelWatchPreparationRequest(
    preparation,
    createWatchPreparationCanceledError(),
  );

  return { canceled: true, ok: true };
});

ipcMain.handle(
  "get-watch-subtitle-segment",
  async (event, sessionId, subtitleIndex, timeSeconds, priority) => {
    if (typeof sessionId !== "string") {
      return { error: "Invalid watch session ID" };
    }

    const session = watchSessions.get(sessionId);

    if (
      !session ||
      !getWatchLeaseIdForWebContents(session, event.sender)
    ) {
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

  if (
    !session ||
    !getWatchLeaseIdForWebContents(session, event.sender)
  ) {
    return { error: "Watch session was not found" };
  }

  cancelBackgroundSubtitleProcesses(session);

  return { ok: true };
});

ipcMain.handle("cancel-watch-subtitle-work", (event, sessionId) => {
  if (typeof sessionId !== "string") {
    return { error: "Invalid watch session ID" };
  }

  const session = watchSessions.get(sessionId);

  if (
    !session ||
    !getWatchLeaseIdForWebContents(session, event.sender)
  ) {
    return { error: "Watch session was not found" };
  }

  cancelAllSubtitleSegmentProcesses(session);

  return { canceled: true, ok: true };
});

ipcMain.handle("save-watch-file", async (event, sessionId) => {
  if (typeof sessionId !== "string") {
    return { error: "Invalid watch session ID" };
  }

  const session = watchSessions.get(sessionId);

  if (
    !session ||
    !getWatchLeaseIdForWebContents(session, event.sender)
  ) {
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

ipcMain.handle(
  "stop-watch-session",
  async (event, sessionId, leaseId, options = {}) => {
  if (typeof sessionId !== "string") {
    return { error: "Invalid watch session ID" };
  }

  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return { error: "Invalid watch stop options" };
  }

  try {
    return await releaseWatchSession(
      sessionId,
      leaseId,
      event.sender,
      options,
    );
  } catch (error) {
    return { error: error.message };
  }
  },
);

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

  const leaseId = session
    ? getWatchLeaseIdForWebContents(session, event.sender)
    : null;

  if (!session || !leaseId) {
    return { error: "Watch session was not found" };
  }

  if (!ffmpegPath || !ffprobePath) {
    return { error: "FFmpeg or ffprobe is not available" };
  }

  try {
    await extractEmbeddedSubtitles(session);

    return getWatchSessionResponse(session, leaseId);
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
    const startingDownload =
      activeDownloadJob?.infoHash === infoHash
        ? activeDownloadJob.startPromise
        : null;

    if (startingDownload) {
      await Promise.allSettled([startingDownload]);
    }

    return runWithWatchInfoHashLock(infoHash, async () => {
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
    });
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

ipcMain.handle("get-app-update-state", () => ({ ...updateState }));

ipcMain.handle("check-for-app-updates", (event, options = {}) =>
  checkForAppUpdates(Boolean(options?.manual)),
);

ipcMain.handle("download-app-update", async () => {
  if (!app.isPackaged || updateState.status !== "available") {
    return { ...updateState };
  }

  setUpdateState({
    error: null,
    progressPercent: 0,
    status: "downloading",
  });

  try {
    await autoUpdater.downloadUpdate();
  } catch (error) {
    setUpdateState({
      error: getUpdateErrorMessage(error),
      status: "error",
    });
  }

  return { ...updateState };
});

ipcMain.handle("install-app-update", () => {
  if (updateState.status !== "downloaded") {
    return {
      error: "The update has not finished downloading.",
      ok: false,
    };
  }

  if (hasUpdateBlockingActivity()) {
    return {
      error: "Stop playback and finish or cancel active downloads first.",
      ok: false,
    };
  }

  setImmediate(async () => {
    clearInterval(updateCheckInterval);

    try {
      await cleanupAllWatchSessions();
      await cleanupAllDownloads();
    } catch (error) {
      console.error("Could not clean up before installing the update:", error);
    } finally {
      isQuittingAfterCleanup = true;
      autoUpdater.quitAndInstall(false, true);
    }
  });

  return { ok: true };
});

async function searchNyaaRss(query, forceRefresh = false) {
  const requestUrl = new URL("https://nyaa.si/");
  requestUrl.search = new URLSearchParams({
    c: "1_2",
    f: "0",
    page: "rss",
    q: query,
  }).toString();
  const cacheKey = requestUrl.toString();
  const cachedResult = nyaaSearchCache.get(cacheKey);

  if (!forceRefresh && cachedResult?.expiresAt > Date.now()) {
    return cachedResult.value;
  }

  if (!forceRefresh && nyaaSearchPromises.has(cacheKey)) {
    return nyaaSearchPromises.get(cacheKey);
  }

  const requestPromise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      NYAA_SEARCH_TIMEOUT_MILLISECONDS,
    );

    try {
      const response = await fetch(requestUrl, {
        headers: {
          Accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8",
          "User-Agent": "Nyaanime desktop app",
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Nyaa RSS request failed: ${response.status}`);
      }

      const xml = await response.text();

      if (xml.length > 5 * 1024 * 1024) {
        throw new Error("Nyaa RSS response was unexpectedly large");
      }

      const releases = parseNyaaRss(xml);
      nyaaSearchCache.set(cacheKey, {
        expiresAt: Date.now() + NYAA_SEARCH_CACHE_MILLISECONDS,
        value: releases,
      });

      return releases;
    } finally {
      clearTimeout(timeout);
    }
  })();

  nyaaSearchPromises.set(cacheKey, requestPromise);

  try {
    return await requestPromise;
  } finally {
    if (nyaaSearchPromises.get(cacheKey) === requestPromise) {
      nyaaSearchPromises.delete(cacheKey);
    }
  }
}

ipcMain.handle("search-nyaa-releases", async (event, queries, options = {}) => {
  if (!Array.isArray(queries)) {
    return [];
  }

  const safeQueries = [
    ...new Set(
      queries
        .filter((query) => typeof query === "string")
        .map((query) => query.trim())
        .filter((query) => query.length > 0 && query.length <= 200),
    ),
  ].slice(0, 3);

  if (safeQueries.length === 0) {
    return [];
  }

  const forceRefresh =
    options &&
    typeof options === "object" &&
    !Array.isArray(options) &&
    Boolean(options.forceRefresh);
  const results = await Promise.allSettled(
    safeQueries.map((query) => searchNyaaRss(query, forceRefresh)),
  );
  const uniqueReleases = new Map();

  for (const result of results) {
    if (result.status !== "fulfilled") {
      console.warn("Nyaa RSS fallback failed:", result.reason);
      continue;
    }

    for (const release of result.value) {
      const existingRelease = uniqueReleases.get(release.info_hash);

      if (
        !existingRelease ||
        (release.seeders ?? 0) > (existingRelease.seeders ?? 0)
      ) {
        uniqueReleases.set(release.info_hash, release);
      }
    }
  }

  return [...uniqueReleases.values()];
});

ipcMain.handle("get-release-live-stats", async (event, releases, options = {}) => {
  if (!Array.isArray(releases)) {
    return [];
  }

  await loadTrackerClient();

  const forceRefresh =
    options &&
    typeof options === "object" &&
    !Array.isArray(options) &&
    Boolean(options.forceRefresh);

  return Promise.all(
    releases.map((release) => getLiveReleaseStats(release, forceRefresh)),
  );
});

async function fetchTorrentFile(torrentUrl, externalSignal = null) {
  if (
    typeof torrentUrl !== "string" ||
    !/^https?:\/\//i.test(torrentUrl)
  ) {
    throw new Error("Torrent file URL is invalid");
  }

  const controller = new AbortController();
  const handleExternalAbort = () => controller.abort();
  const timeout = setTimeout(
    () => controller.abort(),
    TORRENT_FILE_FETCH_TIMEOUT_MILLISECONDS,
  );

  externalSignal?.addEventListener("abort", handleExternalAbort, {
    once: true,
  });

  try {
    if (externalSignal?.aborted) {
      controller.abort();
    }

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
    externalSignal?.removeEventListener("abort", handleExternalAbort);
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
      addedTorrent?.removeListener("error", rejectStart);
      releaseDownloadTorrentRole(
        addedTorrent,
        null,
        job.storagePolicy,
      )
        .catch((cleanupError) => {
          console.error("Could not clean up failed download start:", cleanupError);
        })
        .finally(() => {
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
      addedTorrent.removeListener("error", rejectStart);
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

    if (!settled) {
      addedTorrent.once("error", rejectStart);
    }
  });
}

async function startQueuedDownload(job) {
  const { fileIndexes, folderPath, magnet, torrentUrl } = job;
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

  let requestedFileIndexes = null;

  try {
    requestedFileIndexes = normalizeDownloadFileIndexes(fileIndexes);
  } catch (error) {
    return { error: error.message, ok: false };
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

  const pendingWatchPreparation = watchInfoHashLocks.get(infoHash);

  if (pendingWatchPreparation) {
    sendStartStatus("Waiting for the matching preview to finish preparing...");
    job.waitingForWatchPreparation = true;
    let handleAbort = null;
    const abortWhileWaiting = new Promise((resolve) => {
      handleAbort = () => resolve(true);

      if (job.abortController.signal.aborted) {
        handleAbort();
        return;
      }

      job.abortController.signal.addEventListener("abort", handleAbort, {
        once: true,
      });
    });
    let canceledWhileWaiting = false;

    try {
      canceledWhileWaiting = await Promise.race([
        pendingWatchPreparation.then(() => false),
        abortWhileWaiting,
      ]);
    } finally {
      job.abortController.signal.removeEventListener("abort", handleAbort);
      job.waitingForWatchPreparation = false;
    }

    if (canceledWhileWaiting) {
      return { error: "Download canceled", ok: false };
    }
  }

  const pendingWatchSessionCleanups = Array.from(
    watchSessionCleanupPromises.values(),
  )
    .filter((cleanup) => cleanup.infoHash === infoHash)
    .map((cleanup) => cleanup.promise);

  if (pendingWatchSessionCleanups.length > 0) {
    sendStartStatus("Waiting for the matching preview to close...");
    await Promise.allSettled(pendingWatchSessionCleanups);
  }

  if (job.cancelRequested) {
    return { error: "Download canceled", ok: false };
  }

  const activeWatchSessions = Array.from(watchSessions.values()).filter(
    (session) => session.torrent?.infoHash === infoHash,
  );
  const activeWatchSession = activeWatchSessions[0] ?? null;
  const canPromoteWatchSession = Boolean(
    activeWatchSession?.ownsTorrent &&
      !activeWatchSession.torrent?.destroyed &&
      !downloadInfoHashes.has(infoHash),
  );

  try {
    if (canPromoteWatchSession) {
      sendStartStatus("Keeping the preview connection alive for download...");
      const resource = activeWatchSession.resource;
      const torrent = activeWatchSession.torrent;
      const storagePolicy = {
        destroyStoreOnFinalRelease: resource.destroyStoreOnFinalRelease,
        ownsTempFolder: resource.ownsTempFolder,
        storeKind: resource.storeKind,
        tempFolderPath: resource.tempFolderPath,
      };
      const copyOnComplete =
        storagePolicy.storeKind === "user" &&
        path.resolve(torrent.path) === path.resolve(folderPath)
          ? null
          : { folderPath };

      job.storagePolicy = storagePolicy;
      await promoteWatchSessionToDownload(
        activeWatchSession,
        event.sender,
        storagePolicy,
      );

      job.torrent = torrent;
      job.resource = getWatchTorrentResourceForTorrent(torrent);
      job.downloadRoleClaimed = true;

      sendStartStatus("Checking the preview torrent file list...");
      await waitForTorrentReady(torrent);

      if (job.cancelRequested) {
        await releaseDownloadTorrentRole(torrent, null, storagePolicy);
        return { error: "Download canceled", ok: false };
      }

      let selectedFile = null;

      try {
        selectedFile = createDownloadFileSelection(
          torrent,
          requestedFileIndexes,
        );
      } catch (error) {
        await releaseDownloadTorrentRole(torrent, null, storagePolicy);
        return failStart(error.message);
      }

      sendStartStatus("Requesting download pieces from connected peers...");
      selectDownloadContent(torrent, selectedFile);
      kickstartDownload(torrent);

      downloadInfoHashes.add(torrent.infoHash);
      downloadFileIndexes.set(torrent.infoHash, requestedFileIndexes);
      console.log(`Promoted watch session to download: ${selectedFile?.name || torrent.name}`);
      console.log(`Saving to: ${folderPath}`);
      startDownloadProgressLogs(torrent, event.sender, selectedFile, {
        copyOnComplete,
        destinationFolderPath: folderPath,
        magnetUri: magnet,
        message: "Downloading with the preview peer connection.",
        queueOrder: job.queueOrder,
        storagePolicy,
      });

      return {
        fileIndexes: requestedFileIndexes,
        infoHash: torrent.infoHash,
        message: `Download started for ${selectedFile?.name || torrent.name}`,
        ok: true,
        reusedWatchSession: true,
      };
    }

    if (activeWatchSessions.length > 0) {
      sendStartStatus("Stopping the preview stream before download...");
      await Promise.all(
        activeWatchSessions.map((session) =>
          cleanupWatchSession(session.sessionId),
        ),
      );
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
    if (job.downloadRoleClaimed && job.torrent) {
      await releaseDownloadTorrentRole(
        job.torrent,
        null,
        job.storagePolicy,
      ).catch((cleanupError) => {
        console.error(
          "Could not release failed preview download:",
          cleanupError,
        );
      });
    }

    return failStart(
      `Could not finish the previous watch session: ${error.message}`,
    );
  }

  sendStartStatus("Checking for an existing download...");
  let existingTorrent = await torrentClient.get(magnet);

  if (existingTorrent && downloadInfoHashes.has(infoHash)) {
    job.torrent = existingTorrent;
    job.storagePolicy = getDownloadStoragePolicyForTorrent(existingTorrent);
    const activeFileIndexes = downloadFileIndexes.get(infoHash) ?? null;

    if (
      !areDownloadFileSelectionsEqual(
        activeFileIndexes,
        requestedFileIndexes,
      )
    ) {
      return failStart(
        "A different file selection from this torrent is already downloading",
      );
    }

    await waitForTorrentReady(existingTorrent);
    let selectedFile = null;

    try {
      selectedFile = createDownloadFileSelection(
        existingTorrent,
        requestedFileIndexes,
      );
    } catch (error) {
      return failStart(error.message);
    }

    kickstartDownload(existingTorrent);
    startDownloadProgressLogs(existingTorrent, event.sender, selectedFile, {
      destinationFolderPath: folderPath,
      magnetUri: magnet,
      queueOrder: job.queueOrder,
      storagePolicy: job.storagePolicy,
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
      deselect: requestedFileIndexes !== null,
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
        const torrentFile = await fetchTorrentFile(
          torrentUrl,
          job.abortController.signal,
        );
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

    job.torrent = torrent;
    job.downloadRoleClaimed = true;
    claimDownloadTorrentRole(torrent, job.storagePolicy);

    if (job.cancelRequested) {
      await releaseDownloadTorrentRole(torrent, null, job.storagePolicy);
      return { error: "Download canceled", ok: false };
    }

    cacheTorrentMetadata(torrent);
    sendStartStatus("Selecting the requested file...");
    let selectedFile = null;

    try {
      selectedFile = createDownloadFileSelection(torrent, requestedFileIndexes);
    } catch (error) {
      await releaseDownloadTorrentRole(torrent, null, job.storagePolicy);
      return failStart(error.message);
    }

    selectDownloadContent(torrent, selectedFile);
    kickstartDownload(torrent);

    downloadInfoHashes.add(torrent.infoHash);
    downloadFileIndexes.set(torrent.infoHash, requestedFileIndexes);
    console.log(`Started downloading: ${selectedFile?.name || torrent.name}`);
    console.log(`Saving to: ${folderPath}`);
    startDownloadProgressLogs(torrent, event.sender, selectedFile, {
      destinationFolderPath: folderPath,
      magnetUri: magnet,
      queueOrder: job.queueOrder,
      storagePolicy: job.storagePolicy,
    });

    return {
      fileIndexes: requestedFileIndexes,
      infoHash: torrent.infoHash,
      message: `Download started for ${selectedFile?.name || torrent.name}`,
      ok: true,
    };
  } catch (error) {
    if (job.downloadRoleClaimed && job.torrent) {
      clearDownloadTracking(job.torrent.infoHash);
      await releaseDownloadTorrentRole(
        job.torrent,
        null,
        job.storagePolicy,
      ).catch((cleanupError) => {
        console.error("Could not clean up failed download:", cleanupError);
      });
    }

    return failStart(error.message);
  }
}

ipcMain.handle(
  "start-download",
  async (event, magnet, folderPath, fileIndexes, torrentUrl) => {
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

  let requestedFileIndexes = null;

  try {
    requestedFileIndexes = normalizeDownloadFileIndexes(fileIndexes);
  } catch (error) {
    return { error: error.message, ok: false };
  }

  const duplicateJob = [activeDownloadJob, ...queuedDownloads].find(
    (job) => job?.infoHash === infoHash,
  );

  if (duplicateJob) {
    if (
      !areDownloadFileSelectionsEqual(
        duplicateJob.fileIndexes,
        requestedFileIndexes,
      )
    ) {
      return {
        error: "A different file selection from this torrent is already queued",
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
    abortController: new AbortController(),
    cancelRequested: false,
    downloadRoleClaimed: false,
    fileIndexes: requestedFileIndexes,
    folderPath,
    infoHash,
    magnet,
    name: getMagnetDisplayName(magnet),
    queueOrder: nextDownloadQueueOrder,
    resource: null,
    startPromise: null,
    storagePolicy: createUserDownloadStoragePolicy(),
    torrent: null,
    torrentUrl,
    waitingForWatchPreparation: false,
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
    deselectDownloadContent(monitor.torrent, monitor.selectedFile);
    const resource = getWatchTorrentResourceForTorrent(monitor.torrent);
    const retainedForPlayback = watchResourceHasPlaybackUsers(resource);

    if (retainedForPlayback) {
      monitor.torrent.resume();
    } else {
      monitor.torrent.pause();
    }

    monitor.reportProgress("paused", {
      message: retainedForPlayback
        ? "Download paused. Playback remains active."
        : "Download paused.",
    });

    return { ok: true, retainedForPlayback, status: "paused" };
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
    resetTransferRecoveryState(
      monitor,
      monitor.selectedFile?.downloaded ??
        monitor.torrent.downloaded ??
        0,
    );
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
    job.abortController.abort();
    job.cancelRequested = true;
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
    activeDownloadJob.abortController.abort();
    activeDownloadJob.webContents = event.sender;
    sendQueuedDownloadProgress(activeDownloadJob, {
      eta: "Canceled",
      message: "Download canceled.",
      status: "canceled",
    });

    if (activeDownloadJob.cancelStart) {
      activeDownloadJob.cancelStart();
    } else if (activeDownloadJob.torrent) {
      await releaseDownloadTorrentRole(
        activeDownloadJob.torrent,
        null,
        activeDownloadJob.storagePolicy,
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
    await finalizeDownloadMonitor(monitor, {
      message: "Download canceled.",
      status: "canceled",
    });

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
  configureAutoUpdater();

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
  clearInterval(updateCheckInterval);

  try {
    await cleanupAllWatchSessions();
    await cleanupAllDownloads();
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
