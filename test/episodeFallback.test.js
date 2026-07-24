import assert from "node:assert/strict";
import { test } from "node:test";

import { createFallbackEpisodes } from "../src/episodeFallback.js";

test("creates deterministic episode rows from AniList metadata", () => {
  const episodes = createFallbackEpisodes(
    {
      duration: 24,
      episodes: 3,
    },
    {
      airingSchedule: {
        nodes: [
          { airingAt: 1000, episode: 1 },
          { airingAt: 2000, episode: 2 },
        ],
      },
    },
  );

  assert.equal(episodes.length, 3);
  assert.deepEqual(episodes[0], {
    absoluteEpisodeNumber: 1,
    airingAt: 1000,
    episode: 1,
    episodeNumber: 1,
    isFallbackEpisode: true,
    runtime: 24,
    seasonNumber: 1,
    type: "Regular Episode",
  });
  assert.equal(episodes[2].airingAt, null);
});

test("uses the latest known airing when the total is unavailable", () => {
  const episodes = createFallbackEpisodes({
    latestEpisode: 5,
    nextAiringEpisode: {
      episode: 6,
    },
  });

  assert.equal(episodes.length, 5);
  assert.equal(episodes[4].episodeNumber, 5);
});
