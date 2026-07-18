import { useEffect, useState } from "react";
import {
  getDailyAiringSchedule,
  getRecentlyAiredAnime,
  searchAnime,
} from "./anilist.js";
import AiringSchedule from "./AiringSchedule.jsx";
import AnimeCard from "./AnimeCard.jsx";
import AnimeDetails from "./AnimeDetails.jsx";
import TorrentDetails from "./TorrentDetails.jsx";
import WatchPage from "./WatchPage.jsx";

const ANIME_PER_PAGE = 12;

function App() {
  const [animeList, setAnimeList] = useState([]);
  const [animeError, setAnimeError] = useState(null);
  const [animeLoading, setAnimeLoading] = useState(true);
  const [pageInfo, setPageInfo] = useState({ hasNextPage: false });
  const [currentPage, setCurrentPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [activeSearch, setActiveSearch] = useState("");
  const [schedule, setSchedule] = useState([]);
  const [scheduleError, setScheduleError] = useState(null);
  const [scheduleLoading, setScheduleLoading] = useState(true);
  const [scheduleDate, setScheduleDate] = useState(() => new Date());
  const [selectedAnime, setSelectedAnime] = useState(null);
  const [selectedEpisode, setSelectedEpisode] = useState(null);
  const [selectedRelease, setSelectedRelease] = useState(null);
  const [selectedFileIndex, setSelectedFileIndex] = useState(null);
  const [watchPageVisible, setWatchPageVisible] = useState(false);

  useEffect(() => {
    let canceled = false;

    async function loadAnime() {
      try {
        setAnimeLoading(true);
        setAnimeError(null);
        setAnimeList([]);

        const result = activeSearch
          ? await searchAnime(activeSearch, currentPage, ANIME_PER_PAGE)
          : await getRecentlyAiredAnime(currentPage, ANIME_PER_PAGE);

        if (!canceled) {
          setAnimeList(result.anime);
          setPageInfo(result.pageInfo);
        }
      } catch (error) {
        if (!canceled) {
          setAnimeError(error.message || "Could not load anime.");
        }
      } finally {
        if (!canceled) {
          setAnimeLoading(false);
        }
      }
    }

    loadAnime();

    return () => {
      canceled = true;
    };
  }, [activeSearch, currentPage]);

  useEffect(() => {
    let canceled = false;
    const startOfDay = new Date(scheduleDate);
    const endOfDay = new Date(scheduleDate);

    startOfDay.setHours(0, 0, 0, 0);
    endOfDay.setHours(23, 59, 59, 999);

    async function loadSchedule() {
      try {
        setScheduleLoading(true);
        setScheduleError(null);
        const result = await getDailyAiringSchedule(startOfDay, endOfDay);

        if (!canceled) {
          setSchedule(result);
        }
      } catch (error) {
        if (!canceled) {
          setScheduleError(
            error.message || "Could not load the selected day's schedule.",
          );
        }
      } finally {
        if (!canceled) {
          setScheduleLoading(false);
        }
      }
    }

    loadSchedule();

    return () => {
      canceled = true;
    };
  }, [scheduleDate]);

  function handleSearch(event) {
    event.preventDefault();
    setCurrentPage(1);
    setActiveSearch(searchInput.trim());
  }

  function handleClearSearch() {
    setSearchInput("");
    setActiveSearch("");
    setCurrentPage(1);
  }

  function changeScheduleDay(dayOffset) {
    setScheduleDate((currentDate) => {
      const nextDate = new Date(currentDate);
      nextDate.setDate(nextDate.getDate() + dayOffset);
      return nextDate;
    });
  }

  function handleSelectRelease(release, episode) {
    setSelectedRelease(release);
    setSelectedEpisode(episode);
    setSelectedFileIndex(null);
    setWatchPageVisible(false);
  }

  function handleWatchMode(fileIndex) {
    setSelectedFileIndex(fileIndex ?? null);
    setWatchPageVisible(true);
  }

  function handleBackToAnimeList() {
    setSelectedAnime(null);
    setSelectedRelease(null);
    setSelectedEpisode(null);
    setSelectedFileIndex(null);
    setWatchPageVisible(false);
  }

  function handleBackToAnimeDetails() {
    setSelectedRelease(null);
    setSelectedEpisode(null);
    setSelectedFileIndex(null);
    setWatchPageVisible(false);
  }

  function handleBackToTorrentDetails() {
    setWatchPageVisible(false);
  }

  if (selectedAnime && selectedRelease && selectedEpisode && watchPageVisible) {
    return (
      <WatchPage
        anime={selectedAnime}
        episode={selectedEpisode}
        fileIndex={selectedFileIndex}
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
        selectedFileIndex={selectedFileIndex}
        onBack={handleBackToAnimeDetails}
        onFileSelectionChange={setSelectedFileIndex}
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
    <main className="home-page">
      <header className="app-header">
        <div className="app-brand">
          <span className="brand-mark">NYA</span>
          <h1>NyaAnime</h1>
        </div>

        <form className="anime-search" role="search" onSubmit={handleSearch}>
          <label className="sr-only" htmlFor="anime-search-input">
            Search anime
          </label>
          <input
            id="anime-search-input"
            type="search"
            placeholder="Search anime..."
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
          />
          <button type="submit">Search</button>
        </form>
      </header>

      <div className="home-layout">
        <section className="home-feed">
          <header className="home-feed-header">
            <div>
              <p className="eyebrow">
                {activeSearch ? "AniList search" : "Latest episodes"}
              </p>
              <h2>
                {activeSearch
                  ? `Results for "${activeSearch}"`
                  : "Recently updated"}
              </h2>
            </div>

            {activeSearch && (
              <button
                type="button"
                className="text-button"
                onClick={handleClearSearch}
              >
                Clear search
              </button>
            )}
          </header>

          {animeLoading ? (
            <div className="status-block">
              <span className="spinner" aria-hidden="true" />
              <p>{activeSearch ? "Searching AniList..." : "Loading updates..."}</p>
            </div>
          ) : animeError ? (
            <p className="error-message">{animeError}</p>
          ) : animeList.length === 0 ? (
            <p className="empty-message">No anime found.</p>
          ) : (
            <section className="anime-list">
              {animeList.map((anime) => (
                <AnimeCard
                  key={anime.id}
                  anime={anime}
                  onSelect={setSelectedAnime}
                />
              ))}
            </section>
          )}

          <nav className="pagination" aria-label="Anime pages">
            <button
              type="button"
              disabled={animeLoading || currentPage === 1}
              onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}
            >
              Previous
            </button>
            <span>Page {currentPage}</span>
            <button
              type="button"
              disabled={animeLoading || !pageInfo.hasNextPage}
              onClick={() => setCurrentPage((page) => page + 1)}
            >
              Next
            </button>
          </nav>
        </section>

        <AiringSchedule
          date={scheduleDate}
          error={scheduleError}
          loading={scheduleLoading}
          schedule={schedule}
          onNextDay={() => changeScheduleDay(1)}
          onPreviousDay={() => changeScheduleDay(-1)}
          onSelect={setSelectedAnime}
        />
      </div>
    </main>
  );
}

export default App;
