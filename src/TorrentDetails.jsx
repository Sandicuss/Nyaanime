import { useEffect, useRef, useState } from "react";
import {
  canCancelDownload,
  canControlDownload,
  clampProgress,
  formatBytes,
  formatPercent,
  formatSpeed,
  getDownloadEtaLabel,
  getDownloadLocationLabel,
  getDownloadMessage,
  getDownloadStatusLabel,
  isDownloadActive,
} from "./downloads.js";
import DownloadSpeedLimit from "./DownloadSpeedLimit.jsx";

function getEpisodeTitle(episode) {
  const title = episode?.title?.en || episode?.nameTvdb || "Untitled";
  const episodeNumber = String(episode?.episode ?? "");
  const entryLabel = /^\d+$/.test(episodeNumber)
    ? `Episode ${episodeNumber}`
    : `${episode?.type ?? "Entry"} ${episodeNumber}`;

  return `${title} - ${entryLabel}`;
}

function getFilePath(file) {
  return file.path || file.name;
}

function getEpisodeMatchScore(file, episode) {
  const episodeNumber = Number(episode?.episode);

  if (!Number.isInteger(episodeNumber) || episodeNumber < 0) {
    return 0;
  }

  const fileName = file.name.replace(/\.[^.]+$/, "");
  const escapedEpisode = String(episodeNumber).replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );
  const patterns = [
    { pattern: new RegExp(`S\\d{1,2}E0*${escapedEpisode}\\b`, "i"), score: 120 },
    { pattern: new RegExp(`\\b(?:episode|ep)\\s*0*${escapedEpisode}\\b`, "i"), score: 100 },
    {
      pattern: new RegExp(
        `(?:^|[\\s._()\\[\\]-])0*${escapedEpisode}(?:v\\d+)?(?:$|[\\s._()\\[\\]-])`,
        "i",
      ),
      score: 60,
    },
  ];

  return patterns.find(({ pattern }) => pattern.test(fileName))?.score ?? 0;
}

