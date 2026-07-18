import { useEffect, useState } from "react";
import { getJujutsuKaisen, getSwordArtOnline } from "./anilist.js";
import AnimeCard from "./AnimeCard.jsx";
import AnimeDetails from "./AnimeDetails.jsx";
import TorrentDetails from "./TorrentDetails.jsx";
import WatchPage from "./WatchPage.jsx";

function App() {
  const [animeList, setAnimeList] = useState([]);
  const [selectedAnime, setSelectedAnime] = useState(null);
  const [selectedEpisode, setSelectedEpisode] = useState(null);
  const [selectedRelease, setSelectedRelease] = useState(null);
  const [watchPageVisible, setWatchPageVisible] = useState(false);

  useEffect(() => {
    async function loadAnime() {
      try {
        const swordArtOnlineResults = await getSwordArtOnline();
        const jujutsuKaisenResults = await getJujutsuKaisen();

        console.log(swordArtOnlineResults);
        console.log(jujutsuKaisenResults);

        setAnimeList([
          swordArtOnlineResults[0],
          jujutsuKaisenResults[0],
        ]);
      } catch (error) {
        console.error(error);
      }
    }

    loadAnime();
  }, []);

  function handleSelectRelease(release, episode) {
    setSelectedRelease(release);
    setSelectedEpisode(episode);
  }
  function handleWatchMode(){
    setWatchPageVisible(true);
  }

  function handleBackToAnimeList() {
    setSelectedAnime(null);
    setSelectedRelease(null);
    setSelectedEpisode(null);
  }

  function handleBackToAnimeDetails() {
    setSelectedRelease(null);
    setSelectedEpisode(null);
  }
  function handleBackToTorrentDetails() {
  setWatchPageVisible(false);
}
if (selectedAnime && selectedRelease && selectedEpisode && watchPageVisible) {
  return (
    <WatchPage
      anime={selectedAnime}
      episode={selectedEpisode}
      release={selectedRelease}
      onBack={handleBackToTorrentDetails}
    />
  );
}

  if (selectedAnime && selectedRelease && selectedEpisode) {
    return (
      <TorrentDetails
        anime={selectedAnime}
        episode={selectedEpisode}
        release={selectedRelease}
        onBack={handleBackToAnimeDetails}
        onWatch={handleWatchMode}
      />
    );
  }

  if (selectedAnime) {
    return (
      <AnimeDetails
        anime={selectedAnime}
        onBack={handleBackToAnimeList}
        onSelectRelease={handleSelectRelease}
      />
    );
  }

  return (
    <main>
      <h1>NyaAnime</h1>
      {animeList.length > 0 ? (
        <section className="anime-list">
          {animeList.map((anime) => (
            <AnimeCard
              key={anime.id}
              anime={anime}
              onSelect={setSelectedAnime}
            />
          ))}
        </section>
      ) : (
        <p>Loading anime...</p>
      )}
    </main>
  );
}

export default App;
