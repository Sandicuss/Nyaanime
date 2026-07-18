import { useEffect, useState } from "react";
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
    return -1;
  }

  return liveStats.liveSeeders ?? 0;
}

function sortReleases(releases, liveStatsByReleaseKey) {
  return [...releases].sort((a, b) => {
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

function statsAreReady(releases, liveStatsByReleaseKey) {
  return releases.every((release) =>
    Object.prototype.hasOwnProperty.call(
      liveStatsByReleaseKey,
      getReleaseKey(release),
    ),
  );
}

function ReleaseCard({ episode, liveStats, onSelectRelease, release }) {
  const seeders = liveStats
    ? liveStats.ok
      ? liveStats.liveSeeders
      : "Unavailable"
    : "...";
  const leechers = liveStats
    ? liveStats.ok
      ? liveStats.liveLeechers
      : "Unavailable"
    : "...";

  return (
    <button
      type="button"
      className={`release-card${release.isBatchRelease ? " batch-release-card" : ""}`}
      onClick={() => onSelectRelease(release, episode)}
    >
      <span className="release-title-row">
        <strong>{release.title}</strong>
        <span className="release-badges">
          {release.isBatchRelease && <b className="batch-badge">Batch</b>}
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
  onSelectRelease,
}) {
  const [releases, setReleases] = useState([]);
  const [batchReleases, setBatchReleases] = useState([]);
  const [batchStatus, setBatchStatus] = useState("idle");
  const [batchError, setBatchError] = useState(null);
  const [liveStatsByReleaseKey, setLiveStatsByReleaseKey] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    const controller = new AbortController();

    async function loadReleases() {
      try {
        setLoading(true);
        setError(null);
        setBatchError(null);
        setBatchReleases([]);
        setBatchStatus("idle");
        setLiveStatsByReleaseKey({});

        const results = await getEpisodeReleases({
          anidbAnimeId,
          anidbEpisodeId: episode.anidbEid,
          quality: "all",
          signal: controller.signal,
        });

        setReleases(results);

        if (results.length === 0) {
          setBatchStatus("loading");

          try {
            const batches = await getBatchReleases({
              anidbAnimeId,
              animeTitle,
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
          setLoading(false);
        }
      }
    }

    loadReleases();

    return () => {
      controller.abort();
    };
  }, [anidbAnimeId, animeTitle, episode.anidbEid]);

  useEffect(() => {
    let canceled = false;
    const releasesToCheck = [...releases, ...batchReleases];

    async function loadLiveStats() {
      if (releasesToCheck.length === 0) {
        return;
      }

      if (!window.myAPI?.getReleaseLiveStats) {
        setLiveStatsByReleaseKey((currentStats) => {
          const nextStats = { ...currentStats };

          for (const release of releasesToCheck) {
            nextStats[getReleaseKey(release)] = {
              key: getReleaseKey(release),
              ok: false,
            };
          }

          return nextStats;
        });
        return;
      }

      try {
        const results = await window.myAPI.getReleaseLiveStats(releasesToCheck);

        if (canceled) {
          return;
        }

        setLiveStatsByReleaseKey((currentStats) => {
          const nextStats = { ...currentStats };

          for (const result of results) {
            nextStats[result.key] = result;
          }

          return nextStats;
        });
      } catch (statsError) {
        if (!canceled) {
          console.error("Could not load live release stats:", statsError);
          setLiveStatsByReleaseKey((currentStats) => {
            const nextStats = { ...currentStats };

            for (const release of releasesToCheck) {
              nextStats[getReleaseKey(release)] = {
                key: getReleaseKey(release),
                ok: false,
              };
            }

            return nextStats;
          });
        }
      }
    }

    loadLiveStats();

    return () => {
      canceled = true;
    };
  }, [batchReleases, releases]);

  async function handleLoadBatchReleases() {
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

  if (loading) {
    return (
      <section className="episode-releases">
        <div className="status-block compact-status">
          <span className="spinner" aria-hidden="true" />
          <p>
            {batchStatus === "loading"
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
        <p>Could not load releases: {error}</p>
      </section>
    );
  }

  const releaseStatsReady = statsAreReady(
    releases,
    liveStatsByReleaseKey,
  );
  const batchStatsReady = statsAreReady(
    batchReleases,
    liveStatsByReleaseKey,
  );

  if (releases.length > 0 && !releaseStatsReady) {
    return (
      <section className="episode-releases">
        <div className="status-block compact-status">
          <span className="spinner" aria-hidden="true" />
          <p>Checking availability and sorting releases...</p>
        </div>
      </section>
    );
  }

  const sortedReleases = sortReleases(releases, liveStatsByReleaseKey);
  const sortedBatches = sortReleases(batchReleases, liveStatsByReleaseKey);

  return (
    <section className="episode-releases">
      {sortedReleases.length > 0 && (
        <>
          <div className="release-heading">
            <h4>Available releases</h4>
            <span>Best availability first</span>
          </div>

          {sortedReleases.map((release) => (
            <ReleaseCard
              episode={episode}
              key={getReleaseKey(release)}
              liveStats={liveStatsByReleaseKey[getReleaseKey(release)]}
              onSelectRelease={onSelectRelease}
              release={release}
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

          {!batchStatsReady ? (
            <div className="status-block compact-status">
              <span className="spinner" aria-hidden="true" />
              <p>Checking batch availability...</p>
            </div>
          ) : (
            sortedBatches.map((release) => (
              <ReleaseCard
                episode={episode}
                key={getReleaseKey(release)}
                liveStats={liveStatsByReleaseKey[getReleaseKey(release)]}
                onSelectRelease={onSelectRelease}
                release={release}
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
