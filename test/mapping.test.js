import assert from "node:assert/strict";
import { test } from "node:test";

import { getAnimeMapping } from "../src/mapping.js";

test("keeps a complete primary mapping authoritative", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    requests.push(String(url));

    return {
      json: async () => ({
        episodes: {
          1: { anidbEid: 123, episode: 1 },
        },
        mappings: {
          anidb_id: 99,
        },
      }),
      ok: true,
    };
  };

  const mapping = await getAnimeMapping(990001);

  assert.equal(mapping.mappingSource, "Zenshin");
  assert.equal(mapping.mappingFallback, undefined);
  assert.equal(requests.length, 1);
});

test("returns a recoverable fallback when neither provider maps episodes", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    requests.push(String(url));

    if (String(url).includes("zenshin")) {
      return {
        json: async () => ({ message: "Not found" }),
        ok: false,
        status: 404,
      };
    }

    return {
      json: async () => ({
        episodes: {},
        mappings: {
          anilist_id: 990002,
          mal_id: 12345,
        },
      }),
      ok: true,
    };
  };

  const mapping = await getAnimeMapping(990002);

  assert.equal(mapping.mappingFallback, true);
  assert.equal(mapping.mappings.mal_id, 12345);
  assert.deepEqual(mapping.episodes, {});
  assert.equal(requests.length, 2);
});
