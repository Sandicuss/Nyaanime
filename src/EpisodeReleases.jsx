import { useEffect, useState } from "react";
import { getEpisodeReleases } from "./releases.js";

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

  if (!liveStats || !liveStats.ok || liveStats.workingTrackers === 0) {
    return -1;
  }

  return liveStats.liveSeeders ?? 0;
}

function EpisodeReleases({ episode, anidbAnimeId, onSelectRelease }) {
  const [releases, setReleases] = useState([]);
  const [liveStatsByReleaseKey, setLiveStatsByReleaseKey] = useState({});
  const [liveStatsLoading, setLiveStatsLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    const controller = new AbortController();

    async function loadReleases() {
      try {
        setLoading(true);
        setError(null);

        const results = await getEpisodeReleases({
          anidbAnimeId,
          anidbEpisodeId: episode.anidbEid,
          quality: "all",
          signal: controller.signal,
        });

        setReleases(results);
        setLiveStatsByReleaseKey({});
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
  }, [anidbAnimeId, episode.anidbEid]);

  useEffect(() => {
    let canceled = false;

    async function loadLiveStats() {
      if (releases.length === 0 || !window.myAPI?.getReleaseLiveStats) {
        return;
      }

      setLiveStatsLoading(true);

      try {
        const results = await window.myAPI.getReleaseLiveStats(releases);

        if (canceled) {
          return;
        }

        const nextLiveStatsByReleaseKey = {};

        for (const result of results) {
          nextLiveStatsByReleaseKey[result.key] = result;
        }

        setLiveStatsByReleaseKey(nextLiveStatsByReleaseKey);
      } catch (statsError) {
        console.error("Could not load live release stats:", statsError);
      } finally {
        if (!canceled) {
          setLiveStatsLoading(false);
        }
      }
    }

    loadLiveStats();

    return () => {
      canceled = true;
    };
  }, [releases]);

  if (loading) {
    return (
      <section className="episode-releases">
        <p>Loading releases...</p>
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

  const sortedReleases = [...releases].sort((a, b) => {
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

  return (
    <section className="episode-releases">
      <h4>Available releases</h4>
      {liveStatsLoading && <p>Checking live tracker seeders...</p>}

      {sortedReleases.length > 0 ? (
        sortedReleases.map((release) => {
          const releaseKey = getReleaseKey(release);
          const liveStats = liveStatsByReleaseKey[releaseKey];
          const hasLiveStats =
            liveStats?.ok && liveStats.workingTrackers > 0;

          return (
            <button
              type="button"
              className="release-card"
              key={releaseKey}
              onClick={() => {
                console.log("Selected release:", release);
                onSelectRelease(release, episode);
              }}
            >
              <strong>{release.title}</strong>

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
                  {hasLiveStats ? liveStats.liveSeeders : "..."}
                </span>
                <span>
                  <b>Leechers</b>
                  {hasLiveStats ? liveStats.liveLeechers : "..."}
                </span>
                <span>
                  <b>Downloads</b>
                  {release.torrent_downloaded_count ?? 0}
                </span>
              </div>
            </button>
          );
        })
      ) : (
        <p>No releases found for this episode.</p>
      )}
    </section>
  );
}

export default EpisodeReleases;
