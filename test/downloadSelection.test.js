import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const {
  areDownloadFileSelectionsEqual,
  createDownloadFileSelection,
  normalizeDownloadFileIndexes,
} = require("../electron/download-selection.cjs");

function createFile(name, length, downloaded = 0, done = false) {
  const calls = [];

  return {
    calls,
    done,
    downloaded,
    length,
    name,
    deselect() {
      calls.push(["deselect"]);
    },
    select(priority) {
      calls.push(["select", priority]);
    },
  };
}

test("normalizes one or many selected file indexes", () => {
  assert.equal(normalizeDownloadFileIndexes(null), null);
  assert.deepEqual(normalizeDownloadFileIndexes(4), [4]);
  assert.deepEqual(normalizeDownloadFileIndexes(["3", 1, 3]), [1, 3]);
  assert.throws(
    () => normalizeDownloadFileIndexes([]),
    /Invalid download file selection/,
  );
  assert.throws(
    () => normalizeDownloadFileIndexes([-1]),
    /Invalid download file selection/,
  );
});

test("compares normalized file selections by value", () => {
  assert.equal(areDownloadFileSelectionsEqual(null, null), true);
  assert.equal(areDownloadFileSelectionsEqual(null, [1]), false);
  assert.equal(areDownloadFileSelectionsEqual([1, 3], [1, 3]), true);
  assert.equal(areDownloadFileSelectionsEqual([1, 3], [1, 4]), false);
});

test("aggregates progress and controls all selected files", () => {
  const first = createFile("Episode 01.mkv", 100, 100, true);
  const second = createFile("Episode 02.mkv", 300, 150, false);
  const selection = createDownloadFileSelection(
    { files: [first, second] },
    [0, 1],
  );

  assert.equal(selection.name, "2 selected files");
  assert.equal(selection.length, 400);
  assert.equal(selection.downloaded, 250);
  assert.equal(selection.progress, 0.625);
  assert.equal(selection.done, false);

  selection.select(10);
  selection.deselect();

  assert.deepEqual(first.calls, [["select", 10], ["deselect"]]);
  assert.deepEqual(second.calls, [["select", 10], ["deselect"]]);

  second.downloaded = 300;
  second.done = true;
  assert.equal(selection.done, true);
  assert.equal(selection.progress, 1);
});

test("rejects a selection containing an unavailable torrent file", () => {
  assert.throws(
    () =>
      createDownloadFileSelection(
        { files: [createFile("Episode 01.mkv", 100)] },
        [0, 2],
      ),
    /selected download files were not found/,
  );
});
