import {
  classifyReleaseEpisodeTitle,
  classifyReleaseSeriesTitle,
  getReleaseTitleMatchPriority,
} from "./releaseMatching.js";
import { applyNyaaAvailability } from "./releaseAvailability.js";

const preferredQualities = ["1080p", "720p"];
const providerReleaseCache = new Map();
const PROVIDER_CACHE_MILLISECONDS = 3 * 60 * 1000;

function getReleaseGroup(title) {
  const match = title.match(/^\[([^\]]+)\]/);

  return match ? match[1] : null;
}

function getQuality(title) {
  const normalizedTitle = title.toLowerCase();

  if (normalizedTitle.includes("1080p")) {
    return "1080p";
  }

  if (normalizedTitle.includes("720p")) {
    return "720p";
  }

  return null;
}

function isBatch(title) {
  const normalizedTitle = title.toLowerCase();

  const containsBatchWord =
    normalizedTitle.includes("batch") ||
    normalizedTitle.includes("complete season") ||
    normalizedTitle.includes("complete series");


  const containsEpisodeRange =
    /\b\d{1,3}\s*[-~–]\s*\d{1,3}\b/.test(normalizedTitle);

  return containsBatchWord || containsEpisodeRange;
}

function appearsToBeEnglishDub(title) {
  const normalizedTitle = title.toLowerCase();

  return (
    normalizedTitle.includes("english dub") ||
    normalizedTitle.includes("eng dub") ||
    normalizedTitle.includes("dubbed") ||
    normalizedTitle.includes("dual audio") ||
    normalizedTitle.includes("dual-audio")
  );
}

function getRejectionReasons(title, episodeTitleMatch, seriesTitleMatch) {
  const quality = getQuality(title);
  const reasons = [];

  if (!preferredQualities.includes(quality)) {
    reasons.push("quality is not 1080p or 720p");
  }

  if (isBatch(title)) {
    reasons.push("batch or episode range");
  }

  if (appearsToBeEnglishDub(title)) {
    reasons.push("dubbed or dual audio");
  }

  if (episodeTitleMatch?.status === "conflict") {
    reasons.push(episodeTitleMatch.reason);
  }

  if (
    seriesTitleMatch?.status === "exact" &&
    seriesTitleMatch.episodeStatus === "conflict"
  ) {
    reasons.push(seriesTitleMatch.episodeReason);
  }

  return reasons;
}

function normalizeRelease(release) {
  const title = release.title || "";
  const seeders =
    release.seeders ?? release.torrent_seeders ?? release.stats?.seeders;
  const leechers =
    release.leechers ?? release.torrent_leechers ?? release.stats?.leechers;

  return {
    ...release,
    group: release.release_group ?? getReleaseGroup(title) ?? "Unknown group",
    isBatchRelease: Boolean(release.is_batch || isBatch(title)),
    magnet_uri: release.magnet_uri ?? release.magnet,
    leechers: Number.isFinite(Number(leechers)) ? Number(leechers) : null,
    num_files: release.num_files ?? release.file_count,
    quality: release.resolution ?? getQuality(title),
    timestamp: release.timestamp ?? release.date_added,
    torrent_url: release.torrent_url ?? release.torrentUrl,
    seeders: Number.isFinite(Number(seeders)) ? Number(seeders) : null,
    torrent_downloaded_count:
      release.torrent_downloaded_count ?? release.downloads,
    total_size: release.total_size ?? release.size_bytes,
  };
}

function getReleaseIdentity(release) {
  return release.info_hash ?? release.id ?? release.magnet_uri;
}

function filterBatchReleases(releases) {
  const uniqueBatches = new Map();

  for (const release of releases) {
    if (
      !release.isBatchRelease ||
      !preferredQualities.includes(release.quality) ||
      !release.magnet_uri
    ) {
      continue;
    }

    const identity = getReleaseIdentity(release);
    const existingRelease = uniqueBatches.get(identity);

    if (
      !existingRelease ||
      (release.seeders ?? 0) > (existingRelease.seeders ?? 0)
    ) {
      uniqueBatches.set(identity, release);
    }
  }

  return Array.from(uniqueBatches.values())
    .sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0))
    .slice(0, 8);
}

