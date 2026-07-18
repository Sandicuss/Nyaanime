const preferredQualities = ["1080p", "720p"];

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

function getRejectionReasons(title) {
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

  return reasons;
}

function normalizeRelease(release) {
  const title = release.title || "";

  return {
    ...release,
    group: release.release_group ?? getReleaseGroup(title) ?? "Unknown group",
    isBatchRelease: Boolean(release.is_batch || isBatch(title)),
    magnet_uri: release.magnet_uri ?? release.magnet,
    num_files: release.num_files ?? release.file_count,
    quality: release.resolution ?? getQuality(title),
    timestamp: release.timestamp ?? release.date_added,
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

function filterEpisodeReleases(releases) {
  const matchingReleases = releases.filter((release) => {
    const title = release.title || "";

    return getRejectionReasons(title).length === 0;
  });


  const bestReleaseByGroupAndQuality = new Map();

  for (const release of matchingReleases) {
    const group = getReleaseGroup(release.title) ?? "Unknown group";
    const quality = getQuality(release.title);
    const key = `${group}-${quality}`;

    const existingRelease = bestReleaseByGroupAndQuality.get(key);

    if (
      !existingRelease ||
      (release.seeders ?? 0) > (existingRelease.seeders ?? 0)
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

async function requestProviderReleases(params, signal) {
  const response = await fetch(
    `${TOSHO_BASE_URL}/json/v1/releases?${params.toString()}`,
    { signal },
  );

  if (!response.ok) {
    throw new Error(`Release request failed: ${response.status}`);
  }

  const payload = await response.json();

  if (!Array.isArray(payload.data)) {
    throw new Error("Unexpected response from release provider.");
  }

  return {
    releases: payload.data.map(normalizeRelease),
    url: response.url,
  };
}

export async function getEpisodeReleases({
  anidbAnimeId,
  anidbEpisodeId,
  quality = "all",
  signal,
}) {
  if (!anidbAnimeId) {
    throw new Error("Missing AniDB anime ID.");
  }

  if (!anidbEpisodeId) {
    throw new Error("Missing AniDB episode ID.");
  }

  const params = new URLSearchParams({
    eid: String(anidbEpisodeId),
    limit: "100",
  });

  if (quality !== "all") {
    params.set("q", quality);
  }

  const { releases: data, url } = await requestProviderReleases(params, signal);

  const filteredReleases = filterEpisodeReleases(data);

  console.groupCollapsed(
    `[RELEASE DEBUG] AniDB anime ${anidbAnimeId}, episode ${anidbEpisodeId}`,
  );
  console.log("AnimeTosho request:", url);
  console.log("Releases returned by AnimeTosho:", data.length);
  console.log("Releases remaining after local filters:", filteredReleases.length);

  if (data.length === 0) {
    console.warn(
      "[RELEASE DEBUG] Reason: AnimeTosho returned no releases for these AniDB IDs.",
    );
  } else if (filteredReleases.length === 0) {
    console.warn(
      "[RELEASE DEBUG] Reason: AnimeTosho returned releases, but the local filters removed all of them.",
    );
    console.table(
      data.map((release) => ({
        reasons: getRejectionReasons(release.title || "").join(", "),
        title: release.title || "Untitled release",
      })),
    );
  } else {
    console.log(
      `[RELEASE DEBUG] ${filteredReleases.length} release(s) can be displayed.`,
    );
  }

  console.groupEnd();

  return filteredReleases;
}

export async function getBatchReleases({
  anidbAnimeId,
  animeTitle,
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
    queries.map((params) => requestProviderReleases(params, signal)),
  );
  const successfulResults = results
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value);

  if (successfulResults.length === 0) {
    throw results[0]?.reason ?? new Error("Batch lookup failed.");
  }

  const releases = successfulResults.flatMap((result) => result.releases);
  const batches = filterBatchReleases(releases);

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
