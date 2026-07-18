import { useEffect, useState } from "react";

function isVideoFile(fileName) {
  const lowerName = fileName.toLowerCase();

  return (
    lowerName.endsWith(".mp4") ||
    lowerName.endsWith(".mkv") ||
    lowerName.endsWith(".webm")
  );
}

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

function WatchPage({ anime, episode, release, onBack }) {
  const animeTitle = anime.title.english || anime.title.romaji;
  const episodeTitle =
    episode?.title?.en ||
    episode?.nameTvdb ||
    `${episode?.type ?? "Episode"} ${episode?.episode ?? ""}`;

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [torrentInfo, setTorrentInfo] = useState(null);

  const [watchLoading, setWatchLoading] = useState(false);
  const [watchError, setWatchError] = useState(null);
  const [watchSession, setWatchSession] = useState(null);

  useEffect(() => {
    async function fetchTorrentInfo() {
      setLoading(true);
      setError(null);
      if (!release?.magnet_uri) {
        setError("This release does not have a magnet link.");
        setLoading(false);
        return;
      }

      try {
        setTorrentInfo(null);
        const data = await window.myAPI.inspectWatchTorrent(release.magnet_uri);

        if (data.error) {
          setError(data.error);
          return;
        }

        setTorrentInfo(data);
      } catch (err) {
        setError(err.message || "Failed to fetch torrent info");
      } finally {
        setLoading(false);
      }
    }

    fetchTorrentInfo();
  }, [release.magnet_uri]);

  const files = torrentInfo?.files ?? [];
  const selectedVideoFileIndex = files.findIndex((file) =>
    isVideoFile(file.name),
  );
  const selectedVideoFile =
    selectedVideoFileIndex >= 0 ? files[selectedVideoFileIndex] : null;

  async function handleStartWatch() {
    setWatchLoading(true);
    setWatchError(null);
    setWatchSession(null);

    try {
      const session = await window.myAPI.startWatchSession(
        release.magnet_uri,
        selectedVideoFileIndex,
      );

      if (session.error) {
        setWatchError(session.error);
        return;
      }

      setWatchSession(session);
    } catch (err) {
      setWatchError(err.message || "Failed to start watch session");
    } finally {
      setWatchLoading(false);
    }
  }

  return (
    <main>
      <button type="button" onClick={onBack}>
        Back
      </button>

      <h1>Watch</h1>

      <p>Anime: {animeTitle}</p>

      <p>Episode: {episodeTitle}</p>
      <p>Release: {release.title}</p>

      {loading && <p>Preparing torrent...</p>}

      {error && <p>{error}</p>}

      {torrentInfo && (
        <section>
          <h2>{torrentInfo.name}</h2>
          <p>Info hash: {torrentInfo.infoHash}</p>
          <p>Total size: {formatBytes(torrentInfo.totalSize)}</p>

          {selectedVideoFile ? (
            <p>
              Selected video file: {selectedVideoFile.name} -{" "}
              {formatBytes(selectedVideoFile.length)}
            </p>
          ) : (
            <p>No likely video file found.</p>
          )}

          <h3>Files</h3>
          {files.map((file, index) => (
            <p key={`${file.name}-${index}`}>
              {isVideoFile(file.name) ? "[Video]" : "[Other]"} {file.name} -{" "}
              {formatBytes(file.length)}
            </p>
          ))}
          {watchLoading && <p>Starting watch session...</p>}
          {watchError && <p>{watchError}</p>}
          {watchSession && (
            <section>
              <h3>Watch session ready</h3>
              <p>Session ID: {watchSession.sessionId}</p>
              <p>
                File: {watchSession.fileName} -{" "}
                {formatBytes(watchSession.fileSize)}
              </p>
              <p>
                Temp Folder:{" "}
                {watchSession.tempFolderPath || "No temp folder returned"}
              </p>
              <p>
                Stream URL:{" "}
                {watchSession.streamUrl || "No stream URL returned"}
              </p>
            </section>
          )}
          <button
            type="button"
            disabled={!selectedVideoFile || watchLoading}
            onClick={handleStartWatch}
          >
            Start Watch
          </button>
        </section>
      )}
    </main>
  );
}
export default WatchPage;