function filterEpisodeReleases(
  releases,
  expectedEpisode,
  { fallbackSource = null, strictTitleMatch = false } = {},
) {
  const matchingReleases = releases.flatMap((release) => {
    const title = release.title || "";
    const episodeTitleMatch = classifyReleaseEpisodeTitle(
      title,
      expectedEpisode,
    );
    const seriesTitleMatch = classifyReleaseSeriesTitle(
      title,
      expectedEpisode,
    );

    if (
      getRejectionReasons(
        title,
        episodeTitleMatch,
        seriesTitleMatch,
      ).length > 0
    ) {
      return [];
    }

    if (
      strictTitleMatch &&
      (seriesTitleMatch.status !== "exact" ||
        seriesTitleMatch.episodeStatus !== "exact" ||
        !release.magnet_uri)
    ) {
      return [];
    }

    return [
      {
        ...release,
        episodeTitleMatch: episodeTitleMatch.status,
        fallbackMatch: strictTitleMatch,
        fallbackSource:
          release.fallbackSource ??
          (strictTitleMatch ? fallbackSource : undefined),
        releaseMatchPriority: getReleaseTitleMatchPriority(
          episodeTitleMatch.status,
          seriesTitleMatch.status,
        ),
        seriesTitleMatch: seriesTitleMatch.status,
      },
    ];
  });


  const bestReleaseByGroupAndQuality = new Map();

  for (const release of matchingReleases) {
    const group = getReleaseGroup(release.title) ?? "Unknown group";
    const quality = getQuality(release.title);
    const key = `${group}-${quality}`;

    const existingRelease = bestReleaseByGroupAndQuality.get(key);
    const titleMatchDifference =
      release.releaseMatchPriority -
      (existingRelease?.releaseMatchPriority ?? 0);

    if (
      !existingRelease ||
      titleMatchDifference > 0 ||
      (titleMatchDifference === 0 &&
        (release.seeders ?? 0) > (existingRelease.seeders ?? 0))
    ) {
      bestReleaseByGroupAndQuality.set(key, {
        ...release,
        group,
        quality,
      });
    }
  }

  return Array.from(bestReleaseByGroupAndQuality.values()).sort(
    (a, b) => {
      const titleMatchDifference =
        (b.releaseMatchPriority ?? 0) - (a.releaseMatchPriority ?? 0);

      if (titleMatchDifference !== 0) {
        return titleMatchDifference;
      }

      const seederDifference = (b.seeders ?? 0) - (a.seeders ?? 0);

      if (seederDifference !== 0) {
        return seederDifference;
      }

      const qualityDifference =
        preferredQualities.indexOf(a.quality) -
        preferredQualities.indexOf(b.quality);

      if (qualityDifference !== 0) {
        return qualityDifference;
      }

      return a.group.localeCompare(b.group);
    },
  );
}


const TOSHO_BASE_URL = "https://feed.animetosho.xyz";

async function requestProviderReleases(params, signal, forceRefresh = false) {
  const requestUrl = `${TOSHO_BASE_URL}/json/v1/releases?${params.toString()}`;
  const cachedResult = providerReleaseCache.get(requestUrl);

  if (!forceRefresh && cachedResult?.expiresAt > Date.now()) {
    return cachedResult.value;
  }

  const response = await fetch(
    requestUrl,
    { signal },
  );

  if (!response.ok) {
    throw new Error(`Release request failed: ${response.status}`);
  }

  const payload = await response.json();
  const responseData = Array.isArray(payload) ? payload : payload.data;

  if (!Array.isArray(responseData)) {
    throw new Error("Unexpected response from release provider.");
  }

  const result = {
    releases: responseData.map(normalizeRelease),
    url: response.url,
  };

  providerReleaseCache.set(requestUrl, {
    expiresAt: Date.now() + PROVIDER_CACHE_MILLISECONDS,
    value: result,
  });

  return result;
}

function getSearchAliases(animeTitles) {
  const seenAliases = new Set();

  return animeTitles
    .filter(
      (title) =>
        typeof title === "string" &&
        title.trim().length > 0 &&
        title.trim().length <= 200,
    )
    .flatMap((title) => {
      const normalizedTitle = title.trim().toLocaleLowerCase("en");

      if (seenAliases.has(normalizedTitle)) {
        return [];
      }

      seenAliases.add(normalizedTitle);
      return [title.trim()];
    })
    .slice(0, 3);
}

