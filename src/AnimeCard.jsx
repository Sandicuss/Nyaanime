function AnimeCard({ anime, onSelect }) {
    const title = anime.title.english || anime.title.romaji;

    return (
        <article className="anime-card" onClick={() => onSelect(anime)}>
            <img src={anime.coverImage.large} alt={title} />
            <h2>{title}</h2>
            </article>
    )
}
export default AnimeCard;