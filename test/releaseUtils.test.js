import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const {
  createVerifiedLiveStats,
  decodeXmlEntities,
  parseNyaaRss,
  parseSizeBytes,
} = require("../electron/release-utils.cjs");

test("creates live availability using tracker counts only", () => {
  assert.deepEqual(
    createVerifiedLiveStats(
      {
        leechers: 2,
        seeders: 7,
      },
      1234,
    ),
    {
      checkedAt: 1234,
      liveLeechers: 2,
      liveSeeders: 7,
    },
  );
  assert.deepEqual(createVerifiedLiveStats({}, 1234), {
    checkedAt: 1234,
    liveLeechers: 0,
    liveSeeders: 0,
  });
});

test("parses Nyaa RSS items into safe torrent releases", () => {
  const infoHash = "0123456789abcdef0123456789abcdef01234567";
  const releases = parseNyaaRss(`
    <rss xmlns:nyaa="https://nyaa.si/xmlns/nyaa">
      <channel>
        <item>
          <title><![CDATA[[Group] Test & Friends - 03 [1080p]]]>
          </title>
          <link>https://nyaa.si/download/12345.torrent</link>
          <pubDate>Thu, 23 Jul 2026 12:00:00 +0000</pubDate>
          <nyaa:infoHash>${infoHash}</nyaa:infoHash>
          <nyaa:size>1.5 GiB</nyaa:size>
          <nyaa:seeders>14</nyaa:seeders>
          <nyaa:leechers>2</nyaa:leechers>
          <nyaa:downloads>100</nyaa:downloads>
        </item>
      </channel>
    </rss>
  `);

  assert.equal(releases.length, 1);
  assert.equal(releases[0].id, `nyaa-${infoHash}`);
  assert.equal(releases[0].seeders, 14);
  assert.equal(releases[0].leechers, 2);
  assert.equal(releases[0].total_size, 1.5 * 1024 ** 3);
  assert.match(releases[0].magnet_uri, /^magnet:\?/);
  assert.equal(
    releases[0].torrent_url,
    "https://nyaa.si/download/12345.torrent",
  );
});

test("decodes XML values and binary size units", () => {
  assert.equal(decodeXmlEntities("A &amp; B &#33;"), "A & B !");
  assert.equal(parseSizeBytes("750 MiB"), 750 * 1024 ** 2);
  assert.equal(parseSizeBytes("invalid"), null);
});
