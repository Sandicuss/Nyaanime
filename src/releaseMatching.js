// Only recognize formats that state both axes. We deliberately leave weak or
// unfamiliar forms as "unknown" so valid releases are not filtered by syntax.
const SEASON_EPISODE_PATTERNS = [
  /(?:^|[^\p{L}\p{N}])s(?:eason)?[\s._:-]*0*(\d{1,2})[\s._:-]*e(?:p(?:isode)?)?[\s._:-]*0*(\d{1,3})(?:v\d+)?(?=$|[^\p{L}\p{N}])/giu,
  /(?:^|[^\p{L}\p{N}])0*(\d{1,2})\s*[x\u00d7]\s*0*(\d{1,3})(?:v\d+)?(?=$|[^\p{L}\p{N}])/giu,
];

const SERIES_EPISODE_MARKER_PATTERNS = [
  {
    episodeGroup: 2,
    pattern:
      /\bs(?:eason)?[\s._:-]*0*(\d{1,2})[\s._:-]*e(?:p(?:isode)?)?[\s._:-]*0*(\d{1,3})(?:v\d+)?(?=$|[^\p{L}\p{N}])/giu,
  },
  {
    episodeGroup: 2,
    pattern:
      /\b0*(\d{1,2})\s*[x\u00d7]\s*0*(\d{1,3})(?:v\d+)?(?=$|[^\p{L}\p{N}])/giu,
  },
  {
    episodeGroup: 1,
    pattern:
      /\b(?:episode|ep|e)[\s._:-]*0*(\d{1,3})(?:v\d+)?(?=$|[^\p{L}\p{N}])/giu,
  },
  {
    episodeGroup: 1,
    pattern: /#\s*0*(\d{1,3})(?:v\d+)?(?=$|[^\p{L}\p{N}])/giu,
  },
  {
    episodeGroup: 1,
    pattern: /\[\s*0*(\d{1,3})(?:v\d+)?\s*\]/giu,
  },
  {
    episodeGroup: 1,
    pattern:
      /\s[-\u2010-\u2015\u2212:]\s*0*(\d{1,3})(?:v\d+)?(?=$|[\s.[\](){}_-])/giu,
  },
];

function toEpisodeInteger(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);

  return Number.isInteger(number) && number >= 0 ? number : null;
}

function normalizeTitle(title) {
  return String(title ?? "")
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-");
}

function normalizeIdentity(value) {
  return normalizeTitle(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("en")
    .replace(/&/g, " and ")
    .replace(/[\u2018\u2019'`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function getExpectedEpisodeNumbers({
  absoluteEpisodeNumber,
  episodeNumber,
} = {}) {
  const numbers = [
    toEpisodeInteger(episodeNumber),
    toEpisodeInteger(absoluteEpisodeNumber),
  ].filter((number) => number !== null);

  return [...new Set(numbers)];
}

function stripLeadingReleaseGroup(title) {
  return normalizeTitle(title).replace(/^\s*\[[^\]]+\]\s*/, "");
}

function extractReleaseSeriesTitle(title, expectedEpisodeNumbers) {
  if (expectedEpisodeNumbers.length === 0) {
    return null;
  }

  const titleWithoutGroup = stripLeadingReleaseGroup(title);
  const markers = [];

  for (const { episodeGroup, pattern } of SERIES_EPISODE_MARKER_PATTERNS) {
    pattern.lastIndex = 0;

    for (const match of titleWithoutGroup.matchAll(pattern)) {
      markers.push({
        episodeNumber: Number(match[episodeGroup]),
        index: match.index,
      });
    }
  }

  if (markers.length === 0) {
    return null;
  }

  markers.sort((a, b) => {
    const expectedDifference =
      Number(expectedEpisodeNumbers.includes(b.episodeNumber)) -
      Number(expectedEpisodeNumbers.includes(a.episodeNumber));

    return expectedDifference || a.index - b.index;
  });

  const marker = markers[0];
  const candidateTitle = titleWithoutGroup
    .slice(0, marker.index)
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/\((?:19|20)\d{2}\)/g, " ")
    .replace(/[\s._:-]+$/g, " ")
    .trim();

  return {
    candidateTitle,
    episodeNumber: marker.episodeNumber,
  };
}

function addAlias(aliases, seenAliases, value) {
  if (typeof value !== "string" || !value.trim()) {
    return;
  }

  const normalizedValue = normalizeIdentity(value);

  if (!normalizedValue || seenAliases.has(normalizedValue)) {
    return;
  }

  seenAliases.add(normalizedValue);
  aliases.push(value.trim());
}

export function collectAnimeTitleAliases(anime, mappingData) {
  const aliases = [];
  const seenAliases = new Set();
  let mapping = mappingData;

  if (typeof mapping === "string") {
    try {
      mapping = JSON.parse(mapping);
    } catch {
      mapping = null;
    }
  }

  for (const value of Object.values(anime?.title ?? {})) {
    addAlias(aliases, seenAliases, value);
  }

  for (const value of anime?.synonyms ?? []) {
    addAlias(aliases, seenAliases, value);
  }

  addAlias(aliases, seenAliases, mapping?.mainTitle);

  for (const value of Object.values(mapping?.title ?? {})) {
    addAlias(aliases, seenAliases, value);
  }

  return aliases;
}

