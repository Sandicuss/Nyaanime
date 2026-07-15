
const query = `
  query ($search: String!) {
    Page(page: 1, perPage: 1) {
      media(search: $search, type: ANIME) {
        id
        title {
          english
          romaji
        }
        coverImage {
          large
        }
        episodes
        genres
        description
        duration
        status
        seasonYear
        format
      }
    }
  }
`
async function searchAnime(search) {
const variables = {
  search: search,
}

const response = await fetch('https://graphql.anilist.co', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  },
  body: JSON.stringify({
    query: query,
    variables: variables,
  }),
})

if (!response.ok) {
  throw new Error(`HTTP error! status: ${response.status}`);}

  const result = await response.json();
  return result.data.Page.media;

}

async function getSwordArtOnline() {
  return searchAnime('Sword Art Online');
}

async function getJujutsuKaisen() {
  return searchAnime('Jujutsu Kaisen');
}

export { getSwordArtOnline, getJujutsuKaisen };
