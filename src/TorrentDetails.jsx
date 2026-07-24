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
  const isBatchRelease = Boolean(release.isBatchRelease || release.is_batch);
  const [statusMessage, setStatusMessage] = useState("");
  const [downloadLoading, setDownloadLoading] = useState(false);
  const [downloadFolderPath, setDownloadFolderPath] = useState("");
  const [torrentMetadata, setTorrentMetadata] = useState(null);
  const [metadataLoading, setMetadataLoading] = useState(false);
  const [metadataError, setMetadataError] = useState(null);
  const [fileFilter, setFileFilter] = useState("");
  const [batchDownloadDialogOpen, setBatchDownloadDialogOpen] =
    useState(isBatchRelease);
  const [batchDownloadFilter, setBatchDownloadFilter] = useState("");
  const [batchSelectedFileIndexes, setBatchSelectedFileIndexes] = useState([]);
  const selectedFileIndexRef = useRef(selectedFileIndex);
  const animeTitle = anime.title.english || anime.title.romaji;
  const episodeTitle = getEpisodeTitle(episode);
  const batchFiles = torrentMetadata?.files ?? [];
  const normalizedBatchDownloadFilter = batchDownloadFilter
    .trim()
    .toLowerCase();
  const visibleBatchFiles = batchFiles.filter((file) =>
    getFilePath(file).toLowerCase().includes(normalizedBatchDownloadFilter),
  );
  const selectedBatchFileIndexSet = new Set(batchSelectedFileIndexes);
  const selectedBatchFiles = batchFiles.filter((file) =>
    selectedBatchFileIndexSet.has(file.index),
  );
  const selectedBatchTotalSize = selectedBatchFiles.reduce(
    (total, file) => total + file.length,
    0,
  );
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
        setBatchSelectedFileIndexes(
          (metadata.files ?? []).map((file) => file.index),
        );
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

  useEffect(() => {
    if (!batchDownloadDialogOpen) {
      return undefined;
    }

    function handleKeyDown(event) {
      if (event.key === "Escape" && !downloadLoading) {
        setBatchDownloadDialogOpen(false);
      }
    }

    window.addEventListener("keydown", handleKeyDown);

    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [batchDownloadDialogOpen, downloadLoading]);

  function handleWatch() {
    onWatch(selectedFileIndex);
  }

  async function handleDownload(fileIndexes = null) {
    if (isBatchRelease && (!Array.isArray(fileIndexes) || fileIndexes.length === 0)) {
      setStatusMessage("Select at least one file from this batch.");
      return;
    }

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
        isBatchRelease ? fileIndexes : null,
        release.torrent_url,
      );
      if (response?.error) {
        setStatusMessage(response.error);
        return;
      }

      setStatusMessage(response?.message ?? "Download started.");
      setBatchDownloadDialogOpen(false);
    } catch (error) {
      setStatusMessage(error.message || "Could not start the download.");
    } finally {
      setDownloadLoading(false);
    }
  }

  function toggleBatchDownloadFile(fileIndex) {
    setBatchSelectedFileIndexes((currentIndexes) =>
      currentIndexes.includes(fileIndex)
        ? currentIndexes.filter((index) => index !== fileIndex)
        : [...currentIndexes, fileIndex].sort((left, right) => left - right),
    );
  }

  function openBatchDownloadDialog() {
    setBatchDownloadFilter("");
    setBatchDownloadDialogOpen(true);
  }

  return (
    <>
      {isBatchRelease && batchDownloadDialogOpen && (
        <div className="batch-download-dialog-backdrop">
          <section
            className="batch-download-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="batch-download-dialog-title"
          >
            <header className="batch-download-dialog-header">
              <div>
                <p className="eyebrow">Batch torrent</p>
                <h2 id="batch-download-dialog-title">
                  Choose files to download
                </h2>
                <p>{release.title}</p>
              </div>
              <button
                type="button"
                className="batch-download-dialog-close"
                aria-label="Close file selection"
                disabled={downloadLoading}
                onClick={() => setBatchDownloadDialogOpen(false)}
              >
                ×
              </button>
            </header>

            {metadataLoading ? (
              <div className="batch-download-dialog-status">
                <span className="spinner" aria-hidden="true" />
                <p>Reading the batch file list...</p>
              </div>
            ) : metadataError ? (
              <div className="batch-download-dialog-status">
                <p className="error-message">{metadataError}</p>
              </div>
            ) : batchFiles.length === 0 ? (
              <div className="batch-download-dialog-status">
                <p className="empty-message">
                  No downloadable files were found in this batch.
                </p>
              </div>
            ) : (
              <>
                <div className="batch-download-toolbar">
                  <div className="batch-download-selection-actions">
                    <button
                      type="button"
                      onClick={() =>
                        setBatchSelectedFileIndexes(
                          batchFiles.map((file) => file.index),
                        )
                      }
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      onClick={() => setBatchSelectedFileIndexes([])}
                    >
                      Select none
                    </button>
                  </div>

                  <label className="batch-download-search">
                    <span className="visually-hidden">Filter batch files</span>
                    <input
                      type="search"
                      placeholder="Filter files..."
                      value={batchDownloadFilter}
                      onChange={(event) =>
                        setBatchDownloadFilter(event.target.value)
                      }
                    />
                  </label>
                </div>

                <div className="batch-download-file-table">
                  <div
                    className="batch-download-file-head"
                    aria-hidden="true"
                  >
                    <span>Name</span>
                    <span>Size</span>
                  </div>
                  <div className="batch-download-file-list">
                    {visibleBatchFiles.map((file) => (
                      <label
                        className={`batch-download-file${
                          selectedBatchFileIndexSet.has(file.index)
                            ? " is-selected"
                            : ""
                        }`}
                        key={file.index}
                      >
                        <input
                          type="checkbox"
                          checked={selectedBatchFileIndexSet.has(file.index)}
                          onChange={() => toggleBatchDownloadFile(file.index)}
                        />
                        <span>
                          <strong>{getFilePath(file)}</strong>
                          {file.isVideo && <small>Video</small>}
                        </span>
                        <b>{formatBytes(file.length)}</b>
                      </label>
                    ))}
                  </div>
                  {visibleBatchFiles.length === 0 && (
                    <p className="batch-download-empty">
                      No files match that filter.
                    </p>
                  )}
                </div>
              </>
            )}

            <footer className="batch-download-dialog-footer">
              <p>
                <strong>{selectedBatchFiles.length}</strong> of{" "}
                {batchFiles.length} files selected
                {selectedBatchFiles.length > 0 &&
                  ` · ${formatBytes(selectedBatchTotalSize)}`}
              </p>
              <div>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={downloadLoading}
                  onClick={() => setBatchDownloadDialogOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="primary-button"
                  disabled={
                    metadataLoading ||
                    Boolean(metadataError) ||
                    downloadLoading ||
                    selectedBatchFiles.length === 0
                  }
                  onClick={() => handleDownload(batchSelectedFileIndexes)}
                >
                  {downloadLoading ? "Starting..." : "Download selected"}
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}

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
                  <p className="eyebrow">Watch from this batch</p>
                  <h2>Choose one video to watch</h2>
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
              disabled={
                downloadLoading ||
                downloadIsActive ||
                (isBatchRelease && metadataLoading)
              }
              onClick={
                isBatchRelease ? openBatchDownloadDialog : () => handleDownload()
              }
            >
              {downloadLoading
                ? "Starting..."
                : isBatchRelease
                  ? "Choose files to download"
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
    </>
  );
}

export default TorrentDetails;