function getEpisodeNyaaQueries(animeTitles, expectedEpisode) {
  const aliases = getSearchAliases(animeTitles);

  if (aliases.length === 0) {
    return [];
  }

  const getEpisodeInteger = (value) => {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    const number = Number(value);

    return Number.isInteger(number) && number >= 0 ? number : null;
  };
  const absoluteEpisodeNumber = getEpisodeInteger(
    expectedEpisode.absoluteEpisodeNumber,
  );
  const episodeNumber = getEpisodeInteger(expectedEpisode.episodeNumber);
  const seasonNumber = getEpisodeInteger(expectedEpisode.seasonNumber);
  const plainEpisodeNumber = absoluteEpisodeNumber !== null
    ? absoluteEpisodeNumber
    : episodeNumber;
  const plainEpisodeToken = plainEpisodeNumber !== null
    ? String(plainEpisodeNumber).padStart(2, "0")
    : "";
  const seasonEpisodeToken =
    seasonNumber !== null && episodeNumber !== null
      ? `S${String(seasonNumber).padStart(2, "0")}E${String(
          episodeNumber,
        ).padStart(2, "0")}`
      : "";
  const queries = [];

  if (plainEpisodeToken) {
    queries.push(`${aliases[0]} ${plainEpisodeToken}`);
  }

  if (seasonEpisodeToken) {
    queries.push(`${aliases[0]} ${seasonEpisodeToken}`);
  }

  for (const alias of aliases.slice(1)) {
    queries.push(plainEpisodeToken ? `${alias} ${plainEpisodeToken}` : alias);
  }

  if (queries.length === 0) {
    queries.push(...aliases);
  }

  return [...new Set(queries)].slice(0, 3);
}

async function enrichWithNyaaAvailability(
  releases,
  queries,
  { forceRefresh = false, signal } = {},
) {
  if (
    releases.length === 0 ||
    queries.length === 0 ||
    typeof window === "undefined" ||
    !window.myAPI?.searchNyaaReleases
  ) {
    return releases;
  }

  try {
    signal?.throwIfAborted();
    const nyaaReleases = await window.myAPI.searchNyaaReleases(queries, {
      forceRefresh,
    });
    signal?.throwIfAborted();

    return applyNyaaAvailability(releases, nyaaReleases);
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(
      "Could not enrich release availability from Nyaa; using provider counts:",
      error,
    );
    return releases;
  }
}

function deduplicateReleases(releases) {
  const uniqueReleases = new Map();

  for (const release of releases) {
    const identity =
      getReleaseIdentity(release) ??
      `${release.title ?? ""}:${release.total_size ?? ""}`;
    const existingRelease = uniqueReleases.get(identity);

    if (
      !existingRelease ||
      (release.seeders ?? 0) > (existingRelease.seeders ?? 0)
    ) {
      uniqueReleases.set(identity, release);
    }
  }

  return [...uniqueReleases.values()];
}

async function getStrictTitleFallbackReleases({
  animeTitles,
  expectedEpisode,
  forceRefresh,
  signal,
}) {
  const aliases = getSearchAliases(animeTitles);

  if (aliases.length === 0) {
    return [];
  }

  const providerResults = await Promise.allSettled(
    aliases.map((title) =>
      requestProviderReleases(
        new URLSearchParams({
          limit: "100",
          q: title,
        }),
        signal,
        forceRefresh,
      ),
    ),
  );
  const providerReleases = deduplicateReleases(
    providerResults
      .filter((result) => result.status === "fulfilled")
      .flatMap((result) => result.value.releases),
  );
  const strictProviderReleases = filterEpisodeReleases(
    providerReleases,
    expectedEpisode,
    {
      fallbackSource: "AnimeTosho title search",
      strictTitleMatch: true,
    },
  );

  if (strictProviderReleases.length > 0) {
    console.info(
      `[RELEASE DEBUG] Strict title fallback found ${strictProviderReleases.length} AnimeTosho release(s).`,
    );
    return enrichWithNyaaAvailability(
      strictProviderReleases,
      getEpisodeNyaaQueries(animeTitles, expectedEpisode),
      { forceRefresh, signal },
    );
  }

  signal?.throwIfAborted();

  if (
    typeof window === "undefined" ||
    !window.myAPI?.searchNyaaReleases
  ) {
    return [];
  }

  let nyaaReleases;

  try {
    nyaaReleases = await window.myAPI.searchNyaaReleases(aliases, {
      forceRefresh,
    });
  } catch (error) {
    console.warn("Nyaa RSS release fallback failed:", error);
    return [];
  }

  signal?.throwIfAborted();

  const strictNyaaReleases = filterEpisodeReleases(
    deduplicateReleases(
      Array.isArray(nyaaReleases) ? nyaaReleases.map(normalizeRelease) : [],
    ),
    expectedEpisode,
    {
      fallbackSource: "Nyaa RSS",
      strictTitleMatch: true,
    },
  );

  console.info(
    `[RELEASE DEBUG] Strict Nyaa fallback found ${strictNyaaReleases.length} release(s).`,
  );

  return strictNyaaReleases;
}

