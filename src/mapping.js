export async function getAnimeMapping(anilistId) {
      const response = await fetch(
    `https://zenshin-supabase-api.onrender.com/mappings?anilist_id=${anilistId}`
  )
  if (!response.ok) {
    throw new Error(`Mapping request failed: ${response.status}`)
  }
  const data = await response.json();
  return data;
}
