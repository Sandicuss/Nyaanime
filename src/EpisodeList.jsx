import { useState } from "react";
import EpisodeReleases from "./EpisodeReleases.jsx";

function EpisodeList({ episodes, anidbAnimeId, onSelectRelease }) {
  const [openEpisodeId, setOpenEpisodeId] = useState(null);

  return (
    <section className="episode-list">
      <h2>Episodes and Extras</h2>

      {episodes.length > 0 ? (
        episodes.map((episode) => {
          const title =
            episode.title?.en ||
            episode.nameTvdb ||
            `${episode.type} ${episode.episode}`;

          const episodeId =
            episode.anidbEid || `${episode.type}-${episode.episode}`;

          const isOpen = openEpisodeId === episodeId;

          return (
            <div className="episode-item" key={episodeId}>
              <article
                className="episode-card"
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
                  <h3>{title}</h3>

                  <p>Number: {episode.episode}</p>
                  <p>Type: {episode.type}</p>

                  {episode.runtime && (
                    <p>Runtime: {episode.runtime} minutes</p>
                  )}
                </div>
              </article>

              {isOpen && (
                <EpisodeReleases
                  episode={episode}
                  anidbAnimeId={anidbAnimeId}
                  onSelectRelease={onSelectRelease}
                />
              )}
            </div>
          );
        })
      ) : (
        <p>Loading episodes...</p>
      )}
    </section>
  );
}

export default EpisodeList;
