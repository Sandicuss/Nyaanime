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
    normalizedTitle.includes("dual audio")
  );
}

function filterEpisodeReleases(releases) {
  const matchingReleases = releases.filter((release) => {
    const title = release.title || "";
    const quality = getQuality(title);

    return (
      preferredQualities.includes(quality) &&
      !isBatch(title) &&
      !appearsToBeEnglishDub(title)
    );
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


const TOSHO_BASE_URL = "https://feed.animetosho.org";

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
    qx: "1",
    aids: String(anidbAnimeId),
    eids: String(anidbEpisodeId),
  });

  if (quality !== "all") {
    params.set("q", quality);
  }

  const response = await fetch(
    `${TOSHO_BASE_URL}/json?${params.toString()}`,
    { signal },
  );

  if (!response.ok) {
    throw new Error(`Release request failed: ${response.status}`);
  }

  const data = await response.json();

  if (!Array.isArray(data)) {
    throw new Error("Unexpected response from release provider.");
  }

  return filterEpisodeReleases(data);
}
