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
let watchSessionStartQueue = Promise.resolve();
let isQuittingAfterCleanup = false;

const SUBTITLE_SEGMENT_SECONDS = 10;
const SUBTITLE_SEGMENT_OVERLAP_SECONDS = 1;
const SUBTITLE_FAST_SEEK_PREROLL_SECONDS = 10;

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
  return {
    downloaded: selectedFile?.downloaded ?? torrent.downloaded,
    downloadSpeed: torrent.downloadSpeed,
    eta: formatEta(torrent.timeRemaining),
    infoHash: torrent.infoHash,
    name: selectedFile?.name ?? torrent.name,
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
) {
  if (webContents && !webContents.isDestroyed()) {
    webContents.send(
      "download-progress",
      getDownloadProgress(torrent, status, selectedFile),
    );
  }
}

function startDownloadProgressLogs(torrent, webContents, selectedFile = null) {
  const key = torrent.infoHash || torrent.magnetURI;

  if (downloadLogIntervals.has(key)) {
    const monitor = downloadLogIntervals.get(key);

    monitor.webContents = webContents;
    monitor.selectedFile = selectedFile;
    sendDownloadProgress(webContents, torrent, "downloading", selectedFile);
    return;
  }

  const progressMonitor = {
    interval: null,
    selectedFile,
    webContents,
  };

  const reportProgress = (status = "downloading") => {
    const activeFile = progressMonitor.selectedFile;
    const progress = activeFile?.progress ?? torrent.progress;

    console.log(
      `Progress: ${(progress * 100).toFixed(2)}% | ETA: ${formatEta(torrent.timeRemaining)} | Seeders: ${getConnectedSeederCount(torrent)}`,
    );
    sendDownloadProgress(
      progressMonitor.webContents,
      torrent,
      status,
      activeFile,
    );
  };

  const stopLogs = () => {
    const monitor = downloadLogIntervals.get(key);

    if (monitor) {
      clearInterval(monitor.interval);
      downloadLogIntervals.delete(key);
    }
  };

  const finishDownload = async () => {
    reportProgress("complete");
    stopLogs();
    downloadInfoHashes.delete(torrent.infoHash);
    downloadFileIndexes.delete(torrent.infoHash);

    try {
      await destroyTorrent(torrent, false);
    } catch (error) {
      console.error("Could not stop completed torrent:", error);
    }
  };

  reportProgress();

  progressMonitor.interval = setInterval(reportProgress, 1000);
  downloadLogIntervals.set(key, progressMonitor);

  if (selectedFile?.done || (!selectedFile && torrent.done)) {
    finishDownload();
    return;
  }

  (selectedFile ?? torrent).once("done", finishDownload);
  torrent.once("error", (error) => {
    sendDownloadProgress(progressMonitor.webContents, torrent, "error");
    console.error("Download error:", error);
    stopLogs();
  });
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

function runFfmpegCapture(args, session, priority) {
  return new Promise((resolve, reject) => {
    const ffmpegProcess = spawn(ffmpegPath, args, {
      windowsHide: true,
    });
    const processTask = {
      canceled: false,
      priority,
      process: ffmpegProcess,
    };
    const stdoutChunks = [];
    let stderr = "";
    let settled = false;

    session.subtitleProcesses.add(processTask);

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
        session.subtitleProcesses.delete(processTask);
        reject(error);
      }
    });

    ffmpegProcess.on("close", (code) => {
      if (settled) {
        return;
      }

      settled = true;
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
  } else if (priority === "foreground") {
    cancelBackgroundSubtitleProcesses(session);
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
      await fs.rm(session.tempFolderPath, { recursive: true, force: true });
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

  const existingSession = Array.from(watchSessions.values()).find(
    (session) =>
      session.torrent?.infoHash === infoHash &&
      (requestedFileIndex === null || session.fileIndex === requestedFileIndex),
  );

  if (existingSession) {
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

  if (torrent && !downloadInfoHashes.has(torrent.infoHash || infoHash)) {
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

  const selectedFileIndex =
    requestedFileIndex ??
    torrent.files.findIndex((file) => isVideoFileName(file.name));
  const selectedFile = torrent.files[selectedFileIndex];

  if (!selectedFile) {
    return { error: "Selected watch file was not found" };
  }

  const sessionId = `watch-${infoHash}-${selectedFileIndex}`;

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
    return await cleanupWatchSession(sessionId);
  } catch (error) {
    return { error: error.message };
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
      return waitForTorrentMetadata(existingTorrent);
    }

    const torrent = torrentClient.add(magnet, {
      announce: ADDITIONAL_TRACKERS,
      deselect: true,
    });

    return waitForTorrentMetadata(torrent);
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

ipcMain.handle(
  "start-download",
  async (event, magnet, folderPath, fileIndex) => {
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

  const activeWatchSession = Array.from(watchSessions.values()).find(
    (session) => session.torrent?.infoHash === infoHash,
  );

  try {
    if (activeWatchSession) {
      await cleanupWatchSession(activeWatchSession.sessionId);
    }

    const pendingCleanup = watchCleanupPromises.get(infoHash);

    if (pendingCleanup) {
      await pendingCleanup;
    }
  } catch (error) {
    return {
      error: `Could not finish the previous watch session: ${error.message}`,
      ok: false,
    };
  }

  let existingTorrent = await torrentClient.get(magnet);

  if (existingTorrent && downloadInfoHashes.has(infoHash)) {
    const activeFileIndex = downloadFileIndexes.get(infoHash) ?? null;

    if (activeFileIndex !== requestedFileIndex) {
      return {
        error: "A different file from this torrent is already downloading",
        ok: false,
      };
    }

    await waitForTorrentReady(existingTorrent);
    const selectedFile =
      requestedFileIndex === null
        ? null
        : existingTorrent.files[requestedFileIndex];

    if (requestedFileIndex !== null && !selectedFile) {
      return { error: "Selected download file was not found", ok: false };
    }

    startDownloadProgressLogs(existingTorrent, event.sender, selectedFile);

    return {
      infoHash: existingTorrent.infoHash || infoHash,
      message: `Download resumed for ${selectedFile?.name || existingTorrent.name}`,
      ok: true,
    };
  }

  if (existingTorrent) {
    await destroyTorrent(existingTorrent, false);
    existingTorrent = null;
  }

  try {
    const torrent = await new Promise((resolve, reject) => {
      const addedTorrent = torrentClient.add(
        magnet,
        {
          announce: ADDITIONAL_TRACKERS,
          deselect: requestedFileIndex !== null,
          path: folderPath,
          strategy: "sequential",
        },
        resolve,
      );

      addedTorrent.once("error", reject);
    });
    const selectedFile =
      requestedFileIndex === null ? null : torrent.files[requestedFileIndex];

    if (requestedFileIndex !== null && !selectedFile) {
      await destroyTorrent(torrent, false);
      return { error: "Selected download file was not found", ok: false };
    }

    if (selectedFile && !isVideoFileName(selectedFile.name)) {
      await destroyTorrent(torrent, false);
      return { error: "Selected file is not a supported video", ok: false };
    }

    if (selectedFile) {
      selectedFile.select(10);
    }

    downloadInfoHashes.add(torrent.infoHash);
    downloadFileIndexes.set(torrent.infoHash, requestedFileIndex);
    console.log(`Started downloading: ${selectedFile?.name || torrent.name}`);
    console.log(`Saving to: ${folderPath}`);
    startDownloadProgressLogs(torrent, event.sender, selectedFile);

    return {
      fileIndex: requestedFileIndex,
      infoHash: torrent.infoHash,
      message: `Download started for ${selectedFile?.name || torrent.name}`,
      ok: true,
    };
  } catch (error) {
    return { error: error.message, ok: false };
  }
  },
);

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
    await cleanupAllWatchSessions();
  } catch (error) {
    console.error("Could not clean up watch sessions:", error);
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
