import { useState } from "react";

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

function getEpisodeTitle(episode) {
  return (
    episode?.title?.en ||
    episode?.nameTvdb ||
    `${episode?.type ?? "Episode"} ${episode?.episode ?? ""}`
  );
}

function TorrentDetails({ anime, episode, release, onBack }) {
  const [statusMessage, setStatusMessage] = useState("");
  const animeTitle = anime.title.english || anime.title.romaji;
  const episodeTitle = getEpisodeTitle(episode);

  function handleWatch() {
    console.log("Watch requested:", { anime, episode, release });
    setStatusMessage("Watch is not connected yet.");
  }

  async function handleDownload() {
    console.log("Download requested:", { anime, episode, release });
    setStatusMessage("Choose a download folder.");
    const downloadFolder = await window.myAPI.chooseDownloadFolder();
    if (!downloadFolder.canceled) {
      console.log("Selected download folder:", downloadFolder.filePaths[0]);
    } else {
      console.log("Download folder selection was canceled.");
      return;
    }
    // const response = await window.myAPI.fetchData(release.magnet_uri);
    const response = await window.myAPI.startDownload(release.magnet_uri, downloadFolder.filePaths[0]);
    console.log("Response from backend:", response);
    setStatusMessage(response);
  }

  return (
    <main className="torrent-details">
      <button type="button" onClick={onBack}>
        Back
      </button>

      <h1>Torrent Details</h1>

      <dl className="torrent-summary">
        <div>
          <dt>Anime</dt>
          <dd>{animeTitle}</dd>
        </div>

        <div>
          <dt>Episode</dt>
          <dd>{episodeTitle}</dd>
        </div>

        <div>
          <dt>Release</dt>
          <dd>{release.title}</dd>
        </div>

        <div>
          <dt>Quality</dt>
          <dd>{release.quality ?? "Unknown quality"}</dd>
        </div>

        <div>
          <dt>Group</dt>
          <dd>{release.group ?? "Unknown group"}</dd>
        </div>

        <div>
          <dt>Size</dt>
          <dd>{formatBytes(release.total_size)}</dd>
        </div>

        <div>
          <dt>Reported seeders</dt>
          <dd>{release.seeders ?? 0}</dd>
        </div>

        <div>
          <dt>Reported leechers</dt>
          <dd>{release.leechers ?? 0}</dd>
        </div>
      </dl>

      <div className="torrent-actions">
        <button type="button" onClick={handleWatch}>
          Watch
        </button>

        <button type="button" onClick={handleDownload}>
          Download
        </button>
      </div>

      {statusMessage && <p>{statusMessage}</p>}
    </main>
  );
}

export default TorrentDetails;
