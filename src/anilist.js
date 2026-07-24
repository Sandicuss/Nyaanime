const ANILIST_URL = "https://graphql.anilist.co";

const MEDIA_FIELDS = `
  id
  title {
    english
    romaji
    native
  }
  synonyms
  coverImage {
    large
  }
  episodes
  genres
  description
  duration
  status
  seasonYear
  format
  isAdult
  nextAiringEpisode {
    episode
    airingAt
  }
`;

const RECENT_AIRINGS_QUERY = `
  query ($page: Int!, $perPage: Int!, $before: Int!) {
    Page(page: $page, perPage: $perPage) {
      pageInfo {
        currentPage
        hasNextPage
      }
      airingSchedules(airingAt_lesser: $before, sort: TIME_DESC) {
        episode
        airingAt
        media {
          ${MEDIA_FIELDS}
        }
      }
    }
  }
`;

const SEARCH_QUERY = `
  query ($search: String!, $page: Int!, $perPage: Int!) {
    Page(page: $page, perPage: $perPage) {
      pageInfo {
        currentPage
        hasNextPage
      }
      media(
        search: $search
        type: ANIME
        isAdult: false
        sort: [POPULARITY_DESC, SCORE_DESC]
      ) {
        ${MEDIA_FIELDS}
      }
    }
  }
`;

const DAILY_SCHEDULE_QUERY = `
  query ($start: Int!, $end: Int!) {
    Page(page: 1, perPage: 50) {
      airingSchedules(
        airingAt_greater: $start
        airingAt_lesser: $end
        sort: TIME
      ) {
        episode
        airingAt
        media {
          ${MEDIA_FIELDS}
        }
      }
    }
  }
`;

const ANIME_FALLBACK_QUERY = `
  query ($id: Int!) {
    Media(id: $id, type: ANIME) {
      id
      title {
        english
        romaji
        native
      }
      synonyms
      episodes
      duration
      status
      nextAiringEpisode {
        episode
        airingAt
      }
      airingSchedule(page: 1, perPage: 50, sort: EPISODE) {
        nodes {
          episode
          airingAt
        }
      }
    }
  }
`;

async function requestAniList(query, variables) {
  const response = await fetch(ANILIST_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(`AniList request failed with status ${response.status}`);
  }

  const result = await response.json();

  if (result.errors?.length) {
    throw new Error(result.errors[0].message || "AniList returned an error");
  }

  return result.data;
}

function getLatestKnownEpisode(media) {
  if (media.nextAiringEpisode?.episode) {
    return Math.max(0, media.nextAiringEpisode.episode - 1);
  }

  if (media.status === "FINISHED" && media.episodes) {
    return media.episodes;
  }

  return null;
}

function addEpisodeContext(media, episode, airedAt = null) {
  return {
    ...media,
    latestEpisode: episode ?? getLatestKnownEpisode(media),
    latestAiredAt: airedAt,
  };
}

async function getRecentlyAiredAnime(page = 1, perPage = 12) {
  const data = await requestAniList(RECENT_AIRINGS_QUERY, {
    before: Math.floor(Date.now() / 1000),
    page,
    perPage,
  });
  const seenAnime = new Set();
  const anime = [];

  for (const schedule of data.Page.airingSchedules ?? []) {
    const media = schedule.media;

    if (!media || media.isAdult || seenAnime.has(media.id)) {
      continue;
    }

    seenAnime.add(media.id);
    anime.push(addEpisodeContext(media, schedule.episode, schedule.airingAt));
  }

  return {
    anime,
    pageInfo: data.Page.pageInfo,
  };
}

async function searchAnime(search, page = 1, perPage = 12) {
  const data = await requestAniList(SEARCH_QUERY, {
    page,
    perPage,
    search,
  });

  return {
    anime: (data.Page.media ?? []).map((media) => addEpisodeContext(media)),
    pageInfo: data.Page.pageInfo,
  };
}

async function getDailyAiringSchedule(start, end) {
  const data = await requestAniList(DAILY_SCHEDULE_QUERY, {
    end: Math.floor(end / 1000),
    start: Math.floor(start / 1000),
  });

  return (data.Page.airingSchedules ?? [])
    .filter((schedule) => schedule.media && !schedule.media.isAdult)
    .map((schedule) => ({
      airingAt: schedule.airingAt,
      anime: addEpisodeContext(
        schedule.media,
        Math.max(0, schedule.episode - 1),
      ),
      episode: schedule.episode,
      id: `${schedule.media.id}-${schedule.episode}`,
    }));
}

async function getAnimeFallbackMetadata(anilistId) {
  const data = await requestAniList(ANIME_FALLBACK_QUERY, {
    id: Number(anilistId),
  });

  return data.Media;
}

export {
  getAnimeFallbackMetadata,
  getDailyAiringSchedule,
  getRecentlyAiredAnime,
  searchAnime,
};