export function classifyReleaseSeriesTitle(
  title,
  { animeTitles = [], episodeTitles = [], ...episode } = {},
) {
  const normalizedAliases = [...new Set(animeTitles.map(normalizeIdentity))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  if (normalizedAliases.length === 0) {
    return { status: "unknown" };
  }

  const expectedEpisodeNumbers = getExpectedEpisodeNumbers(episode);
  const candidate = extractReleaseSeriesTitle(title, expectedEpisodeNumbers);

  if (!candidate?.candidateTitle) {
    return { status: "unknown" };
  }

  const { candidateTitle, episodeNumber } = candidate;
  const normalizedCandidate = normalizeIdentity(candidateTitle);
  const compactCandidate = normalizedCandidate.replaceAll(" ", "");
  const normalizedEpisodeTitles = episodeTitles
    .map(normalizeIdentity)
    .filter(Boolean);
  const episodeStatus = expectedEpisodeNumbers.includes(episodeNumber)
    ? "exact"
    : "conflict";
  const episodeReason =
    episodeStatus === "conflict"
      ? `title says episode ${episodeNumber}; expected ${expectedEpisodeNumbers.join(" or ")}`
      : undefined;

  if (
    normalizedAliases.some(
      (alias) =>
        normalizedCandidate === alias ||
        compactCandidate === alias.replaceAll(" ", "") ||
        normalizedEpisodeTitles.some(
          (episodeTitle) =>
            normalizedCandidate === `${alias} ${episodeTitle}` ||
            compactCandidate ===
              `${alias} ${episodeTitle}`.replaceAll(" ", ""),
        ),
    )
  ) {
    return {
      candidateTitle,
      episodeNumber,
      episodeReason,
      episodeStatus,
      status: "exact",
    };
  }

  const extendedAlias = normalizedAliases.find((alias) =>
    normalizedCandidate.startsWith(`${alias} `),
  );

  if (extendedAlias) {
    return {
      candidateTitle,
      episodeNumber,
      episodeStatus,
      reason: `title identifies a related entry after ${extendedAlias}`,
      status: "related",
    };
  }

  return { candidateTitle, episodeNumber, episodeStatus, status: "unknown" };
}

function extractSeasonEpisodeReferences(title) {
  const normalizedTitle = normalizeTitle(title);
  const references = [];
  const seenReferences = new Set();

  for (const pattern of SEASON_EPISODE_PATTERNS) {
    pattern.lastIndex = 0;

    for (const match of normalizedTitle.matchAll(pattern)) {
      const season = Number(match[1]);
      const episode = Number(match[2]);
      const key = `${season}-${episode}`;

      if (!seenReferences.has(key)) {
        seenReferences.add(key);
        references.push({ episode, season });
      }
    }
  }

  return references;
}

function formatCoordinate({ episode, season }) {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function formatExpectedCoordinate(season, episodeNumbers) {
  const [firstEpisode] = episodeNumbers;

  if (firstEpisode === undefined) {
    return `Season ${season}`;
  }

  return formatCoordinate({ episode: firstEpisode, season });
}

export function classifyReleaseEpisodeTitle(
  title,
  {
    absoluteEpisodeNumber,
    episodeNumber,
    seasonNumber,
  } = {},
) {
  const expectedSeason = toEpisodeInteger(seasonNumber);
  const expectedEpisode = toEpisodeInteger(episodeNumber);
  const expectedAbsoluteEpisode = toEpisodeInteger(absoluteEpisodeNumber);
  const expectedEpisodeNumbers = [expectedEpisode].filter(
    (number) => number !== null,
  );

  if (
    expectedAbsoluteEpisode !== null &&
    !expectedEpisodeNumbers.includes(expectedAbsoluteEpisode)
  ) {
    expectedEpisodeNumbers.push(expectedAbsoluteEpisode);
  }

  const references = extractSeasonEpisodeReferences(title);

  if (
    expectedSeason === null ||
    expectedEpisodeNumbers.length === 0 ||
    references.length === 0
  ) {
    return {
      references,
      status: "unknown",
    };
  }

  const exactReferences = references.filter(
    (reference) =>
      reference.season === expectedSeason &&
      reference.episode === expectedEpisode,
  );
  const hasDistinctAbsoluteEpisode =
    expectedAbsoluteEpisode !== null &&
    expectedAbsoluteEpisode !== expectedEpisode;
  const ambiguousReferences = references.filter((reference) => {
    // Some release groups use absolute episodes or reset every AniList entry
    // to season 1. Preserve those titles, but do not rank them as exact.
    const usesAbsoluteNumber =
      hasDistinctAbsoluteEpisode &&
      reference.episode === expectedAbsoluteEpisode;
    const mayResetSeasonNumbering =
      expectedSeason > 1 &&
      reference.season === 1 &&
      expectedEpisodeNumbers.includes(reference.episode);

    return usesAbsoluteNumber || mayResetSeasonNumbering;
  });

  if (
    exactReferences.length === references.length &&
    references.length > 0
  ) {
    return {
      references,
      status: "exact",
    };
  }

  if (exactReferences.length > 0 || ambiguousReferences.length > 0) {
    return {
      references,
      status: "unknown",
    };
  }

  const detectedCoordinates = references.map(formatCoordinate).join(", ");
  const expectedCoordinate = formatExpectedCoordinate(
    expectedSeason,
    expectedEpisodeNumbers,
  );

  return {
    reason: `title says ${detectedCoordinates}; expected ${expectedCoordinate}`,
    references,
    status: "conflict",
  };
}

export function getEpisodeTitleMatchPriority(status) {
  return status === "exact" ? 1 : 0;
}

export function getReleaseTitleMatchPriority(
  episodeStatus,
  seriesStatus = "unknown",
) {
  const seriesPriority =
    seriesStatus === "exact" ? 8 : seriesStatus === "related" ? 0 : 4;

  return seriesPriority + getEpisodeTitleMatchPriority(episodeStatus) * 2;
}
