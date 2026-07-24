import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createSubtitleAlignmentCoordinator,
  getSubtitlePrefetchBufferedEnd,
  getSubtitlePrefetchSegmentStarts,
  getSubtitleSegmentStart,
  getSubtitleSelectionAfterScan,
  shouldResumeAfterSubtitleAlignment,
} from "../src/subtitleAlignment.js";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, reject, resolve };
}

test("subtitle segment boundaries are stable", () => {
  assert.equal(getSubtitleSegmentStart(0, 10), 0);
  assert.equal(getSubtitleSegmentStart(9.999, 10), 0);
  assert.equal(getSubtitleSegmentStart(10, 10), 10);
  assert.equal(getSubtitleSegmentStart(29, 10), 20);
});

test("deferred scans preserve an explicit Off choice and a working sidecar", () => {
  const subtitles = [
    { id: "sidecar", supported: true },
    { id: "embedded", supported: true },
  ];

  assert.equal(
    getSubtitleSelectionAfterScan({
      currentId: "",
      preferredId: "embedded",
      selectionTouched: true,
      subtitles,
    }),
    "",
  );
  assert.equal(
    getSubtitleSelectionAfterScan({
      currentId: "sidecar",
      preferredId: "embedded",
      selectionTouched: false,
      subtitles,
    }),
    "sidecar",
  );
});

test("deferred scans fall back when the current subtitle disappeared", () => {
  assert.equal(
    getSubtitleSelectionAfterScan({
      currentId: "missing",
      preferredId: "embedded",
      selectionTouched: true,
      subtitles: [{ id: "embedded", supported: true }],
    }),
    "embedded",
  );
});

test("subtitle prefetch candidates stay inside the playable buffer", () => {
  assert.deepEqual(
    getSubtitlePrefetchSegmentStarts({
      bufferedEnd: 17,
      currentTime: 5,
      mediaDuration: 100,
      segmentDuration: 10,
    }),
    [0],
  );
  assert.deepEqual(
    getSubtitlePrefetchSegmentStarts({
      bufferedEnd: 25,
      currentTime: 5,
      mediaDuration: 100,
      segmentDuration: 10,
    }),
    [0, 10],
  );
  assert.deepEqual(
    getSubtitlePrefetchSegmentStarts({
      bufferedEnd: 40,
      currentTime: 15,
      mediaDuration: 25,
      segmentDuration: 10,
    }),
    [10, 20],
  );
});

test("completed files prefetch from disk beyond the browser buffer", () => {
  const bufferedEnd = getSubtitlePrefetchBufferedEnd({
    browserBufferedEnd: 34.6,
    currentTime: 30,
    fileComplete: true,
    mediaDuration: 100,
    segmentDuration: 10,
  });

  assert.equal(bufferedEnd, 60);
  assert.deepEqual(
    getSubtitlePrefetchSegmentStarts({
      bufferedEnd,
      currentTime: 30,
      mediaDuration: 100,
      segmentDuration: 10,
    }),
    [30, 40, 50],
  );
  assert.equal(
    getSubtitlePrefetchBufferedEnd({
      browserBufferedEnd: 34.6,
      currentTime: 30,
      fileComplete: false,
      mediaDuration: 100,
      segmentDuration: 10,
    }),
    34.6,
  );
});

test("only the latest rapid seek can unlock and resume playback", async () => {
  const coordinator = createSubtitleAlignmentCoordinator();
  const firstRequest = createDeferred();
  const secondRequest = createDeferred();
  const events = [];
  const first = coordinator.begin({
    generation: 1,
    segmentStart: 10,
    shouldResume: true,
  });
  const finishFirst = firstRequest.promise.then(() => {
    if (
      coordinator.finish(first, {
        generation: 1,
        segmentStart: 10,
      }) === "current"
    ) {
      events.push("first resumed");
    }
  });
  const second = coordinator.begin({
    generation: 1,
    segmentStart: 80,
    shouldResume: true,
  });
  const finishSecond = secondRequest.promise.then(() => {
    if (
      coordinator.finish(second, {
        generation: 1,
        segmentStart: 80,
      }) === "current"
    ) {
      events.push("second resumed");
    }
  });

  firstRequest.resolve();
  await finishFirst;
  assert.equal(coordinator.isBlocking(), true);
  assert.deepEqual(events, []);

  secondRequest.resolve();
  await finishSecond;
  assert.equal(coordinator.isBlocking(), false);
  assert.deepEqual(events, ["second resumed"]);
});

test("a late old completion cannot change state after the latest one", async () => {
  const coordinator = createSubtitleAlignmentCoordinator();
  const firstRequest = createDeferred();
  const secondRequest = createDeferred();
  const first = coordinator.begin({ generation: 2, segmentStart: 20 });
  const finishFirst = firstRequest.promise.then(() =>
    coordinator.finish(first, { generation: 2, segmentStart: 20 }),
  );
  const second = coordinator.begin({ generation: 2, segmentStart: 90 });
  const finishSecond = secondRequest.promise.then(() =>
    coordinator.finish(second, { generation: 2, segmentStart: 90 }),
  );

  secondRequest.resolve();
  assert.equal(await finishSecond, "current");
  assert.equal(coordinator.isBlocking(), false);

  firstRequest.resolve();
  assert.equal(await finishFirst, "stale");
  assert.equal(coordinator.isBlocking(), false);
});

test("retargeting and subtitle changes keep stale work from unlocking", () => {
  const coordinator = createSubtitleAlignmentCoordinator();
  const alignment = coordinator.begin({
    generation: 3,
    segmentStart: 30,
    shouldResume: false,
  });

  assert.equal(alignment.shouldResume, false);
  assert.equal(
    coordinator.finish(alignment, {
      generation: 3,
      segmentStart: 40,
    }),
    "retargeted",
  );
  assert.equal(coordinator.isBlocking(), true);

  coordinator.invalidate();
  assert.equal(
    coordinator.finish(alignment, {
      generation: 4,
      segmentStart: 30,
    }),
    "stale",
  );
  assert.equal(coordinator.isBlocking(), false);
});

test("a current viewer pause overrides the seek-time resume snapshot", () => {
  const coordinator = createSubtitleAlignmentCoordinator();
  const alignment = coordinator.begin({
    generation: 4,
    segmentStart: 50,
    shouldResume: true,
  });
  const completionStatus = coordinator.finish(alignment, {
    generation: 4,
    segmentStart: 50,
  });

  assert.equal(alignment.shouldResume, true);
  assert.equal(
    shouldResumeAfterSubtitleAlignment({
      completionStatus,
      viewerIntendsPlayback: false,
    }),
    false,
  );
});

test("current viewer play intent resumes after the latest alignment", () => {
  const coordinator = createSubtitleAlignmentCoordinator();
  const alignment = coordinator.begin({
    generation: 5,
    segmentStart: 60,
    shouldResume: false,
  });
  const completionStatus = coordinator.finish(alignment, {
    generation: 5,
    segmentStart: 60,
  });

  assert.equal(alignment.shouldResume, false);
  assert.equal(
    shouldResumeAfterSubtitleAlignment({
      completionStatus,
      viewerIntendsPlayback: true,
    }),
    true,
  );
});

test("stale or unfinished subtitle work never resumes playback", () => {
  for (const completionStatus of ["stale", "retargeted", "seeking"]) {
    assert.equal(
      shouldResumeAfterSubtitleAlignment({
        completionStatus,
        viewerIntendsPlayback: true,
      }),
      false,
    );
  }
});