export async function getEpisodeReleases({
  absoluteEpisodeNumber,
  animeTitles = [],
  anidbAnimeId,
  anidbEpisodeId,
  episodeNumber,
  episodeTitles = [],
  forceRefresh = false,
  quality = "all",
  seasonNumber,
  signal,
}) {
  const expectedEpisode = {
    absoluteEpisodeNumber,
    animeTitles,
    episodeNumber,
    episodeTitles,
    seasonNumber,
  };
  const hasMappedLookup = Boolean(anidbAnimeId && anidbEpisodeId);

  if (hasMappedLookup) {
    const params = new URLSearchParams({
      aid: String(anidbAnimeId),
      eid: String(anidbEpisodeId),
      limit: "100",
    });

    if (quality !== "all") {
      params.set("q", quality);
    }

    try {
      const { releases: data, url } = await requestProviderReleases(
        params,
        signal,
        forceRefresh,
      );
      const filteredReleases = filterEpisodeReleases(data, expectedEpisode);
      const titleConflicts = data
        .map((release) => ({
          match: classifyReleaseEpisodeTitle(release.title, expectedEpisode),
          title: release.title || "Untitled release",
        }))
        .filter(({ match }) => match.status === "conflict");
      const relatedSeriesTitles = data
        .map((release) => ({
          match: classifyReleaseSeriesTitle(release.title, expectedEpisode),
          title: release.title || "Untitled release",
        }))
        .filter(({ match }) => match.status === "related");

      console.groupCollapsed(
        `[RELEASE DEBUG] AniDB anime ${anidbAnimeId}, episode ${anidbEpisodeId}`,
      );
      console.log("AnimeTosho request:", url);
      console.log("Releases returned by AnimeTosho:", data.length);
      console.log(
        "Releases remaining after local filters:",
        filteredReleases.length,
      );

      if (titleConflicts.length > 0) {
        console.table(
          titleConflicts.map(({ match, title }) => ({
            reason: match.reason,
            title,
          })),
        );
      }

      if (relatedSeriesTitles.length > 0) {
        console.table(
          relatedSeriesTitles.map(({ match, title }) => ({
            note: match.reason,
            title,
          })),
        );
      }

      if (filteredReleases.length > 0) {
        console.log(
          `[RELEASE DEBUG] ${filteredReleases.length} release(s) can be displayed.`,
        );
        console.groupEnd();
        return enrichWithNyaaAvailability(
          filteredReleases,
          getEpisodeNyaaQueries(animeTitles, expectedEpisode),
          { forceRefresh, signal },
        );
      }

      console.warn(
        data.length === 0
          ? "[RELEASE DEBUG] AniDB lookup returned no releases; trying strict title fallback."
          : "[RELEASE DEBUG] AniDB releases did not pass local filters; trying strict title fallback.",
      );
      console.groupEnd();
    } catch (error) {
      if (error.name === "AbortError") {
        throw error;
      }

      console.warn(
        "[RELEASE DEBUG] AniDB release lookup failed; trying strict title fallback:",
        error,
      );
    }
  }

  return getStrictTitleFallbackReleases({
    animeTitles,
    expectedEpisode,
    forceRefresh,
    signal,
  });
}

export async function getBatchReleases({
  anidbAnimeId,
  animeTitle,
  forceRefresh = false,
  signal,
}) {
  if (!anidbAnimeId && !animeTitle) {
    throw new Error("Missing anime information for batch lookup.");
  }

  const queries = [];

  if (anidbAnimeId) {
    queries.push(
      new URLSearchParams({
        aid: String(anidbAnimeId),
        limit: "100",
      }),
    );
  }

  if (animeTitle) {
    queries.push(
      new URLSearchParams({
        limit: "100",
        q: animeTitle,
      }),
    );
  }

  const results = await Promise.allSettled(
    queries.map((params) =>
      requestProviderReleases(params, signal, forceRefresh),
    ),
  );
  const successfulResults = results
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value);

  if (successfulResults.length === 0) {
    throw results[0]?.reason ?? new Error("Batch lookup failed.");
  }

  const releases = successfulResults.flatMap((result) => result.releases);
  const enrichedReleases = await enrichWithNyaaAvailability(
    releases,
    animeTitle
      ? [
          `${animeTitle} batch`,
          `${animeTitle} complete`,
          animeTitle,
        ]
      : [],
    { forceRefresh, signal },
  );
  const batches = filterBatchReleases(enrichedReleases);

  console.groupCollapsed(
    `[RELEASE DEBUG] Batch lookup for AniDB anime ${anidbAnimeId}`,
  );
  console.log(
    "AnimeTosho batch requests:",
    successfulResults.map((result) => result.url),
  );
  console.log("Batch releases found:", batches.length);
  console.groupEnd();

  return batches;
}
