function AnimeCard({ anime, onSelect }) {
  const title = anime.title.english || anime.title.romaji;
  const episodeLabel = anime.latestEpisode
    ? `Ep ${anime.latestEpisode}${anime.episodes ? `/${anime.episodes}` : ""}`
    : null;

  return (
    <button
      type="button"
      className="anime-card"
      onClick={() => onSelect(anime)}
    >
      <span className="anime-card-image">
        <img src={anime.coverImage.large} alt={title} />
        {episodeLabel && <span className="episode-badge">{episodeLabel}</span>}
      </span>
      <span className="anime-card-copy">
        <strong>{title}</strong>
        <span>
          {anime.seasonYear ?? "Year unknown"} / {anime.format ?? "Anime"}
        </span>
      </span>
    </button>
  );
}

export default AnimeCard;
