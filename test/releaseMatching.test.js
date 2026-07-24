import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyReleaseSeriesTitle,
  classifyReleaseEpisodeTitle,
  collectAnimeTitleAliases,
  getEpisodeTitleMatchPriority,
  getReleaseTitleMatchPriority,
} from "../src/releaseMatching.js";
import { getEpisodeReleases } from "../src/releases.js";

const firstEpisode = {
  absoluteEpisodeNumber: 1,
  episodeNumber: 1,
  seasonNumber: 1,
};

test("recognizes common explicit season and episode formats", () => {
  const titles = [
    "Show S01E01 1080p",
    "Show s1.e001v2 1080p",
    "Show Season 1 - Episode 1 1080p",
    "Show 1x01 1080p",
    "Show 1\u00d701 1080p",
  ];

  for (const title of titles) {
    assert.equal(classifyReleaseEpisodeTitle(title, firstEpisode).status, "exact");
  }
});

test("rejects only a definite explicit coordinate conflict", () => {
  const wrongSeason = classifyReleaseEpisodeTitle(
    "[ToonsHub] That Time I Got Reincarnated as a Slime S04E01 1080p",
    firstEpisode,
  );
  const wrongEpisode = classifyReleaseEpisodeTitle(
    "Show S01E02 1080p",
    firstEpisode,
  );

  assert.equal(wrongSeason.status, "conflict");
  assert.match(wrongSeason.reason, /S04E01/);
  assert.equal(wrongEpisode.status, "conflict");
});

test("keeps seasonless, localized, and unfamiliar formats", () => {
  const titles = [
    "[Group] Show - 01 [1080p]",
    "[Group] Show [01] [1080p]",
    "Show Episode 01 1080p",
    "Show E01 1080p",
    "Show #01 1080p",
    "Show Folge 01 1080p",
    "Show episode-title-only 1080p",
  ];

  for (const title of titles) {
    assert.equal(
      classifyReleaseEpisodeTitle(title, firstEpisode).status,
      "unknown",
    );
  }
});

test("does not mistake technical numbers for episode coordinates", () => {
  const titles = [
    "Show - 01 [1920x1080] x264",
    "Show (2024) 1080p H.265 [A1B2C3D4]",
    "Show Vol.1 Part 4 720p",
  ];

  for (const title of titles) {
    assert.equal(
      classifyReleaseEpisodeTitle(title, firstEpisode).status,
      "unknown",
    );
  }
});

test("keeps mixed or multiple coordinate titles conservatively", () => {
  const result = classifyReleaseEpisodeTitle(
    "Show S01E01 + S04E01 1080p",
    firstEpisode,
  );

  assert.equal(result.status, "unknown");
});

test("keeps alternate absolute and reset-season numbering", () => {
  const secondSeasonEpisode = {
    absoluteEpisodeNumber: 25,
    episodeNumber: 1,
    seasonNumber: 2,
  };

  assert.equal(
    classifyReleaseEpisodeTitle("Show S02E01", secondSeasonEpisode).status,
    "exact",
  );
  assert.equal(
    classifyReleaseEpisodeTitle("Show S02E25", secondSeasonEpisode).status,
    "unknown",
  );
  assert.equal(
    classifyReleaseEpisodeTitle("Show S01E01", secondSeasonEpisode).status,
    "unknown",
  );
  assert.equal(
    classifyReleaseEpisodeTitle("Show S01E25", secondSeasonEpisode).status,
    "unknown",
  );
  assert.equal(
    classifyReleaseEpisodeTitle("Show S04E01", secondSeasonEpisode).status,
    "conflict",
  );
});

test("keeps releases when expected regular-episode metadata is missing", () => {
  assert.equal(
    classifyReleaseEpisodeTitle("Special S04E01", {
      episodeNumber: "S1",
    }).status,
    "unknown",
  );
});

test("supports season and episode zero", () => {
  assert.equal(
    classifyReleaseEpisodeTitle("Show S00E00", {
      absoluteEpisodeNumber: 0,
      episodeNumber: 0,
      seasonNumber: 0,
    }).status,
    "exact",
  );
});

test("prioritizes exact matches without penalizing unknown formats", () => {
  assert.equal(getEpisodeTitleMatchPriority("exact"), 1);
  assert.equal(getEpisodeTitleMatchPriority("unknown"), 0);
  assert.equal(getEpisodeTitleMatchPriority("conflict"), 0);
  assert.equal(getEpisodeTitleMatchPriority(undefined), 0);
});

