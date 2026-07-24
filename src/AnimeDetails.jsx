import { useEffect, useState } from "react";
import { getAnimeFallbackMetadata } from "./anilist.js";
import { createFallbackEpisodes } from "./episodeFallback.js";
import { getAnimeMapping } from "./mapping.js";
import { collectAnimeTitleAliases } from "./releaseMatching.js";
import EpisodeList from "./EpisodeList.jsx";

function AnimeDetails({ anime, onBack, onBulkDownload, onSelectRelease }) {
  const [episodes, setEpisodes] = useState([]);
  const [anidbAnimeId, setAnidbAnimeId] = useState(null);
  const [animeTitles, setAnimeTitles] = useState([]);
  const [mappingFallback, setMappingFallback] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const title = anime.title.english || anime.title.romaji;
  const description = (anime.description ?? "No synopsis available.")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "");

  useEffect(() => {
    async function loadEpisodes() {
      try {
        setLoading(true);
        setError(null);
        const mappingData = await getAnimeMapping(anime.id);
        setAnidbAnimeId(mappingData.mappings?.anidb_id ?? null);
        setMappingFallback(Boolean(mappingData.mappingFallback));
        let fallbackMetadata = null;

        if (mappingData.mappingFallback) {
          try {
            fallbackMetadata = await getAnimeFallbackMetadata(anime.id);
          } catch (fallbackError) {
            console.warn(
              "Could not load supplemental AniList episode metadata:",
              fallbackError,
            );
          }
        }

        const animeWithFallbackMetadata = fallbackMetadata
          ? {
              ...anime,
              ...fallbackMetadata,
              title: {
                ...anime.title,
                ...fallbackMetadata.title,
              },
            }
          : anime;
        setAnimeTitles(
          collectAnimeTitleAliases(animeWithFallbackMetadata, mappingData),
        );
        const episodeList = mappingData.mappingFallback
          ? createFallbackEpisodes(anime, fallbackMetadata)
          : Object.values(mappingData.episodes || {});

        episodeList.sort((a, b) =>
          String(a.episode).localeCompare(String(b.episode), undefined, {
            numeric: true,
          }),
        );

        setEpisodes(episodeList);
      } catch (error) {
        setError(error.message || "Could not load episodes.");
      } finally {
        setLoading(false);
      }
    }

    loadEpisodes();
  }, [anime]);

  return (
    <main className="anime-details">
      <button type="button" className="back-button" onClick={onBack}>
        Back
      </button>

      <section className="details-header">
        <img
          className="details-cover"
          src={anime.coverImage.large}
          alt={`${title} cover`}
        />

        <div className="details-copy">
          <p className="eyebrow">
            {anime.seasonYear ?? "Year unknown"} / {anime.format ?? "Anime"}
          </p>
          <h1>{title}</h1>
          <p className="anime-description">{description}</p>

          <div className="anime-facts">
            <span>{anime.episodes ?? "?"} episodes</span>
            <span>{anime.duration ?? "?"} min</span>
            <span>{anime.status?.replaceAll("_", " ") ?? "Status unknown"}</span>
          </div>

          <div className="genre-list">
            {anime.genres.map((genre) => (
              <span key={genre}>{genre}</span>
            ))}
          </div>
        </div>
      </section>

      {loading ? (
        <div className="status-block section-status">
          <span className="spinner" aria-hidden="true" />
          <p>Loading episodes...</p>
        </div>
      ) : error ? (
        <p className="error-message">{error}</p>
      ) : (
        <>
          {mappingFallback && (
            <p className="mapping-fallback-notice" role="status">
              Episode mapping is not available yet. Using strict title-based
              release matching.
            </p>
          )}
          <EpisodeList
            episodes={episodes}
            anidbAnimeId={anidbAnimeId}
            animeTitle={title}
            animeTitles={animeTitles}
            onBulkDownload={onBulkDownload}
            onSelectRelease={onSelectRelease}
          />
        </>
      )}
    </main>
  );
}

export default AnimeDetails;
