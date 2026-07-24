"use strict";

/**
 * Parse a single HTTP byte range.
 *
 * Returns an inclusive { start, end } range, or null when the header is
 * malformed, contains multiple ranges, or cannot be satisfied by the file.
 */
function parseHttpByteRange(rangeHeader, fileSize) {
  if (
    typeof rangeHeader !== "string" ||
    !Number.isSafeInteger(fileSize) ||
    fileSize <= 0
  ) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());

  if (!match || (!match[1] && !match[2])) {
    return null;
  }

  if (!match[1]) {
    const suffixLength = Number(match[2]);

    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }

    return {
      start: Math.max(0, fileSize - suffixLength),
      end: fileSize - 1,
    };
  }

  const start = Number(match[1]);

  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return null;
  }

  if (!match[2]) {
    return { start, end: fileSize - 1 };
  }

  const requestedEnd = Number(match[2]);

  if (
    !Number.isSafeInteger(requestedEnd) ||
    requestedEnd < start
  ) {
    return null;
  }

  return {
    start,
    end: Math.min(requestedEnd, fileSize - 1),
  };
}

function calculateTorrentFilePieceRange({
  fileOffset,
  fileSize,
  pieceCount,
  pieceLength,
}) {
  const lastFileByte = fileOffset + fileSize - 1;

  if (
    !Number.isSafeInteger(fileOffset) ||
    !Number.isSafeInteger(fileSize) ||
    !Number.isSafeInteger(pieceCount) ||
    !Number.isSafeInteger(pieceLength) ||
    !Number.isSafeInteger(lastFileByte) ||
    fileOffset < 0 ||
    fileSize <= 0 ||
    pieceCount <= 0 ||
    pieceLength <= 0
  ) {
    return null;
  }

  const startPiece = Math.floor(fileOffset / pieceLength);
  const endPiece = Math.min(
    pieceCount - 1,
    Math.floor(lastFileByte / pieceLength),
  );

  if (startPiece >= pieceCount || endPiece < startPiece) {
    return null;
  }

  return { endPiece, startPiece };
}

function calculatePlaybackPieceRange({
  fileOffset,
  fileSize,
  lookaheadBytes,
  pieceCount,
  pieceLength,
  requestedEnd,
  start,
}) {
  const values = [
    fileOffset,
    fileSize,
    lookaheadBytes,
    pieceCount,
    pieceLength,
    requestedEnd,
    start,
  ];

  if (
    values.some((value) => !Number.isSafeInteger(value)) ||
    fileOffset < 0 ||
    fileSize <= 0 ||
    lookaheadBytes <= 0 ||
    pieceCount <= 0 ||
    pieceLength <= 0 ||
    start < 0 ||
    start >= fileSize ||
    requestedEnd < start
  ) {
    return null;
  }

  const end = Math.min(
    fileSize - 1,
    requestedEnd,
    start + lookaheadBytes - 1,
  );
  const startPiece = Math.max(
    0,
    Math.floor((fileOffset + start) / pieceLength),
  );
  const endPiece = Math.min(
    pieceCount - 1,
    Math.floor((fileOffset + end) / pieceLength),
  );

  if (startPiece >= pieceCount || endPiece < startPiece) {
    return null;
  }

  return {
    end,
    endPiece,
    startPiece,
  };
}

function shouldPrefetchWatchFile({
  complete,
  consumerCount,
  downloadActive,
}) {
  return Boolean(
    !complete &&
      !downloadActive &&
      Number.isFinite(Number(consumerCount)) &&
      Number(consumerCount) > 0,
  );
}

function shouldRecoverStalledTransfer({
  active,
  complete,
  lastProgressAt,
  lastRecoveryAt,
  maxRecoveryAttempts,
  now,
  recoveryAttempts,
  recoveryCooldownMs,
  stallAfterMs,
}) {
  const numericNow = Number(now);
  const numericLastProgressAt = Number(lastProgressAt);
  const numericLastRecoveryAt = Number(lastRecoveryAt);
  const numericAttempts = Number(recoveryAttempts);
  const numericMaxAttempts = Number(maxRecoveryAttempts);
  const numericCooldown = Number(recoveryCooldownMs);
  const numericStallAfter = Number(stallAfterMs);

  return Boolean(
    active &&
      !complete &&
      Number.isFinite(numericNow) &&
      Number.isFinite(numericLastProgressAt) &&
      numericNow - numericLastProgressAt >= numericStallAfter &&
      numericNow - numericLastRecoveryAt >= numericCooldown &&
      numericAttempts < numericMaxAttempts,
  );
}