test("collects and deduplicates AniList and mapping title aliases", () => {
  assert.deepEqual(
    collectAnimeTitleAliases(
      {
        title: {
          english: "That Time I Got Reincarnated as a Slime",
          romaji: "Tensei Shitara Slime Datta Ken",
        },
      },
      {
        mainTitle: "Tensei Shitara Slime Datta Ken",
        title: {
          en: "That Time I Got Reincarnated as a Slime",
          ja: "転生したらスライムだった件",
          main: "Tensei Shitara Slime Datta Ken",
        },
      },
    ),
    [
      "That Time I Got Reincarnated as a Slime",
      "Tensei Shitara Slime Datta Ken",
      "転生したらスライムだった件",
    ],
  );
});

test("recognizes a canonical series title and demotes a related subseries", () => {
  const expected = {
    ...firstEpisode,
    animeTitles: [
      "Tensei Shitara Slime Datta Ken",
      "That Time I Got Reincarnated as a Slime",
    ],
    episodeTitles: ["The Storm Dragon, Veldora"],
  };
  const canonical = classifyReleaseSeriesTitle(
    "[HorribleSubs] Tensei Shitara Slime Datta Ken - 01 [1080p].mkv",
    expected,
  );
  const related = classifyReleaseSeriesTitle(
    "[ASW] Tensei Shitara Slime Datta Ken - Coleus no Yume - 01 [1080p]",
    expected,
  );
  const unfamiliar = classifyReleaseSeriesTitle(
    "[Fansub] Tensura - 01 [1080p]",
    expected,
  );

  assert.equal(canonical.status, "exact");
  assert.equal(canonical.episodeStatus, "exact");
  assert.equal(related.status, "related");
  assert.equal(unfamiliar.status, "unknown");
  assert.ok(
    getReleaseTitleMatchPriority("unknown", canonical.status) >
      getReleaseTitleMatchPriority("unknown", unfamiliar.status),
  );
  assert.ok(
    getReleaseTitleMatchPriority("unknown", unfamiliar.status) >
      getReleaseTitleMatchPriority("unknown", related.status),
  );
});

test("rejects a clear seasonless episode conflict only for a canonical series", () => {
  const canonicalWrongEpisode = classifyReleaseSeriesTitle(
    "[Group] Show - 02 [1080p]",
    {
      ...firstEpisode,
      animeTitles: ["Show"],
    },
  );
  const unfamiliarWrongEpisode = classifyReleaseSeriesTitle(
    "[Group] Alternate Localized Name - 02 [1080p]",
    {
      ...firstEpisode,
      animeTitles: ["Show"],
    },
  );

  assert.equal(canonicalWrongEpisode.status, "exact");
  assert.equal(canonicalWrongEpisode.episodeStatus, "conflict");
  assert.equal(unfamiliarWrongEpisode.status, "unknown");
});

test("does not blacklist a subseries when it is the selected canonical title", () => {
  assert.equal(
    classifyReleaseSeriesTitle(
      "[ASW] Tensei Shitara Slime Datta Ken - Coleus no Yume - 01 [1080p]",
      {
        ...firstEpisode,
        animeTitles: [
          "Tensei Shitara Slime Datta Ken - Coleus no Yume",
        ],
      },
    ).status,
    "exact",
  );
});

test("matches aliases that differ only by word spacing", () => {
  const result = classifyReleaseSeriesTitle(
    "[Group] Dogul Wang - 03 [1080p]",
    {
      absoluteEpisodeNumber: 3,
      animeTitles: ["Dogulwang"],
      episodeNumber: 3,
      seasonNumber: 1,
    },
  );

  assert.equal(result.status, "exact");
  assert.equal(result.episodeStatus, "exact");
});

