import assert from "node:assert/strict";
import { test } from "node:test";

import {
  clampMediaTime,
  formatMediaTime,
  getRelativeSeekTime,
  getTimelinePreview,
} from "../src/playerControls.js";

test("media time formatting supports minute and hour durations", () => {
  assert.equal(formatMediaTime(0), "0:00");
  assert.equal(formatMediaTime(65.9), "1:05");
  assert.equal(formatMediaTime(3723), "1:02:03");
});

test("relative seeking clamps to the playable duration", () => {
  assert.equal(getRelativeSeekTime(20, -5, 100), 15);
  assert.equal(getRelativeSeekTime(2, -5, 100), 0);
  assert.equal(getRelativeSeekTime(98, 5, 100), 100);
  assert.equal(clampMediaTime(12, Number.NaN), 12);
});

test("timeline previews map and clamp the pointer to media time", () => {
  assert.deepEqual(
    getTimelinePreview({
      clientX: 150,
      duration: 200,
      left: 100,
      width: 200,
    }),
    { percent: 25, time: 50 },
  );
  assert.deepEqual(
    getTimelinePreview({
      clientX: 500,
      duration: 200,
      left: 100,
      width: 200,
    }),
    { percent: 100, time: 200 },
  );
});
