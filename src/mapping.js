const mappingCache = new Map();
const mappingPromises = new Map();
const MAPPING_CACHE_MILLISECONDS = 10 * 60 * 1000;
const FALLBACK_CACHE_MILLISECONDS = 2 * 60 * 1000;
const MAPPING_PROVIDERS = [
  {
    name: "Zenshin",
    url: (anilistId) =>
      `https://zenshin-supabase-api.onrender.com/mappings?anilist_id=${anilistId}`,
  },
  {
    name: "AniZip",
    url: (anilistId) =>
      `https://api.ani.zip/mappings?anilist_id=${anilistId}`,
  },
];

function parseMappingPayload(payload) {
  return typeof payload === "string" ? JSON.parse(payload) : payload;
}

function hasEpisodeMapping(mapping) {
  return (
    mapping &&
    typeof mapping === "object" &&
    Object.keys(mapping.episodes ?? {}).length > 0
  );
}

function getPartialMappingScore(mapping) {
  const mappings = mapping?.mappings ?? {};

  return [
    mappings.anidb_id,
    mappings.mal_id,
    mappings.kitsu_id,
    mapping?.mainTitle,
  ].filter(Boolean).length;
}

export async function getAnimeMapping(anilistId) {
  const cachedMapping = mappingCache.get(anilistId);

  if (cachedMapping?.expiresAt > Date.now()) {
    return cachedMapping.value;
  }

  const pendingMapping = mappingPromises.get(anilistId);

  if (pendingMapping) {
    return pendingMapping;
  }

  const mappingPromise = (async () => {
    const failures = [];
    let bestPartialMapping = null;

    for (const provider of MAPPING_PROVIDERS) {
      try {
        const response = await fetch(provider.url(anilistId));

        if (!response.ok) {
          throw new Error(`status ${response.status}`);
        }

        const data = parseMappingPayload(await response.json());

        if (hasEpisodeMapping(data)) {
          const result = {
            ...data,
            mappingSource: provider.name,
          };

          mappingCache.set(anilistId, {
            expiresAt: Date.now() + MAPPING_CACHE_MILLISECONDS,
            value: result,
          });

          return result;
        }

        if (
          !bestPartialMapping ||
          getPartialMappingScore(data) > getPartialMappingScore(bestPartialMapping)
        ) {
          bestPartialMapping = data;
        }
        failures.push(`${provider.name} returned no episode mapping`);
      } catch (error) {
        failures.push(`${provider.name}: ${error.message}`);
      }
    }

    const data = {
      ...(bestPartialMapping ?? {}),
      episodes: bestPartialMapping?.episodes ?? {},
      mappings: {
        anilist_id: Number(anilistId),
        ...(bestPartialMapping?.mappings ?? {}),
      },
      mappingFallback: true,
      mappingFallbackReason: failures.join("; "),
      mappingSource: bestPartialMapping ? "AniList fallback" : "Title fallback",
    };

    mappingCache.set(anilistId, {
      expiresAt: Date.now() + FALLBACK_CACHE_MILLISECONDS,
      value: data,
    });

    return data;
  })();

  mappingPromises.set(anilistId, mappingPromise);

  try {
    return await mappingPromise;
  } finally {
    if (mappingPromises.get(anilistId) === mappingPromise) {
      mappingPromises.delete(anilistId);
    }
  }
}
