import assert from "node:assert/strict";
import test from "node:test";
import {
  getAutomaticUpdatePromptKey,
  shouldAutomaticallyOpenUpdateDialog,
} from "../src/updatePrompt.js";

test("automatic update prompts open only once per version and status", () => {
  const updateState = {
    status: "downloading",
    version: "0.1.2",
  };
  const promptKey = getAutomaticUpdatePromptKey(updateState);

  assert.equal(promptKey, "0.1.2:downloading");
  assert.equal(
    shouldAutomaticallyOpenUpdateDialog({
      lastPromptKey: "",
      skippedVersion: "",
      updateState,
    }),
    true,
  );
  assert.equal(
    shouldAutomaticallyOpenUpdateDialog({
      lastPromptKey: promptKey,
      skippedVersion: "",
      updateState: {
        ...updateState,
        progressPercent: 75,
      },
    }),
    false,
  );
});

test("a skipped available version stays closed until opened manually", () => {
  assert.equal(
    shouldAutomaticallyOpenUpdateDialog({
      lastPromptKey: "",
      skippedVersion: "0.1.2",
      updateState: {
        status: "available",
        version: "0.1.2",
      },
    }),
    false,
  );
  assert.equal(
    shouldAutomaticallyOpenUpdateDialog({
      lastPromptKey: "",
      skippedVersion: "0.1.2",
      updateState: {
        status: "downloaded",
        version: "0.1.2",
      },
    }),
    true,
  );
});
