import { useEffect, useRef, useState } from "react";
import { getEpisodeTitleMatchPriority } from "./releaseMatching.js";
import { getBatchReleases, getEpisodeReleases } from "./releases.js";

function formatBytes(bytes) {
  const number = Number(bytes);

  if (!Number.isFinite(number) || number <= 0) {
    return "Unknown size";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  const unitIndex = Math.floor(Math.log(number) / Math.log(1024));
  const size = number / 1024 ** unitIndex;

  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

function getReleaseKey(release) {
  return release.id ?? release.tosho_id ?? release.magnet_uri;
}

function formatReleaseDate(release) {
  const dateValue =
    release.timestamp ??
    release.torrent_timestamp ??
    release.created_at ??
    release.pubDate ??
    release.date;

  if (!dateValue) {
    return "Unknown date";
  }

  const date =
    typeof dateValue === "number"
      ? new Date(dateValue < 10000000000 ? dateValue * 1000 : dateValue)
      : new Date(dateValue);

  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");

  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

function getLiveSeederSortValue(release, liveStatsByReleaseKey) {
  const liveStats = liveStatsByReleaseKey[getReleaseKey(release)];

  if (!liveStats || !liveStats.ok) {
    return release.seeders ?? -1;
  }

  return liveStats.liveSeeders ?? 0;
}

function sortReleases(releases, liveStatsByReleaseKey) {
  return [...releases].sort((a, b) => {
    const episodeMatchDifference =
      (b.releaseMatchPriority ??
        getEpisodeTitleMatchPriority(b.episodeTitleMatch)) -
      (a.releaseMatchPriority ??
        getEpisodeTitleMatchPriority(a.episodeTitleMatch));

    if (episodeMatchDifference !== 0) {
      return episodeMatchDifference;
    }

    const liveSeederDifference =
      getLiveSeederSortValue(b, liveStatsByReleaseKey) -
      getLiveSeederSortValue(a, liveStatsByReleaseKey);

    if (liveSeederDifference !== 0) {
      return liveSeederDifference;
    }

    return (
      (b.torrent_downloaded_count ?? 0) -
      (a.torrent_downloaded_count ?? 0)
    );
  });
}

function ReleaseCard({
  episode,
  liveStats,
  onSelectRelease,
  release,
  selected,
  selectionMode,
}) {
  const reportedSeeders =
    Number(release.seeders) > 0 ? release.seeders : "Checking";
  const reportedLeechers = Number.isFinite(Number(release.leechers))
    ? release.leechers
    : "Checking";
  const seeders = liveStats
    ? liveStats.ok
      ? liveStats.liveSeeders
      : Number(release.seeders) > 0
        ? release.seeders
        : liveStats.retrying
          ? "Retrying"
          : "Not verified"
    : reportedSeeders;
  const leechers = liveStats
    ? liveStats.ok
      ? liveStats.liveLeechers
      : reportedLeechers
    : reportedLeechers;

  return (
    <button
      type="button"
      className={`release-card${release.isBatchRelease ? " batch-release-card" : ""}${selected ? " is-selected" : ""}`}
      onClick={() => onSelectRelease(release, episode)}
    >
      <span className="release-title-row">
        <strong>{release.title}</strong>
        <span className="release-badges">
          {release.isBatchRelease && <b className="batch-badge">Batch</b>}
          {release.fallbackMatch && (
            <b
              className="fallback-badge"
              title={`Verified by ${release.fallbackSource ?? "title fallback"}`}
            >
              Fallback match
            </b>
          )}
          {selectionMode && selected && <b className="selected-badge">Selected</b>}
          {release.quality && <b>{release.quality}</b>}
        </span>
      </span>

      <div className="release-stats">
        <span>
          <b>Size</b>
          {formatBytes(release.total_size)}
        </span>
        <span>
          <b>Date</b>
          {formatReleaseDate(release)}
        </span>
        <span>
          <b>Seeders</b>
          {seeders}
        </span>
        <span>
          <b>Leechers</b>
          {leechers}
        </span>
        <span>
          <b>Downloads</b>
          {release.torrent_downloaded_count ?? 0}
        </span>
      </div>
    </button>
  );
}

function EpisodeReleases({
  episode,
  anidbAnimeId,
  animeTitle,
  animeTitles = [],
  onChooseRelease,
  onSelectRelease,
  selectedReleaseKey,
  selectionMode = false,
}) {
  const [releases, setReleases] = useState([]);
  const [batchReleases, setBatchReleases] = useState([]);
  const [batchStatus, setBatchStatus] = useState("idle");
  const [batchError, setBatchError] = useState(null);
  const [liveStatsByReleaseKey, setLiveStatsByReleaseKey] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshGeneration, setRefreshGeneration] = useState(0);
  const completedRefreshGenerationRef = useRef(0);
  const completedLiveStatsRefreshGenerationRef = useRef(0);
  const selectedReleaseKeyRef = useRef(selectedReleaseKey);

  useEffect(() => {
    selectedReleaseKeyRef.current = selectedReleaseKey;
  }, [selectedReleaseKey]);

  useEffect(() => {
    const controller = new AbortController();
    const forceRefresh =
      refreshGeneration > completedRefreshGenerationRef.current;

    async function loadReleases() {
      try {
        setLoading(true);
        setError(null);
        setBatchError(null);
        setBatchReleases([]);
        setBatchStatus(forceRefresh ? "loading" : "idle");
        setLiveStatsByReleaseKey({});

        const results = await getEpisodeReleases({
          absoluteEpisodeNumber: episode.absoluteEpisodeNumber,
          animeTitles,
          anidbAnimeId,
          anidbEpisodeId: episode.anidbEid,
          episodeNumber: episode.episodeNumber ?? episode.episode,
          episodeTitles: [episode.title?.en, episode.nameTvdb].filter(Boolean),
          forceRefresh,
          quality: "all",
          seasonNumber: episode.seasonNumber,
          signal: controller.signal,
        });

        setReleases(results);

        if (
          selectionMode &&
          results.length > 0 &&
          !selectedReleaseKeyRef.current
        ) {
          onChooseRelease(results[0], episode);
        }

        if (forceRefresh || results.length === 0) {
          if (!anidbAnimeId) {
            setBatchStatus("loaded");
            return;
          }

          setBatchStatus("loading");

          try {
            const batches = await getBatchReleases({
              anidbAnimeId,
              animeTitle,
              forceRefresh,
              signal: controller.signal,
            });

            setBatchReleases(batches);
            setBatchStatus("loaded");
          } catch (batchRequestError) {
            if (batchRequestError.name !== "AbortError") {
              setBatchError(batchRequestError.message);
              setBatchStatus("error");
            }
          }
        }
      } catch (requestError) {
        if (requestError.name !== "AbortError") {
          setError(requestError.message);
        }
      } finally {
        if (!controller.signal.aborted) {
          completedRefreshGenerationRef.current = refreshGeneration;
          setLoading(false);
        }
      }
    }

    loadReleases();

    return () => {
      controller.abort();
    };
  }, [
    anidbAnimeId,
    animeTitle,
    animeTitles,
    episode,
    onChooseRelease,
    refreshGeneration,
    selectionMode,
  ]);

  useEffect(() => {
    let canceled = false;
    let retryTimer = null;
    const releasesToCheck = [...releases, ...batchReleases];
    const forceRefresh =
      refreshGeneration > completedLiveStatsRefreshGenerationRef.current;

    async function loadLiveStats(targetReleases = releasesToCheck, attempt = 0) {
      if (targetReleases.length === 0) {
        return;
      }

      if (!window.myAPI?.getReleaseLiveStats) {
        setLiveStatsByReleaseKey((currentStats) => {
          const nextStats = { ...currentStats };

          for (const release of targetReleases) {
            nextStats[getReleaseKey(release)] = {
              key: getReleaseKey(release),
              ok: false,
            };
          }

          return nextStats;
        });
        completedLiveStatsRefreshGenerationRef.current = refreshGeneration;
        return;
      }

      try {
        const results = await window.myAPI.getReleaseLiveStats(
          targetReleases,
          {
            forceRefresh: forceRefresh && attempt === 0,
          },
        );

        if (canceled) {
          return;
        }

        setLiveStatsByReleaseKey((currentStats) => {
          const nextStats = { ...currentStats };

          for (const result of results) {
            nextStats[result.key] = {
              ...result,
              retrying: !result.ok && attempt < 2,
            };
          }

          return nextStats;
        });

        if (attempt === 0) {
          completedLiveStatsRefreshGenerationRef.current = refreshGeneration;
        }

        const failedReleaseKeys = new Set(
          results.filter((result) => !result.ok).map((result) => result.key),
        );

        if (failedReleaseKeys.size > 0 && attempt < 2) {
          retryTimer = setTimeout(() => {
            loadLiveStats(
              targetReleases.filter((release) =>
                failedReleaseKeys.has(getReleaseKey(release)),
              ),
              attempt + 1,
            );
          }, 6000);
        }
      } catch (statsError) {
        if (!canceled) {
          console.error("Could not load live release stats:", statsError);
          setLiveStatsByReleaseKey((currentStats) => {
            const nextStats = { ...currentStats };

            for (const release of targetReleases) {
              nextStats[getReleaseKey(release)] = {
                key: getReleaseKey(release),
                ok: false,
                retrying: attempt < 2,
              };
            }

            return nextStats;
          });

          if (attempt < 2) {
            retryTimer = setTimeout(() => {
              loadLiveStats(targetReleases, attempt + 1);
            }, 6000);
          }
        }
      }
    }

    loadLiveStats();

    return () => {
      canceled = true;
      clearTimeout(retryTimer);
    };
  }, [batchReleases, refreshGeneration, releases]);

  function handleRefreshTorrents() {
    setRefreshGeneration((currentGeneration) => currentGeneration + 1);
  }

  async function handleLoadBatchReleases() {
    if (!anidbAnimeId) {
      setBatchStatus("loaded");
      return;
    }

    const controller = new AbortController();

    try {
      setBatchStatus("loading");
      setBatchError(null);
      const batches = await getBatchReleases({
        anidbAnimeId,
        animeTitle,
        signal: controller.signal,
      });

      setBatchReleases(batches);
      setBatchStatus("loaded");
    } catch (requestError) {
      if (requestError.name !== "AbortError") {
        setBatchError(requestError.message);
        setBatchStatus("error");
      }
    }
  }

  const refreshControl = (
    <div className="episode-release-actions">
      <button
        type="button"
        className="secondary-button"
        disabled={loading}
        onClick={handleRefreshTorrents}
      >
        {loading
          ? refreshGeneration > 0
            ? "Refreshing..."
            : "Loading..."
          : "Refresh torrents"}
      </button>
    </div>
  );

  if (loading) {
    return (
      <section className="episode-releases">
        {refreshControl}
        <div className="status-block compact-status">
          <span className="spinner" aria-hidden="true" />
          <p>
            {refreshGeneration > 0
              ? "Refreshing episode and batch torrents..."
              : batchStatus === "loading"
              ? "No single release found. Checking batch torrents..."
              : "Finding releases..."}
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="episode-releases">
        {refreshControl}
        <p>Could not load releases: {error}</p>
      </section>
    );
  }

  const sortedReleases = sortReleases(releases, liveStatsByReleaseKey);
  const sortedBatches = sortReleases(batchReleases, liveStatsByReleaseKey);
  const fallbackSource = sortedReleases.find(
    (release) => release.fallbackMatch,
  )?.fallbackSource;

  return (
    <section className="episode-releases">
      {refreshControl}
      {fallbackSource && (
        <p className="release-fallback-notice">
          Mapping lookup found no usable release. Showing exact title and
          episode matches from {fallbackSource}.
        </p>
      )}
      {sortedReleases.length > 0 && (
        <>
          <div className="release-heading">
            <h4>Available releases</h4>
            <span>Best series and episode match, then availability</span>
          </div>

          {sortedReleases.map((release) => (
            <ReleaseCard
              episode={episode}
              key={getReleaseKey(release)}
              liveStats={liveStatsByReleaseKey[getReleaseKey(release)]}
              onSelectRelease={selectionMode ? onChooseRelease : onSelectRelease}
              release={release}
              selected={selectedReleaseKey === getReleaseKey(release)}
              selectionMode={selectionMode}
            />
          ))}
        </>
      )}

      {batchStatus === "idle" && sortedReleases.length > 0 && (
        <button
          type="button"
          className="batch-discovery-button"
          onClick={handleLoadBatchReleases}
        >
          <strong>Check batch torrents</strong>
          <span>Useful when this episode is only available inside a season pack.</span>
        </button>
      )}

      {batchStatus === "loading" && (
        <div className="status-block compact-status batch-status">
          <span className="spinner" aria-hidden="true" />
          <p>Looking for season and series batches...</p>
        </div>
      )}

      {batchStatus === "loaded" && sortedBatches.length > 0 && (
        <div className="batch-release-section">
          <div className="release-heading">
            <h4>Batch torrents</h4>
            <span>Choose a torrent, then pick one video file</span>
          </div>

          {selectionMode ? (
            <p className="batch-empty-message">
              Batch files need individual file selection and cannot be added as
              a multi-episode download.
            </p>
          ) : (
            sortedBatches.map((release) => (
              <ReleaseCard
                episode={episode}
                key={getReleaseKey(release)}
                liveStats={liveStatsByReleaseKey[getReleaseKey(release)]}
                onSelectRelease={onSelectRelease}
                release={release}
                selected={false}
                selectionMode={false}
              />
            ))
          )}
        </div>
      )}

      {batchStatus === "loaded" && sortedBatches.length === 0 && (
        <p className="batch-empty-message">
          {sortedReleases.length > 0
            ? "No matching batch torrents were found."
            : "No single-episode or batch torrents were found."}
        </p>
      )}

      {batchStatus === "error" && (
        <p className="batch-empty-message">
          Could not check batch torrents: {batchError}
        </p>
      )}
    </section>
  );
}

export default EpisodeReleases;
