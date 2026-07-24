import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  getUpdateErrorMessage,
  normalizeReleaseNotes,
  shouldIgnoreRepeatedUpdateAvailability,
  shouldStartUpdateCheck,
} = require("../electron/update-utils.cjs");

test("normalizes string release notes", () => {
  assert.equal(normalizeReleaseNotes("  Fixed playback.  "), "Fixed playback.");
});

test("normalizes structured release notes", () => {
  assert.equal(
    normalizeReleaseNotes([
      { version: "0.2.0", note: "New updater." },
      { version: "0.1.1", note: "Playback fix." },
    ]),
    "0.2.0\nNew updater.\n\n0.1.1\nPlayback fix.",
  );
});

test("returns an empty string for unsupported release notes", () => {
  assert.equal(normalizeReleaseNotes(null), "");
  assert.equal(normalizeReleaseNotes({ note: "ignored" }), "");
});

test("removes update service URLs from displayed errors", () => {
  assert.equal(
    getUpdateErrorMessage(
      new Error("Request to https://api.github.com/releases failed"),
    ),
    "Request to the update service failed",
  );
});

test("keeps an in-progress or downloaded update from being re-announced", () => {
  for (const status of ["available", "downloading", "downloaded"]) {
    assert.equal(
      shouldIgnoreRepeatedUpdateAvailability(
        { status, version: "0.1.2" },
        "0.1.2",
      ),
      true,
    );
  }

  assert.equal(
    shouldIgnoreRepeatedUpdateAvailability(
      { status: "downloaded", version: "0.1.2" },
      "0.1.3",
    ),
    false,
  );
});

test("does not start another check over an active downloaded update", () => {
  for (const status of ["checking", "downloading", "downloaded"]) {
    assert.equal(shouldStartUpdateCheck({ status }), false);
  }

  assert.equal(shouldStartUpdateCheck({ status: "available" }), true);
  assert.equal(shouldStartUpdateCheck({ status: "current" }), true);
});
