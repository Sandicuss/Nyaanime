import assert from "node:assert/strict";
import { test } from "node:test";

import {
  getLiveAvailabilityLabel,
  getLiveSeederSortValue,
  getVerifiedLiveCount,
} from "../src/releaseAvailability.js";

test("verified live counts are used without reported-count fallbacks", () => {
  const liveStats = {
    liveLeechers: 3,
    liveSeeders: 12,
    ok: true,
  };

  assert.equal(getVerifiedLiveCount(liveStats, "liveSeeders"), 12);
  assert.equal(getLiveAvailabilityLabel(liveStats, "liveSeeders"), 12);
  assert.equal(getLiveAvailabilityLabel(liveStats, "liveLeechers"), 3);
  assert.equal(getLiveSeederSortValue(liveStats), 12);
});

test("unverified releases never sort using stale provider counts", () => {
  assert.equal(getLiveSeederSortValue(null), -1);
  assert.equal(getLiveSeederSortValue({ ok: false }), -1);
  assert.equal(getLiveAvailabilityLabel(null, "liveSeeders"), "Checking");
  assert.equal(
    getLiveAvailabilityLabel(
      { ok: false, retrying: true },
      "liveSeeders",
    ),
    "Retrying",
  );
  assert.equal(
    getLiveAvailabilityLabel({ ok: false }, "liveSeeders"),
    "Unverified",
  );
});
