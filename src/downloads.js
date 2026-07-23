export function formatBytes(bytes) {
  const number = Number(bytes);

  if (!Number.isFinite(number) || number <= 0) {
    return "Unknown size";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  const unitIndex = Math.floor(Math.log(number) / Math.log(1024));
  const size = number / 1024 ** unitIndex;

  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

export function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return "0 B/s";
  }

  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatSpeedLimit(bytesPerSecond) {
  const number = Number(bytesPerSecond);

  if (!Number.isFinite(number) || number < 0) {
    return "Unlimited";
  }

  return `${(number / 1024 / 1024).toFixed(number < 10 * 1024 * 1024 ? 1 : 0)} MB/s`;
}

export function formatPercent(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return "0.0%";
  }

  return `${Math.min(100, Math.max(0, number * 100)).toFixed(1)}%`;
}

export function clampProgress(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return 0;
  }

  return Math.min(1, Math.max(0, number));
}

export function getDownloadStatusLabel(status) {
  switch (status) {
    case "queued":
      return "Queued";
    case "starting":
      return "Starting";
    case "saving":
      return "Saving";
    case "complete":
      return "Complete";
    case "paused":
      return "Paused";
    case "canceled":
      return "Canceled";
    case "error":
      return "Error";
    default:
      return "Downloading";
  }
}

export function getDownloadEtaLabel(progress) {
  switch (progress?.status) {
    case "queued":
      return progress?.queuePosition
        ? `Queue ${progress.queuePosition}`
        : "Waiting";
    case "starting":
      return "Preparing";
    case "saving":
      return "Saving";
    case "complete":
      return "Finished";
    case "paused":
      return "Paused";
    case "canceled":
      return "Canceled";
    case "error":
      return "Stopped";
    default:
      return progress?.eta ?? "Unknown";
  }
}

export function getDownloadLocationLabel(status, staged) {
  if (status === "complete") {
    return "Saved to";
  }

  if (status === "saving") {
    return "Copying to";
  }

  if (status === "canceled") {
    return staged ? "Canceled before saving to" : "Partial file in";
  }

  return staged ? "Will save to" : "Saving to";
}

export function getDownloadMessage(progress) {
  if (!progress) {
    return "";
  }

  if (progress.message) {
    return progress.message;
  }

  switch (progress.status) {
    case "queued":
      return progress.queuePosition
        ? `Waiting in queue at position ${progress.queuePosition}.`
        : "Waiting for the active download to finish.";
    case "complete":
      return "Download complete. Seeding has stopped.";
    case "saving":
      return "Copying the finished file to your selected folder...";
    case "paused":
      return "Download paused.";
    case "canceled":
      return "Download canceled.";
    case "error":
      return "The download stopped because of an error.";
    default:
      return "";
  }
}

export function isDownloadActive(status) {
  return ["downloading", "paused", "queued", "saving", "starting"].includes(
    status,
  );
}

export function canControlDownload(status) {
  return status === "downloading" || status === "paused";
}

export function canCancelDownload(status) {
  return ["downloading", "paused", "queued", "starting"].includes(status);
}

export function isSettledDownload(status) {
  return ["canceled", "complete", "error"].includes(status);
}
