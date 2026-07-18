import { useState } from "react";
import EpisodeReleases from "./EpisodeReleases.jsx";

function EpisodeList({ episodes, anidbAnimeId, animeTitle, onSelectRelease }) {
  const [openEpisodeId, setOpenEpisodeId] = useState(null);

  return (
    <section className="episode-list">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Watch</p>
          <h2>Episodes and Extras</h2>
        </div>
        <span>{episodes.length} entries</span>
      </div>

      {episodes.length > 0 ? (
        episodes.map((episode) => {
          const title =
            episode.title?.en ||
            episode.nameTvdb ||
            "Untitled";
          const episodeNumber = String(episode.episode ?? "");
          const entryLabel = /^\d+$/.test(episodeNumber)
            ? `Episode ${episodeNumber}`
            : `${episode.type ?? "Entry"} ${episodeNumber}`;

          const episodeId =
            episode.anidbEid || `${episode.type}-${episode.episode}`;

          const isOpen = openEpisodeId === episodeId;

          return (
            <div className="episode-item" key={episodeId}>
              <button
                type="button"
                className={`episode-toggle${isOpen ? " is-open" : ""}`}
                aria-expanded={isOpen}
                onClick={() => {
                  setOpenEpisodeId((currentId) =>
                    currentId === episodeId ? null : episodeId,
                  );
                }}
              >
                {episode.image && (
                  <img src={episode.image} alt={title} />
                )}

                <div>
                  <h3>
                    {title} - {entryLabel}
                  </h3>
                  <p>
                    {episode.type}
                    {episode.runtime ? ` / ${episode.runtime} min` : ""}
                  </p>
                </div>
                <span className="episode-toggle-symbol" aria-hidden="true" />
              </button>

              {isOpen && (
                <EpisodeReleases
                  episode={episode}
                  anidbAnimeId={anidbAnimeId}
                  animeTitle={animeTitle}
                  onSelectRelease={onSelectRelease}
                />
              )}
            </div>
          );
        })
      ) : (
        <p>No episodes found.</p>
      )}
    </section>
  );
}

export default EpisodeList;