test("unmapped lookup keeps exact provider matches while checking Nyaa availability", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let nyaaCalls = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  globalThis.window = {
    myAPI: {
      searchNyaaReleases: async () => {
        nyaaCalls += 1;
        return [];
      },
    },
  };
  globalThis.fetch = async (url) => ({
    json: async () => [
      {
        id: 201,
        magnet_uri: `magnet:?xt=urn:btih:${"1".repeat(40)}`,
        seeders: 20,
        title: "[Exact] Fallback Test Series - 03 [1080p]",
      },
      {
        id: 202,
        magnet_uri: `magnet:?xt=urn:btih:${"2".repeat(40)}`,
        seeders: 200,
        title: "[Wrong] Fallback Test Series - 02 [1080p]",
      },
      {
        id: 203,
        magnet_uri: `magnet:?xt=urn:btih:${"3".repeat(40)}`,
        seeders: 300,
        title: "[Related] Fallback Test Series Special - 03 [1080p]",
      },
      {
        id: 204,
        magnet_uri: `magnet:?xt=urn:btih:${"4".repeat(40)}`,
        seeders: 400,
        title: "[Unknown] Different Name - 03 [1080p]",
      },
    ],
    ok: true,
    url: String(url),
  });

  const releases = await getEpisodeReleases({
    absoluteEpisodeNumber: 3,
    animeTitles: ["Fallback Test Series"],
    episodeNumber: 3,
    seasonNumber: 1,
  });

  assert.deepEqual(releases.map((release) => release.id), [201]);
  assert.equal(releases[0].fallbackMatch, true);
  assert.equal(releases[0].fallbackSource, "AnimeTosho title search");
  assert.equal(releases[0].seeders, 20);
  assert.equal(nyaaCalls, 1);
});

test("unmapped lookup uses Nyaa releases when the provider has no exact match", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let nyaaCalls = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  globalThis.fetch = async (url) => ({
    json: async () => [],
    ok: true,
    url: String(url),
  });
  globalThis.window = {
    myAPI: {
      searchNyaaReleases: async () => {
        nyaaCalls += 1;

        return [
          {
            id: "nyaa-exact",
            magnet_uri: `magnet:?xt=urn:btih:${"a".repeat(40)}`,
            seeders: 8,
            title: "[Group] Nyaa Fallback Test Episode 04 [720p]",
          },
          {
            id: "nyaa-wrong",
            magnet_uri: `magnet:?xt=urn:btih:${"b".repeat(40)}`,
            seeders: 80,
            title: "[Group] Nyaa Fallback Test Episode 05 [1080p]",
          },
        ];
      },
    },
  };

  const releases = await getEpisodeReleases({
    absoluteEpisodeNumber: 4,
    animeTitles: ["Nyaa Fallback Test"],
    episodeNumber: 4,
    seasonNumber: 1,
  });

  assert.deepEqual(releases.map((release) => release.id), ["nyaa-exact"]);
  assert.equal(releases[0].fallbackSource, "Nyaa RSS");
  assert.equal(nyaaCalls, 1);
});

test("episode lookup removes the reported conflict but keeps alternate naming", async (t) => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = null;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    requestedUrl = new URL(url);

    return {
      json: async () => ({
        data: [
          {
            id: 1,
            seeders: 1000,
            title: "[Group] Show S04E01 1080p",
          },
          {
            id: 2,
            seeders: 500,
            title: "[Group] Show - 01 [1080p]",
          },
          {
            id: 3,
            seeders: 1,
            title: "[Group] Show S01E01 1080p",
          },
          {
            id: 4,
            seeders: 10,
            title: "[Alternate] Show Episode 01 720p",
          },
        ],
      }),
      ok: true,
      url: String(url),
    };
  };

  const releases = await getEpisodeReleases({
    absoluteEpisodeNumber: 1,
    anidbAnimeId: 123,
    anidbEpisodeId: 987654,
    episodeNumber: 1,
    seasonNumber: 1,
  });

  assert.equal(requestedUrl.searchParams.get("aid"), "123");
  assert.equal(requestedUrl.searchParams.get("eid"), "987654");
  assert.deepEqual(
    releases.map((release) => release.id),
    [3, 4],
  );
  assert.equal(releases[0].episodeTitleMatch, "exact");
  assert.equal(releases[1].episodeTitleMatch, "unknown");
});