function TorrentDetails({
  anime,
  downloadActionLoading,
  downloadProgress,
  downloadSpeedLimitBytesPerSecond,
  downloadSpeedLimitError,
  episode,
  release,
  selectedFileIndex,
  onBack,
  onCancelDownload,
  onFileSelectionChange,
  onPauseDownload,
  onResumeDownload,
  onStartDownload,
  onSpeedLimitChange,
  onWatch,
}) {
  const [statusMessage, setStatusMessage] = useState("");
  const [downloadLoading, setDownloadLoading] = useState(false);
  const [downloadFolderPath, setDownloadFolderPath] = useState("");
  const [torrentMetadata, setTorrentMetadata] = useState(null);
  const [metadataLoading, setMetadataLoading] = useState(false);
  const [metadataError, setMetadataError] = useState(null);
  const [fileFilter, setFileFilter] = useState("");
  const selectedFileIndexRef = useRef(selectedFileIndex);
  const animeTitle = anime.title.english || anime.title.romaji;
  const episodeTitle = getEpisodeTitle(episode);
  const isBatchRelease = Boolean(release.isBatchRelease || release.is_batch);
  const videoFiles = (torrentMetadata?.files ?? [])
    .filter((file) => file.isVideo)
    .map((file) => ({
      ...file,
      matchScore: getEpisodeMatchScore(file, episode),
    }))
    .sort((a, b) => b.matchScore - a.matchScore || a.index - b.index);
  const normalizedFilter = fileFilter.trim().toLowerCase();
  const visibleVideoFiles = videoFiles.filter((file) =>
    getFilePath(file).toLowerCase().includes(normalizedFilter),
  );
  const selectedVideoFile = videoFiles.find(
    (file) => file.index === selectedFileIndex,
  );
  const fileSelectionReady = !isBatchRelease || Boolean(selectedVideoFile);
  const downloadStatus = downloadProgress?.status ?? "";
  const downloadIsActive = isDownloadActive(downloadStatus);
  const downloadCanControl = canControlDownload(downloadStatus);
  const downloadCanCancel = canCancelDownload(downloadStatus);
  const downloadIsPaused = downloadStatus === "paused";
  const downloadIsComplete = downloadStatus === "complete";
  const downloadDestinationPath =
    downloadFolderPath || downloadProgress?.destinationFolderPath || "";
  const displayedStatusMessage =
    getDownloadMessage(downloadProgress) || statusMessage;
  const downloadProgressValue = clampProgress(downloadProgress?.progress);
  const downloadPanelClassName = [
    "download-progress-panel",
    downloadStatus ? `download-status-${downloadStatus}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  useEffect(() => {
    selectedFileIndexRef.current = selectedFileIndex;
  }, [selectedFileIndex]);

  useEffect(() => {
    if (!isBatchRelease) {
      return undefined;
    }

    let canceled = false;

    async function inspectBatch() {
      try {
        setMetadataLoading(true);
        setMetadataError(null);
        setTorrentMetadata(null);
        setFileFilter("");
        const metadata = await window.myAPI.inspectWatchTorrent(
          release.magnet_uri,
        );

        if (canceled) {
          return;
        }

        if (metadata.error) {
          setMetadataError(metadata.error);
          return;
        }

        setTorrentMetadata(metadata);
        const files = (metadata.files ?? [])
          .filter((file) => file.isVideo)
          .map((file) => ({
            ...file,
            matchScore: getEpisodeMatchScore(file, episode),
          }));
        const topScore = Math.max(0, ...files.map((file) => file.matchScore));
        const likelyMatches = files.filter(
          (file) => topScore > 0 && file.matchScore === topScore,
        );
        const currentSelectionStillExists = files.some(
          (file) => file.index === selectedFileIndexRef.current,
        );

        if (!currentSelectionStillExists) {
          if (likelyMatches.length === 1) {
            onFileSelectionChange(likelyMatches[0].index);
          } else if (files.length === 1) {
            onFileSelectionChange(files[0].index);
          } else {
            onFileSelectionChange(null);
          }
        }
      } catch (inspectionError) {
        if (!canceled) {
          setMetadataError(
            inspectionError.message || "Could not inspect this batch torrent.",
          );
        }
      } finally {
        if (!canceled) {
          setMetadataLoading(false);
        }
      }
    }

    inspectBatch();

    return () => {
      canceled = true;
    };
  }, [
    episode,
    isBatchRelease,
    onFileSelectionChange,
    release.magnet_uri,
  ]);

  function handleWatch() {
    onWatch(selectedFileIndex);
  }

  async function handleDownload() {
    try {
      setDownloadLoading(true);
      setStatusMessage("Choose a download folder.");
      const downloadFolder = await window.myAPI.chooseDownloadFolder();

      if (downloadFolder.canceled) {
        setStatusMessage("");
        return;
      }

      setDownloadFolderPath(downloadFolder.filePaths[0]);
      setStatusMessage("Starting download...");
      const response = await onStartDownload(
        release.magnet_uri,
        downloadFolder.filePaths[0],
        isBatchRelease ? selectedFileIndex : null,
        release.torrent_url,
      );
      if (response?.error) {
        setStatusMessage(response.error);
        return;
      }

      setStatusMessage(response?.message ?? "Download started.");
    } catch (error) {
      setStatusMessage(error.message || "Could not start the download.");
    } finally {
      setDownloadLoading(false);
    }
  }

  return (
    <main className="torrent-details">
      <button type="button" className="back-button" onClick={onBack}>
        Back
      </button>

      <section className="torrent-layout">
        <img src={anime.coverImage.large} alt={`${animeTitle} cover`} />

        <div>
          <p className="eyebrow">{episodeTitle}</p>
          <h1>{animeTitle}</h1>
          <p className="selected-release-title">{release.title}</p>

          <dl className="torrent-summary">
            <div>
              <dt>Quality</dt>
              <dd>{release.quality ?? "Unknown"}</dd>
            </div>
            <div>
              <dt>Group</dt>
              <dd>{release.group ?? "Unknown"}</dd>
            </div>
            <div>
              <dt>{isBatchRelease ? "Batch size" : "Size"}</dt>
              <dd>{formatBytes(release.total_size)}</dd>
            </div>
          </dl>

          {isBatchRelease && (
            <section className="batch-file-picker">
              <div className="batch-file-heading">
                <div>
                  <p className="eyebrow">Choose one video</p>
                  <h2>Select the episode file</h2>
                </div>
                {torrentMetadata && (
                  <span>{videoFiles.length} video files</span>
                )}
              </div>

              {metadataLoading ? (
                <div className="status-block compact-status">
                  <span className="spinner" aria-hidden="true" />
                  <p>Reading the batch file list...</p>
                </div>
              ) : metadataError ? (
                <p className="error-message">{metadataError}</p>
              ) : videoFiles.length === 0 ? (
                <p className="empty-message">
                  No supported video files were found in this batch.
                </p>
              ) : (
                <>
                  {videoFiles.length > 8 && (
                    <label className="batch-file-search">
                      <span>Filter files</span>
                      <input
                        type="search"
                        placeholder={`Try ${episode.episode} or a season name`}
                        value={fileFilter}
                        onChange={(event) => setFileFilter(event.target.value)}
                      />
                    </label>
                  )}

                  <div className="batch-file-list" role="radiogroup">
                    {visibleVideoFiles.map((file) => (
                      <label
                        className={`batch-file-option${
                          file.index === selectedFileIndex ? " is-selected" : ""
                        }`}
                        key={file.index}
                      >
                        <input
                          type="radio"
                          name="batch-video-file"
                          checked={file.index === selectedFileIndex}
                          onChange={() => onFileSelectionChange(file.index)}
                        />
                        <span>
                          <strong>{getFilePath(file)}</strong>
                          <small>{formatBytes(file.length)}</small>
                        </span>
                        {file.matchScore > 0 && <b>Episode match</b>}
                      </label>
                    ))}
                  </div>

                  {visibleVideoFiles.length === 0 && (
                    <p className="empty-message">No files match that filter.</p>
                  )}

                  {selectedVideoFile ? (
                    <p className="selected-batch-file">
                      Selected: <strong>{getFilePath(selectedVideoFile)}</strong>
                    </p>
                  ) : (
                    <p className="batch-selection-help">
                      Choose the file that matches {episodeTitle}. Nothing starts
                      downloading until you press Watch or Download.
                    </p>
                  )}
                </>
              )}
            </section>
          )}

          <div className="torrent-actions">
            <button
              type="button"
              className="primary-button"
              disabled={!fileSelectionReady}
              onClick={handleWatch}
            >
              Watch now
            </button>

            <button
              type="button"
              className="secondary-button"
              disabled={downloadLoading || downloadIsActive || !fileSelectionReady}
              onClick={handleDownload}
            >
              {downloadLoading
                ? "Starting..."
                : isBatchRelease
                  ? "Download episode"
                  : "Download"}
            </button>
          </div>

          <DownloadSpeedLimit
            bytesPerSecond={downloadSpeedLimitBytesPerSecond}
            error={downloadSpeedLimitError}
            onChange={onSpeedLimitChange}
          />

          {displayedStatusMessage && (
            <p className="status-message">{displayedStatusMessage}</p>
          )}

          {downloadProgress && (
            <section className={downloadPanelClassName} aria-live="polite">
              <div className="download-progress-heading">
                <div>
                  <span>{getDownloadStatusLabel(downloadProgress.status)}</span>
                  <strong>{downloadProgress.name || release.title}</strong>
                </div>
                <b>{formatPercent(downloadProgress.progress)}</b>
              </div>

              <progress max="1" value={downloadProgressValue} />

              <dl className="download-stats">
                <div>
                  <dt>Downloaded</dt>
                  <dd>
                    {formatBytes(downloadProgress.downloaded)} /{" "}
                    {formatBytes(downloadProgress.totalSize)}
                  </dd>
                </div>
                <div>
                  <dt>Speed</dt>
                  <dd>{formatSpeed(downloadProgress.downloadSpeed)}</dd>
                </div>
                <div>
                  <dt>ETA</dt>
                  <dd>{getDownloadEtaLabel(downloadProgress)}</dd>
                </div>
                <div>
                  <dt>Peers</dt>
                  <dd>{downloadProgress.peers ?? 0}</dd>
                </div>
              </dl>

              {downloadProgress.message && (
                <p className="download-progress-message">
                  {downloadProgress.message}
                </p>
              )}

              {downloadDestinationPath && (
                <p className="download-location">
                  {getDownloadLocationLabel(
                    downloadStatus,
                    downloadProgress.staged,
                  )}{" "}
                  {downloadDestinationPath}
                </p>
              )}

              {downloadCanCancel && (
                <div className="download-panel-actions">
                  {downloadCanControl && (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={Boolean(downloadActionLoading)}
                      onClick={
                        downloadIsPaused
                          ? () => onResumeDownload(downloadProgress.infoHash)
                          : () => onPauseDownload(downloadProgress.infoHash)
                      }
                    >
                      {downloadActionLoading === "pause"
                        ? "Pausing..."
                        : downloadActionLoading === "resume"
                          ? "Resuming..."
                          : downloadIsPaused
                            ? "Resume"
                            : "Pause"}
                    </button>
                  )}

                  <button
                    type="button"
                    className="danger-button"
                    disabled={Boolean(downloadActionLoading)}
                    onClick={() => onCancelDownload(downloadProgress.infoHash)}
                  >
                    {downloadActionLoading === "cancel" ? "Canceling..." : "Cancel"}
                  </button>
                </div>
              )}

              {downloadIsComplete && (
                <div className="download-complete-banner">
                  <span className="download-complete-mark" aria-hidden="true" />
                  <div>
                    <strong>Download complete</strong>
                    <span>The file is ready in the selected folder.</span>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </section>
    </main>
  );
}

export default TorrentDetails;
