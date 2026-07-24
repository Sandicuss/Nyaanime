import { useCallback, useMemo, useState } from "react";
import { formatBytes } from "./downloads.js";
import EpisodeReleases from "./EpisodeReleases.jsx";
import { getBatchReleases } from "./releases.js";

function getEpisodeId(episode) {
  return String(episode.anidbEid || `${episode.type}-${episode.episode}`);
}

function getReleaseKey(release) {
  return release?.id ?? release?.tosho_id ?? release?.magnet_uri ?? "";
}

function EpisodeList({
  episodes,
  anidbAnimeId,
  animeTitle,
  animeTitles,
  onBulkDownload,
  onSelectRelease,
}) {
  const [openEpisodeIds, setOpenEpisodeIds] = useState(() => new Set());
  const [bulkMode, setBulkMode] = useState(false);
  const [selectedEpisodeIds, setSelectedEpisodeIds] = useState(
    () => new Set(),
  );
  const [selectedReleasesByEpisodeId, setSelectedReleasesByEpisodeId] =
    useState({});
  const [bulkDownloadLoading, setBulkDownloadLoading] = useState(false);
  const [bulkMessage, setBulkMessage] = useState("");
  const [batchReleases, setBatchReleases] = useState([]);
  const [batchStatus, setBatchStatus] = useState("idle");
  const [batchError, setBatchError] = useState("");

  const selectedEpisodes = useMemo(
    () =>
      episodes.filter((episode) =>
        selectedEpisodeIds.has(getEpisodeId(episode)),
      ),
    [episodes, selectedEpisodeIds],
  );
  const readySelections = selectedEpisodes
    .map((episode) => ({
      episode,
      release: selectedReleasesByEpisodeId[getEpisodeId(episode)],
    }))
    .filter((selection) => selection.release);
  const unresolvedSelectionCount =
    selectedEpisodes.length - readySelections.length;
  const canFindBatch = Boolean(anidbAnimeId);

  const handleChooseRelease = useCallback((release, episode) => {
    const episodeId = getEpisodeId(episode);

    setSelectedReleasesByEpisodeId((currentSelections) => ({
      ...currentSelections,
      [episodeId]: release,
    }));
  }, []);

  function toggleEpisodeOpen(episodeId) {
    setOpenEpisodeIds((currentIds) => {
      const nextIds = new Set(currentIds);

      if (nextIds.has(episodeId)) {
        nextIds.delete(episodeId);
      } else {
        nextIds.add(episodeId);
      }

      return nextIds;
    });
  }

  function toggleEpisodeSelection(episodeId) {
    setBulkMessage("");
    setSelectedEpisodeIds((currentIds) => {
      const nextIds = new Set(currentIds);

      if (nextIds.has(episodeId)) {
        nextIds.delete(episodeId);
        setSelectedReleasesByEpisodeId((currentSelections) => {
          const nextSelections = { ...currentSelections };
          delete nextSelections[episodeId];
          return nextSelections;
        });
      } else {
        nextIds.add(episodeId);
        setOpenEpisodeIds((currentOpenIds) =>
          new Set([...currentOpenIds, episodeId]),
        );
      }

      return nextIds;
    });
  }

  function toggleBulkMode() {
    setBulkMode((currentMode) => !currentMode);
    setBulkMessage("");
  }

  async function handleFindBatch() {
    if (batchStatus === "loaded") {
      setBatchStatus("idle");
      return;
    }

    try {
      setBatchStatus("loading");
      setBatchError("");
      const releases = await getBatchReleases({ anidbAnimeId, animeTitle });
      setBatchReleases(releases);
      setBatchStatus("loaded");
    } catch (error) {
      setBatchError(error.message || "Could not find batch torrents.");
      setBatchStatus("error");
    }
  }

  async function handleBulkDownload() {
    try {
      setBulkDownloadLoading(true);
      setBulkMessage("Choose one folder for the selected episodes.");
      const response = await onBulkDownload(readySelections);

      if (response?.canceled) {
        setBulkMessage("");
        return;
      }

      if (response?.error) {
        setBulkMessage(response.error);
        return;
      }

      setBulkMessage(
        `${readySelections.length} ${readySelections.length === 1 ? "episode" : "episodes"} added to the download queue.`,
      );
      setSelectedEpisodeIds(new Set());
      setSelectedReleasesByEpisodeId({});
    } catch (error) {
      setBulkMessage(error.message || "Could not queue the selected episodes.");
    } finally {
      setBulkDownloadLoading(false);
    }
  }

  const batchEpisode =
    episodes.find((episode) => /^\d+$/.test(String(episode.episode))) ??
    episodes[0];

  return (
    <section className={`episode-list${bulkMode ? " is-bulk-mode" : ""}`}>
      <div className="section-heading episode-list-heading">
        <div>
          <p className="eyebrow">Watch</p>
          <h2>Episodes and Extras</h2>
        </div>

        <div className="episode-list-tools">
          <button
            type="button"
            className="secondary-button"
            disabled={!canFindBatch || batchStatus === "loading"}
            title={
              canFindBatch
                ? undefined
                : "Batch lookup needs a verified anime mapping"
            }
            onClick={handleFindBatch}
          >
            {batchStatus === "loading"
              ? "Finding batch..."
              : batchStatus === "loaded"
                ? "Hide batches"
                : "Find batch"}
          </button>
          <button
            type="button"
            className={bulkMode ? "primary-button" : "secondary-button"}
            aria-pressed={bulkMode}
            onClick={toggleBulkMode}
          >
            {bulkMode ? "Exit selection" : "Select episodes"}
          </button>
          <span>{episodes.length} entries</span>
        </div>
      </div>

      {batchStatus === "loaded" && (
        <section className="batch-finder-results">
          <div className="release-heading">
            <h4>Season and series batches</h4>
            <span>{batchReleases.length} found</span>
          </div>
          {batchReleases.length === 0 ? (
            <p className="batch-empty-message">No matching batch was found.</p>
          ) : (
            batchReleases.map((release) => (
              <button
                type="button"
                className="batch-finder-release"
                key={getReleaseKey(release)}
                onClick={() => onSelectRelease(release, batchEpisode)}
              >
                <strong>{release.title}</strong>
                <span>
                  {release.quality ?? "Unknown quality"} /{" "}
                  {formatBytes(release.total_size)} / {release.seeders ?? 0}{" "}
                  reported seeders
                </span>
              </button>
            ))
          )}
        </section>
      )}

      {batchStatus === "error" && (
        <p className="error-message">{batchError}</p>
      )}

      {bulkMode && (
        <div className="bulk-selection-summary" aria-live="polite">
          <span>
            Select episodes, then choose or keep the automatically selected
            release in each open row.
          </span>
          <strong>{selectedEpisodes.length} selected</strong>
        </div>
      )}

      {bulkMessage && <p className="status-message">{bulkMessage}</p>}

      {episodes.length > 0 ? (
        episodes.map((episode) => {
          const title = episode.title?.en || episode.nameTvdb || "Untitled";
          const episodeNumber = String(episode.episode ?? "");
          const entryLabel = /^\d+$/.test(episodeNumber)
            ? `Episode ${episodeNumber}`
            : `${episode.type ?? "Entry"} ${episodeNumber}`;
          const episodeId = getEpisodeId(episode);
          const isOpen = openEpisodeIds.has(episodeId);
          const isSelected = selectedEpisodeIds.has(episodeId);
          const selectedRelease =
            selectedReleasesByEpisodeId[episodeId] ?? null;

          return (
            <div
              className={`episode-item${isSelected ? " is-selected" : ""}`}
              key={episodeId}
            >
              <div className="episode-item-row">
                {bulkMode && (
                  <label className="episode-select-control">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleEpisodeSelection(episodeId)}
                    />
                    <span className="sr-only">Select {entryLabel}</span>
                  </label>
                )}

                <button
                  type="button"
                  className={`episode-toggle${isOpen ? " is-open" : ""}`}
                  aria-expanded={isOpen}
                  onClick={() => toggleEpisodeOpen(episodeId)}
                >
                  {episode.image && <img src={episode.image} alt={title} />}

                  <div>
                    <h3>
                      {episode.isFallbackEpisode
                        ? entryLabel
                        : `${title} - ${entryLabel}`}
                    </h3>
                    <p>
                      {episode.type}
                      {episode.runtime ? ` / ${episode.runtime} min` : ""}
                    </p>
                  </div>
                  <span className="episode-toggle-symbol" aria-hidden="true" />
                </button>
              </div>

              {isOpen && (
                <EpisodeReleases
                  episode={episode}
                  anidbAnimeId={anidbAnimeId}
                  animeTitle={animeTitle}
                  animeTitles={animeTitles}
                  onChooseRelease={handleChooseRelease}
                  onSelectRelease={onSelectRelease}
                  selectedReleaseKey={getReleaseKey(selectedRelease)}
                  selectionMode={bulkMode && isSelected}
                />
              )}
            </div>
          );
        })
      ) : (
        <p>No episodes found.</p>
      )}

      {bulkMode && selectedEpisodes.length > 0 && (
        <aside className="bulk-download-bar">
          <div>
            <strong>{selectedEpisodes.length} episodes selected</strong>
            <span>
              {unresolvedSelectionCount > 0
                ? `${unresolvedSelectionCount} still finding a release`
                : "Ready to add in episode order"}
            </span>
          </div>
          <button
            type="button"
            className="primary-button"
            disabled={
              bulkDownloadLoading ||
              readySelections.length === 0 ||
              unresolvedSelectionCount > 0
            }
            onClick={handleBulkDownload}
          >
            {bulkDownloadLoading
              ? "Adding to queue..."
              : `Download ${readySelections.length}`}
          </button>
        </aside>
      )}
    </section>
  );
}

export default EpisodeList;