test("episode lookup ranks the real season episode above a higher-seeded subseries", async (t) => {
  const originalFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => ({
    json: async () => ({
      data: [
        {
          id: 101,
          seeders: 60,
          title:
            "[ASW] Tensei Shitara Slime Datta Ken - Coleus no Yume - 01 [1080p HEVC x265 10Bit][AAC]",
        },
        {
          id: 102,
          seeders: 9,
          title:
            "[HorribleSubs] Tensei Shitara Slime Datta Ken - 01 [1080p].mkv",
        },
        {
          id: 103,
          seeders: 30,
          title: "[Fansub] Tensura - 01 [1080p]",
        },
        {
          id: 104,
          seeders: 500,
          title:
            "[WrongEpisode] Tensei Shitara Slime Datta Ken - 02 [1080p]",
        },
      ],
    }),
    ok: true,
    url: String(url),
  });

  const releases = await getEpisodeReleases({
    absoluteEpisodeNumber: 1,
    animeTitles: [
      "Tensei Shitara Slime Datta Ken",
      "That Time I Got Reincarnated as a Slime",
    ],
    anidbAnimeId: 13871,
    anidbEpisodeId: 207929,
    episodeNumber: 1,
    episodeTitles: ["The Storm Dragon, Veldora"],
    seasonNumber: 1,
  });

  assert.deepEqual(
    releases.map((release) => release.id),
    [102, 103, 101],
  );
  assert.deepEqual(
    releases.map((release) => release.seriesTitleMatch),
    ["exact", "unknown", "related"],
  );
});

test("episode lookup prefers Nyaa counts for an exact info-hash match", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const infoHash = "c".repeat(40);
  let nyaaQueries = [];

  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  globalThis.fetch = async (url) => ({
    json: async () => ({
      data: [
        {
          id: 301,
          info_hash: infoHash,
          leechers: 20,
          magnet_uri: `magnet:?xt=urn:btih:${infoHash}`,
          seeders: 600,
          title: "[Group] Nyaa Count Test - 01 [1080p]",
        },
      ],
    }),
    ok: true,
    url: String(url),
  });
  globalThis.window = {
    myAPI: {
      searchNyaaReleases: async (queries) => {
        nyaaQueries = queries;

        return [
          {
            info_hash: infoHash,
            leechers: 3,
            seeders: 42,
          },
        ];
      },
    },
  };

  const releases = await getEpisodeReleases({
    absoluteEpisodeNumber: 1,
    animeTitles: ["Nyaa Count Test"],
    anidbAnimeId: 993001,
    anidbEpisodeId: 993002,
    episodeNumber: 1,
    seasonNumber: 1,
  });

  assert.equal(releases[0].seeders, 42);
  assert.equal(releases[0].leechers, 3);
  assert.equal(releases[0].availabilitySource, "nyaa");
  assert.ok(nyaaQueries.includes("Nyaa Count Test 01"));
});

test("episode lookup retains provider counts when Nyaa is unavailable", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const infoHash = "d".repeat(40);

  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  globalThis.fetch = async (url) => ({
    json: async () => ({
      data: [
        {
          id: 302,
          info_hash: infoHash,
          leechers: 8,
          magnet_uri: `magnet:?xt=urn:btih:${infoHash}`,
          seeders: 125,
          title: "[Group] Nyaa Offline Test - 01 [1080p]",
        },
      ],
    }),
    ok: true,
    url: String(url),
  });
  globalThis.window = {
    myAPI: {
      searchNyaaReleases: async () => {
        throw new Error("Nyaa unavailable");
      },
    },
  };

  const releases = await getEpisodeReleases({
    absoluteEpisodeNumber: 1,
    animeTitles: ["Nyaa Offline Test"],
    anidbAnimeId: 993003,
    anidbEpisodeId: 993004,
    episodeNumber: 1,
    seasonNumber: 1,
  });

  assert.equal(releases[0].seeders, 125);
  assert.equal(releases[0].leechers, 8);
  assert.equal(releases[0].availabilitySource, undefined);
});

test("episode lookup can bypass its provider cache on refresh", async (t) => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    fetchCount += 1;

    return {
      json: async () => ({
        data: [
          {
            id: fetchCount,
            seeders: fetchCount,
            title: "[Group] Cache Test Show - 01 [1080p]",
          },
        ],
      }),
      ok: true,
      url: String(url),
    };
  };

  const request = {
    absoluteEpisodeNumber: 1,
    animeTitles: ["Cache Test Show"],
    anidbAnimeId: 991001,
    anidbEpisodeId: 991002,
    episodeNumber: 1,
    seasonNumber: 1,
  };
  const firstResult = await getEpisodeReleases(request);
  const cachedResult = await getEpisodeReleases(request);
  const refreshedResult = await getEpisodeReleases({
    ...request,
    forceRefresh: true,
  });

  assert.equal(fetchCount, 2);
  assert.equal(firstResult[0].id, 1);
  assert.equal(cachedResult[0].id, 1);
  assert.equal(refreshedResult[0].id, 2);
});
