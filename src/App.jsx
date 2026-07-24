import { useEffect, useMemo, useState } from "react";
import {
  canCancelDownload,
  canControlDownload,
  clampProgress,
  formatPercent,
  formatSpeed,
  getDownloadEtaLabel,
  getDownloadStatusLabel,
  isDownloadActive,
  isSettledDownload,
} from "./downloads.js";
import DownloadSpeedLimit from "./DownloadSpeedLimit.jsx";
import {
  getDailyAiringSchedule,
  getRecentlyAiredAnime,
  searchAnime,
} from "./anilist.js";
import AiringSchedule from "./AiringSchedule.jsx";
import AnimeCard from "./AnimeCard.jsx";
import AnimeDetails from "./AnimeDetails.jsx";
import TorrentDetails from "./TorrentDetails.jsx";
import UpdateManager from "./UpdateManager.jsx";
import WatchPage from "./WatchPage.jsx";
import sonicRunning from "./assets/sonic-running.gif";

const ANIME_PER_PAGE = 12;
function AppTopBar({
  downloadActionLoadingByInfoHash,
  downloads,
  downloadSpeedLimitBytesPerSecond,
  downloadSpeedLimitError,
  onCancelDownload,
  onClearSettledDownloads,
  onHome,
  onPauseDownload,
  onResumeDownload,
  onSpeedLimitChange,
  updateBusy,
}) {
  const activeDownloadCount = downloads.filter((download) =>
    isDownloadActive(download.status),
  ).length;
  const settledDownloadCount = downloads.filter((download) =>
    isSettledDownload(download.status),
  ).length;

  return (
    <header className="app-top-bar">
      <button type="button" className="app-top-brand" onClick={onHome}>
        <span className="brand-mark">NYA</span>
        <strong>NyaAnime</strong>
      </button>

      <div className="app-top-actions">
        <UpdateManager busy={updateBusy} />

        <details className="download-dropdown">
          <summary>
            <span>Downloads</span>
            <b>{activeDownloadCount}</b>
          </summary>

          <div className="download-dropdown-panel">
            <header className="download-dropdown-header">
              <div>
                <span>Transfers</span>
                <strong>
                  {downloads.length === 0
                    ? "No downloads"
                    : `${downloads.length} ${downloads.length === 1 ? "item" : "items"}`}
                </strong>
              </div>

              {settledDownloadCount > 0 && (
                <button
                  type="button"
                  className="text-button"
                  onClick={onClearSettledDownloads}
                >
                  Clear finished
                </button>
              )}
            </header>

            <DownloadSpeedLimit
              bytesPerSecond={downloadSpeedLimitBytesPerSecond}
              error={downloadSpeedLimitError}
              onChange={onSpeedLimitChange}
            />

            {downloads.length === 0 ? (
              <p className="download-dropdown-empty">No active downloads.</p>
            ) : (
              <div className="download-dropdown-list">
                {downloads.map((download) => {
                  const actionLoading =
                    downloadActionLoadingByInfoHash[download.infoHash] ?? "";
                  const controllable = canControlDownload(download.status);
                  const cancelable = canCancelDownload(download.status);
                  const paused = download.status === "paused";

                  return (
                    <article
                      className={`download-dropdown-item download-status-${download.status}`}
                      key={download.infoHash}
                    >
                      <div className="download-dropdown-item-heading">
                        <div>
                          <span>{getDownloadStatusLabel(download.status)}</span>
                          <strong title={download.name}>
                            {download.name || "Preparing torrent"}
                          </strong>
                        </div>
                        <b>{formatPercent(download.progress)}</b>
                      </div>

                      <progress
                        max="1"
                        value={clampProgress(download.progress)}
                      />

                      <dl className="download-dropdown-stats">
                        <div>
                          <dt>Speed</dt>
                          <dd>{formatSpeed(download.downloadSpeed)}</dd>
                        </div>
                        <div>
                          <dt>ETA</dt>
                          <dd>{getDownloadEtaLabel(download)}</dd>
                        </div>
                        <div>
                          <dt>Peers</dt>
                          <dd>{download.peers ?? 0}</dd>
                        </div>
                      </dl>

                      {download.message && (
                        <p className="download-dropdown-message">
                          {download.message}
                        </p>
                      )}

                      {cancelable && (
                        <div className="download-dropdown-actions">
                          {controllable && (
                            <button
                              type="button"
                              className="secondary-button"
                              disabled={Boolean(actionLoading)}
                              onClick={() =>
                                paused
                                  ? onResumeDownload(download.infoHash)
                                  : onPauseDownload(download.infoHash)
                              }
                            >
                              {actionLoading === "pause"
                                ? "Pausing..."
                                : actionLoading === "resume"
                                  ? "Resuming..."
                                  : paused
                                    ? "Resume"
                                    : "Pause"}
                            </button>
                          )}

                          <button
                            type="button"
                            className="danger-button"
                            disabled={Boolean(actionLoading)}
                            onClick={() =>
                              onCancelDownload(download.infoHash)
                            }
                          >
                            {actionLoading === "cancel"
                              ? "Canceling..."
                              : "Cancel"}
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </details>
      </div>
    </header>
  );
}

function App() {
  const [animeList, setAnimeList] = useState([]);
  const [animeError, setAnimeError] = useState(null);
  const [animeLoading, setAnimeLoading] = useState(true);
  const [pageInfo, setPageInfo] = useState({ hasNextPage: false });
  const [currentPage, setCurrentPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [activeSearch, setActiveSearch] = useState("");
  const [schedule, setSchedule] = useState([]);
  const [scheduleError, setScheduleError] = useState(null);
  const [scheduleLoading, setScheduleLoading] = useState(true);
  const [scheduleDate, setScheduleDate] = useState(() => new Date());
  const [selectedAnime, setSelectedAnime] = useState(null);
  const [selectedEpisode, setSelectedEpisode] = useState(null);
  const [selectedRelease, setSelectedRelease] = useState(null);
  const [selectedFileIndex, setSelectedFileIndex] = useState(null);
  const [watchPageVisible, setWatchPageVisible] = useState(false);
  const [downloadsByInfoHash, setDownloadsByInfoHash] = useState({});
  const [downloadSpeedLimitBytesPerSecond, setDownloadSpeedLimitBytesPerSecond] =
    useState(-1);
  const [downloadSpeedLimitError, setDownloadSpeedLimitError] = useState("");
  const [
    downloadActionLoadingByInfoHash,
    setDownloadActionLoadingByInfoHash,
  ] = useState({});

  const downloads = useMemo(
    () =>
      Object.values(downloadsByInfoHash).sort(
        (first, second) =>
          (second.queueOrder ?? second.firstSeenAt ?? 0) -
          (first.queueOrder ?? first.firstSeenAt ?? 0),
      ),
    [downloadsByInfoHash],
  );

  useEffect(() => {
    if (!window.myAPI?.onDownloadProgress) {
      return undefined;
    }

    return window.myAPI.onDownloadProgress((progress) => {
      if (!progress?.infoHash) {
        return;
      }

      setDownloadsByInfoHash((currentDownloads) => ({
        ...currentDownloads,
        [progress.infoHash]: {
          ...currentDownloads[progress.infoHash],
          ...progress,
          firstSeenAt:
            currentDownloads[progress.infoHash]?.firstSeenAt ?? Date.now(),
          updatedAt: Date.now(),
        },
      }));
    });
  }, []);

  useEffect(() => {
    let canceled = false;

    window.myAPI?.getDownloadSettings?.().then((settings) => {
      if (
        !canceled &&
        settings?.ok &&
        Number.isFinite(settings.downloadSpeedLimitBytesPerSecond)
      ) {
        setDownloadSpeedLimitBytesPerSecond(
          settings.downloadSpeedLimitBytesPerSecond,
        );
      }
    });

    return () => {
      canceled = true;
    };
  }, []);

  useEffect(() => {
    let canceled = false;

    async function loadAnime() {
      try {
        setAnimeLoading(true);
        setAnimeError(null);
        setAnimeList([]);

        const result = activeSearch
          ? await searchAnime(activeSearch, currentPage, ANIME_PER_PAGE)
          : await getRecentlyAiredAnime(currentPage, ANIME_PER_PAGE);

        if (!canceled) {
          setAnimeList(result.anime);
          setPageInfo(result.pageInfo);
        }
      } catch (error) {
        if (!canceled) {
          setAnimeError(error.message || "Could not load anime.");
        }
      } finally {
        if (!canceled) {
          setAnimeLoading(false);
        }
      }
    }

    loadAnime();

    return () => {
      canceled = true;
    };
  }, [activeSearch, currentPage]);

  useEffect(() => {
    let canceled = false;
    const startOfDay = new Date(scheduleDate);
    const endOfDay = new Date(scheduleDate);

    startOfDay.setHours(0, 0, 0, 0);
    endOfDay.setHours(23, 59, 59, 999);

    async function loadSchedule() {
      try {
        setScheduleLoading(true);
        setScheduleError(null);
        const result = await getDailyAiringSchedule(startOfDay, endOfDay);

        if (!canceled) {
          setSchedule(result);
        }
      } catch (error) {
        if (!canceled) {
          setScheduleError(
            error.message || "Could not load the selected day's schedule.",
          );
        }
      } finally {
        if (!canceled) {
          setScheduleLoading(false);
        }
      }
    }

    loadSchedule();

    return () => {
      canceled = true;
    };
  }, [scheduleDate]);

  function cleanupWatchPreviews() {
    window.myAPI?.cleanupWatchSessions?.().catch((error) => {
      console.error("Could not clean up watch previews:", error);
    });
  }

  function handleSearch(event) {
    event.preventDefault();
    setCurrentPage(1);
    setActiveSearch(searchInput.trim());
  }

  function handleClearSearch() {
    setSearchInput("");
    setActiveSearch("");
    setCurrentPage(1);
  }

  function changeScheduleDay(dayOffset) {
    setScheduleDate((currentDate) => {
      const nextDate = new Date(currentDate);
      nextDate.setDate(nextDate.getDate() + dayOffset);
      return nextDate;
    });
  }

  function handleGoHome() {
    handleClearSearch();
    setSelectedAnime(null);
    setSelectedRelease(null);
    setSelectedEpisode(null);
    setSelectedFileIndex(null);
    setWatchPageVisible(false);
    cleanupWatchPreviews();
  }

  function handleSelectRelease(release, episode) {
    setSelectedRelease(release);
    setSelectedEpisode(episode);
    setSelectedFileIndex(null);
    setWatchPageVisible(false);
  }

  function handleWatchMode(fileIndex) {
    setSelectedFileIndex(fileIndex ?? null);
    setWatchPageVisible(true);
  }

  function handleBackToAnimeDetails() {
    setSelectedRelease(null);
    setSelectedEpisode(null);
    setSelectedFileIndex(null);
    setWatchPageVisible(false);
  }

  function handleBackToTorrentDetails() {
    setWatchPageVisible(false);
  }

  async function handleStartDownload(
    magnet,
    folderPath,
    fileIndexes,
    torrentUrl,
  ) {
    return window.myAPI.startDownload(
      magnet,
      folderPath,
      fileIndexes,
      torrentUrl,
    );
  }

  async function handleBulkDownload(selections) {
    const downloadFolder = await window.myAPI.chooseDownloadFolder();

    if (downloadFolder.canceled) {
      return { canceled: true, ok: false };
    }

    const folderPath = downloadFolder.filePaths[0];
    let queuedCount = 0;

    for (const selection of selections) {
      const response = await handleStartDownload(
        selection.release.magnet_uri,
        folderPath,
        null,
        selection.release.torrent_url,
      );

      if (response?.error) {
        return {
          error:
            queuedCount > 0
              ? `${queuedCount} queued before an error: ${response.error}`
              : response.error,
          ok: false,
        };
      }

      queuedCount += 1;
    }

    return { ok: true, queuedCount };
  }

  async function handleDownloadSpeedLimitChange(bytesPerSecond) {
    setDownloadSpeedLimitBytesPerSecond(bytesPerSecond);
    setDownloadSpeedLimitError("");

    try {
      const response = await window.myAPI.setDownloadSpeedLimit(bytesPerSecond);

      if (response?.error) {
        setDownloadSpeedLimitError(response.error);
      }
    } catch (error) {
      setDownloadSpeedLimitError(
        error.message || "Could not update the speed limit.",
      );
    }
  }

  async function handleDownloadAction(infoHash, action, request) {
    if (!infoHash || !request) {
      return;
    }

    try {
      setDownloadActionLoadingByInfoHash((currentLoading) => ({
        ...currentLoading,
        [infoHash]: action,
      }));

      const response = await request(infoHash);

      if (response?.error) {
        setDownloadsByInfoHash((currentDownloads) => ({
          ...currentDownloads,
          [infoHash]: {
            ...currentDownloads[infoHash],
            infoHash,
            message: response.error,
            status: currentDownloads[infoHash]?.status ?? "error",
            updatedAt: Date.now(),
          },
        }));
      }
    } catch (error) {
      setDownloadsByInfoHash((currentDownloads) => ({
        ...currentDownloads,
        [infoHash]: {
          ...currentDownloads[infoHash],
          infoHash,
          message: error.message || `Could not ${action} this download.`,
          status: currentDownloads[infoHash]?.status ?? "error",
          updatedAt: Date.now(),
        },
      }));
    } finally {
      setDownloadActionLoadingByInfoHash((currentLoading) => {
        const nextLoading = { ...currentLoading };

        delete nextLoading[infoHash];

        return nextLoading;
      });
    }
  }

  function handlePauseDownload(infoHash) {
    handleDownloadAction(infoHash, "pause", window.myAPI.pauseDownload);
  }

  function handleResumeDownload(infoHash) {
    handleDownloadAction(infoHash, "resume", window.myAPI.resumeDownload);
  }

  function handleCancelDownload(infoHash) {
    handleDownloadAction(infoHash, "cancel", window.myAPI.cancelDownload);
  }

  function handleClearSettledDownloads() {
    setDownloadsByInfoHash((currentDownloads) =>
      Object.fromEntries(
        Object.entries(currentDownloads).filter(
          ([, download]) => !isSettledDownload(download.status),
        ),
      ),
    );
  }

  function getDownloadForRelease(release) {
    if (!release?.magnet_uri) {
      return null;
    }

    return (
      downloads.find((download) => download.magnetUri === release.magnet_uri) ??
      null
    );
  }

  function renderPage() {
    if (selectedAnime && selectedRelease && selectedEpisode && watchPageVisible) {
      return (
        <WatchPage
          anime={selectedAnime}
          episode={selectedEpisode}
          fileIndex={selectedFileIndex}
          release={selectedRelease}
          onBack={handleBackToTorrentDetails}
        />
      );
    }

    if (selectedAnime && selectedRelease && selectedEpisode) {
      const releaseDownload = getDownloadForRelease(selectedRelease);

      return (
        <TorrentDetails
          anime={selectedAnime}
          downloadActionLoading={
            downloadActionLoadingByInfoHash[releaseDownload?.infoHash] ?? ""
          }
          downloadProgress={releaseDownload}
          downloadSpeedLimitBytesPerSecond={
            downloadSpeedLimitBytesPerSecond
          }
          downloadSpeedLimitError={downloadSpeedLimitError}
          episode={selectedEpisode}
          key={selectedRelease.magnet_uri}
          release={selectedRelease}
          selectedFileIndex={selectedFileIndex}
          onBack={handleBackToAnimeDetails}
          onCancelDownload={handleCancelDownload}
          onFileSelectionChange={setSelectedFileIndex}
          onPauseDownload={handlePauseDownload}
          onResumeDownload={handleResumeDownload}
          onStartDownload={handleStartDownload}
          onSpeedLimitChange={handleDownloadSpeedLimitChange}
          onWatch={handleWatchMode}
        />
      );
    }

    if (selectedAnime) {
      return (
        <AnimeDetails
          anime={selectedAnime}
          onBack={handleGoHome}
          onBulkDownload={handleBulkDownload}
          onSelectRelease={handleSelectRelease}
        />
      );
    }

    return (
      <main className="home-page">
        {activeSearch.toLocaleLowerCase("en").startsWith("sonic") && (
          <div className="sonic-search-runner" aria-hidden="true">
            <img src={sonicRunning} alt="" />
          </div>
        )}

        <header className="app-header home-search-header">
          <form className="anime-search" role="search" onSubmit={handleSearch}>
            <label className="sr-only" htmlFor="anime-search-input">
              Search anime
            </label>
            <input
              id="anime-search-input"
              type="search"
              placeholder="Search anime..."
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
            />
            <button type="submit">Search</button>
          </form>
        </header>

        <div className="home-layout">
          <section className="home-feed">
            <header className="home-feed-header">
              <div>
                <p className="eyebrow">
                  {activeSearch ? "AniList search" : "Latest episodes"}
                </p>
                <h2>
                  {activeSearch
                    ? `Results for "${activeSearch}"`
                    : "Recently updated"}
                </h2>
              </div>

              {activeSearch && (
                <button
                  type="button"
                  className="text-button"
                  onClick={handleClearSearch}
                >
                  Clear search
                </button>
              )}
            </header>

            {animeLoading ? (
              <div className="status-block">
                <span className="spinner" aria-hidden="true" />
                <p>
                  {activeSearch ? "Searching AniList..." : "Loading updates..."}
                </p>
              </div>
            ) : animeError ? (
              <p className="error-message">{animeError}</p>
            ) : animeList.length === 0 ? (
              <p className="empty-message">No anime found.</p>
            ) : (
              <section className="anime-list">
                {animeList.map((anime) => (
                  <AnimeCard
                    key={anime.id}
                    anime={anime}
                    onSelect={setSelectedAnime}
                  />
                ))}
              </section>
            )}

            <nav className="pagination" aria-label="Anime pages">
              <button
                type="button"
                disabled={animeLoading || currentPage === 1}
                onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}
              >
                Previous
              </button>
              <span>Page {currentPage}</span>
              <button
                type="button"
                disabled={animeLoading || !pageInfo.hasNextPage}
                onClick={() => setCurrentPage((page) => page + 1)}
              >
                Next
              </button>
            </nav>
          </section>

          <AiringSchedule
            date={scheduleDate}
            error={scheduleError}
            loading={scheduleLoading}
            schedule={schedule}
            onNextDay={() => changeScheduleDay(1)}
            onPreviousDay={() => changeScheduleDay(-1)}
            onSelect={setSelectedAnime}
          />
        </div>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <AppTopBar
        downloadActionLoadingByInfoHash={downloadActionLoadingByInfoHash}
        downloads={downloads}
        downloadSpeedLimitBytesPerSecond={
          downloadSpeedLimitBytesPerSecond
        }
        downloadSpeedLimitError={downloadSpeedLimitError}
        onCancelDownload={handleCancelDownload}
        onClearSettledDownloads={handleClearSettledDownloads}
        onHome={handleGoHome}
        onPauseDownload={handlePauseDownload}
        onResumeDownload={handleResumeDownload}
        onSpeedLimitChange={handleDownloadSpeedLimitChange}
        updateBusy={
          watchPageVisible ||
          downloads.some((download) => isDownloadActive(download.status))
        }
      />
      {renderPage()}
    </div>
  );
}

export default App;
