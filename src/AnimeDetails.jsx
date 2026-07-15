import { useEffect, useState } from "react";
import { getAnimeMapping } from "./mapping.js";
import EpisodeList from "./EpisodeList.jsx";

function AnimeDetails({ anime, onBack, onSelectRelease }) {
  const [episodes, setEpisodes] = useState([]);
  const [anidbAnimeId, setAnidbAnimeId] = useState(null);
  const title = anime.title.english || anime.title.romaji;

  useEffect(() => {
    async function loadEpisodes() {
      try {
        const mappingData = await getAnimeMapping(anime.id);
        setAnidbAnimeId(mappingData.mappings?.anidb_id ?? null);
        const episodeList = Object.values(mappingData.episodes || {});

        episodeList.sort((a, b) =>
          String(a.episode).localeCompare(String(b.episode), undefined, {
            numeric: true,
          }),
        );

        setEpisodes(episodeList);

        console.log("Full mapping:", mappingData);
        console.log("Episodes:", mappingData.episodes);
      } catch (error) {
        console.error(error);
      }
    }

    loadEpisodes();
  }, [anime.id]);
  return (
    <main className="anime-details">
      <button onClick={onBack}>Back</button>

      <img src={anime.coverImage.large} alt={`${title} cover`} />

      <h1>{title}</h1>

      <p>{anime.description}</p>

      <p>Episodes: {anime.episodes}</p>
      <p>Year: {anime.seasonYear}</p>
      <p>Format: {anime.format}</p>
      <p>Episode duration: {anime.duration} minutes</p>
      <p>Genres: {anime.genres.join(", ")}</p>
      <p>AniList ID: {anime.id}</p>
      <EpisodeList
        episodes={episodes}
        anidbAnimeId={anidbAnimeId}
        onSelectRelease={onSelectRelease}
      />
    </main>
  );
}

export default AnimeDetails;
