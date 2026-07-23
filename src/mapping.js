const mappingCache = new Map();
const mappingPromises = new Map();
const MAPPING_CACHE_MILLISECONDS = 10 * 60 * 1000;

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
    const response = await fetch(
      `https://zenshin-supabase-api.onrender.com/mappings?anilist_id=${anilistId}`,
    );

    if (!response.ok) {
      throw new Error(`Mapping request failed: ${response.status}`);
    }

    const payload = await response.json();
    const data =
      typeof payload === "string" ? JSON.parse(payload) : payload;
    mappingCache.set(anilistId, {
      expiresAt: Date.now() + MAPPING_CACHE_MILLISECONDS,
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