function resetTransferRecoveryState(state, downloaded, now = Date.now()) {
  const timestamp = Number(now);

  state.lastDownloadedBytes = Math.max(0, Number(downloaded) || 0);
  state.lastPeerRecoveryAt = 0;
  state.lastProgressAt = Number.isFinite(timestamp)
    ? timestamp
    : Date.now();
  state.peerRecoveryAttempts = 0;

  return state;
}

function resetExpiredStalledTransferRecoveryBudget(
  state,
  {
    maxRecoveryAttempts,
    now = Date.now(),
    recoveryResetMs,
  },
) {
  const numericAttempts = Number(state?.peerRecoveryAttempts);
  const numericLastRecoveryAt = Number(state?.lastPeerRecoveryAt);
  const numericMaxAttempts = Number(maxRecoveryAttempts);
  const numericNow = Number(now);
  const numericResetAfter = Number(recoveryResetMs);

  if (
    !state ||
    !Number.isFinite(numericAttempts) ||
    !Number.isFinite(numericLastRecoveryAt) ||
    !Number.isFinite(numericMaxAttempts) ||
    !Number.isFinite(numericNow) ||
    !Number.isFinite(numericResetAfter) ||
    numericMaxAttempts <= 0 ||
    numericResetAfter <= 0 ||
    numericAttempts < numericMaxAttempts ||
    numericNow - numericLastRecoveryAt < numericResetAfter
  ) {
    return false;
  }

  state.peerRecoveryAttempts = 0;

  return true;
}

function addTorrentWithCancellation({
  client,
  destroyTorrent,
  options,
  source,
  timeoutMs,
  validateTorrent,
}) {
  let torrent = null;
  let settled = false;
  let timeoutId = null;
  let rejectPromise = null;
  let resolvePromise = null;

  const cleanupListeners = () => {
    clearTimeout(timeoutId);
    torrent?.removeListener?.("error", handleError);
  };
  const rejectAndDestroy = (reason) => {
    if (settled) {
      return false;
    }

    settled = true;
    cleanupListeners();

    Promise.resolve()
      .then(() => destroyTorrent?.(torrent))
      .catch(() => {
        // Preserve the startup/cancellation error. Cleanup is best-effort here.
      })
      .finally(() => rejectPromise(reason));

    return true;
  };
  const handleError = (error) => {
    // WebTorrent reports a duplicate on the just-created torrent, then invokes
    // the ready callback with the existing torrent in the same call stack.
    queueMicrotask(() => rejectAndDestroy(error));
  };
  const handleReady = (readyTorrent) => {
    if (settled) {
      return;
    }

    try {
      validateTorrent?.(readyTorrent);
    } catch (error) {
      rejectAndDestroy(error);
      return;
    }

    settled = true;
    cleanupListeners();
    resolvePromise(readyTorrent);
  };
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  try {
    torrent = client.add(source, options, handleReady);
  } catch (error) {
    settled = true;
    rejectPromise(error);

    return {
      cancel: () => false,
      promise,
      torrent,
    };
  }

  if (!settled) {
    torrent?.once?.("error", handleError);
  }

  if (!settled && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      rejectAndDestroy(new Error("Torrent metadata source timed out"));
    }, timeoutMs);
    timeoutId.unref?.();
  }

  return {
    cancel: (reason = new Error("Torrent startup canceled")) =>
      rejectAndDestroy(reason),
    promise,
    torrent,
  };
}

module.exports = {
  addTorrentWithCancellation,
  calculatePlaybackPieceRange,
  calculateTorrentFilePieceRange,
  parseHttpByteRange,
  resetExpiredStalledTransferRecoveryBudget,
  resetTransferRecoveryState,
  shouldPrefetchWatchFile,
  shouldRecoverStalledTransfer,
};
