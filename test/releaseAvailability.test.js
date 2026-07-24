import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyNyaaAvailability,
  compareReleaseSeeders,
  getReleaseInfoHash,
  getReportedAvailability,
  getReportedSeederSortValue,
} from "../src/releaseAvailability.js";

const firstInfoHash = "0123456789abcdef0123456789abcdef01234567";
const secondInfoHash = "89abcdef0123456789abcdef0123456789abcdef";

test("extracts exact info hashes from release metadata and magnets", () => {
  assert.equal(
    getReleaseInfoHash({ info_hash: firstInfoHash.toUpperCase() }),
    firstInfoHash,
  );
  assert.equal(
    getReleaseInfoHash({
      magnet_uri: `magnet:?dn=Example&xt=urn%3Abtih%3A${secondInfoHash}`,
    }),
    secondInfoHash,
  );
  assert.equal(getReleaseInfoHash({ magnet_uri: "magnet:?dn=Missing" }), null);
});

test("Nyaa counts override only an exact info-hash match", () => {
  const releases = [
    {
      leechers: 12,
      magnet_uri: `magnet:?xt=urn:btih:${firstInfoHash}`,
      seeders: 600,
    },
    {
      info_hash: secondInfoHash,
      leechers: 3,
      seeders: 90,
    },
  ];
  const enrichedReleases = applyNyaaAvailability(releases, [
    {
      info_hash: firstInfoHash,
      leechers: 4,
      seeders: 275,
    },
    {
      info_hash: "f".repeat(40),
      leechers: 50,
      seeders: 900,
    },
  ]);

  assert.equal(enrichedReleases[0].seeders, 275);
  assert.equal(enrichedReleases[0].leechers, 4);
  assert.equal(enrichedReleases[0].availabilitySource, "nyaa");
  assert.strictEqual(enrichedReleases[1], releases[1]);
});

test("invalid Nyaa counts retain each provider count independently", () => {
  const releases = [
    {
      info_hash: firstInfoHash,
      leechers: 12,
      seeders: 600,
    },
  ];
  const [enrichedRelease] = applyNyaaAvailability(releases, [
    {
      info_hash: firstInfoHash,
      leechers: 5,
      seeders: null,
    },
  ]);

  assert.equal(enrichedRelease.seeders, 600);
  assert.equal(enrichedRelease.leechers, 5);
});

test("release availability uses the source's reported counts", () => {
  const release = {
    leechers: 18,
    seeders: 600,
  };

  assert.equal(getReportedAvailability(release, "seeders"), 600);
  assert.equal(getReportedAvailability(release, "leechers"), 18);
  assert.equal(getReportedSeederSortValue(release), 600);
});

test("release ordering places the highest final seed count first", () => {
  const releases = [
    { seeders: 62 },
    { seeders: 193 },
    { seeders: 0 },
    { seeders: 802 },
  ];

  assert.deepEqual(
    releases.sort(compareReleaseSeeders).map((release) => release.seeders),
    [802, 193, 62, 0],
  );
});

test("missing or invalid reported availability displays as zero", () => {
  assert.equal(getReportedSeederSortValue(null), 0);
  assert.equal(getReportedSeederSortValue({ seeders: -1 }), 0);
  assert.equal(getReportedSeederSortValue({ seeders: "unknown" }), 0);
});
