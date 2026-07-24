function toPositiveInteger(value) {
  const number = Number(value);

  return Number.isInteger(number) && number > 0 ? number : null;
}

export function createFallbackEpisodes(anime, fallbackMetadata = null) {
  const metadata = fallbackMetadata ?? {};
  const schedule = metadata.airingSchedule?.nodes ?? [];
  const knownEpisodeNumbers = schedule
    .map((entry) => toPositiveInteger(entry.episode))
    .filter(Boolean);
  const latestEpisode = toPositiveInteger(
    metadata.latestEpisode ?? anime?.latestEpisode,
  );
  const nextEpisode = toPositiveInteger(
    metadata.nextAiringEpisode?.episode ?? anime?.nextAiringEpisode?.episode,
  );
  const episodeCount =
    toPositiveInteger(metadata.episodes) ??
    toPositiveInteger(anime?.episodes) ??
    Math.max(
      1,
      latestEpisode ?? 0,
      nextEpisode ? nextEpisode - 1 : 0,
      ...knownEpisodeNumbers,
    );
  const scheduleByEpisode = new Map(
    schedule
      .map((entry) => [toPositiveInteger(entry.episode), entry])
      .filter(([episodeNumber]) => episodeNumber),
  );

  return Array.from({ length: episodeCount }, (_, index) => {
    const episodeNumber = index + 1;
    const scheduleEntry = scheduleByEpisode.get(episodeNumber);

    return {
      absoluteEpisodeNumber: episodeNumber,
      airingAt: scheduleEntry?.airingAt ?? null,
      episode: episodeNumber,
      episodeNumber,
      isFallbackEpisode: true,
      runtime: metadata.duration ?? anime?.duration ?? null,
      seasonNumber: 1,
      type: "Regular Episode",
    };
  });
}
