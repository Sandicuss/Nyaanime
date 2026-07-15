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

function EpisodeReleases({ episode, anidbAnimeId, onSelectRelease }) {
  const [releases, setReleases] = useState([]);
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

  return (
    <section className="episode-releases">
      <h4>Available releases</h4>

      {releases.length > 0 ? (
        releases.map((release) => (
          <button
            type="button"
            className="release-card"
            key={
              release.id ??
              release.tosho_id ??
              release.magnet_uri
            }
            onClick={() => {
              console.log("Selected release:", release);
              onSelectRelease(release, episode);
            }}
          >
            <div className="release-stats">
              <span>Seeders: {release.seeders ?? 0}</span>
              <span>Leechers: {release.leechers ?? 0}</span>

              <span>
                Downloads: {release.torrent_downloaded_count ?? 0}
              </span>

              <span>Files: {release.num_files ?? 0}</span>
              <span>{formatBytes(release.total_size)}</span>
            </div>

            <strong>{release.title}</strong>
          </button>
        ))
      ) : (
        <p>No releases found for this episode.</p>
      )}
    </section>
  );
}

export default EpisodeReleases;
