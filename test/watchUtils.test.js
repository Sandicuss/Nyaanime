import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const {
  addTorrentWithCancellation,
  calculatePlaybackPieceRange,
  calculateTorrentFilePieceRange,
  parseHttpByteRange,
  resetExpiredStalledTransferRecoveryBudget,
  resetTransferRecoveryState,
  shouldPrefetchWatchFile,
  shouldRecoverStalledTransfer,
} = require("../electron/watch-utils.cjs");

function createTorrentAddHarness() {
  const additions = [];
  const client = {
    add(source, options, onReady) {
      const torrent = new EventEmitter();

      torrent.source = source;
      additions.push({ onReady, options, source, torrent });

      return torrent;
    },
  };

  return { additions, client };
}

test("parses explicit and open-ended HTTP byte ranges", () => {
  assert.deepEqual(parseHttpByteRange("bytes=10-19", 100), {
    start: 10,
    end: 19,
  });
  assert.deepEqual(parseHttpByteRange("bytes=10-", 100), {
    start: 10,
    end: 99,
  });
  assert.deepEqual(parseHttpByteRange("bytes=0-0", 100), {
    start: 0,
    end: 0,
  });
  assert.deepEqual(parseHttpByteRange(" BYTES=99- ", 100), {
    start: 99,
    end: 99,
  });
});

test("parses suffix ranges from the end of the file", () => {
  assert.deepEqual(parseHttpByteRange("bytes=-20", 100), {
    start: 80,
    end: 99,
  });
  assert.deepEqual(parseHttpByteRange("bytes=-100", 100), {
    start: 0,
    end: 99,
  });
  assert.deepEqual(parseHttpByteRange("bytes=-500", 100), {
    start: 0,
    end: 99,
  });
});

test("clamps a requested end that extends beyond the file", () => {
  assert.deepEqual(parseHttpByteRange("bytes=80-500", 100), {
    start: 80,
    end: 99,
  });
});

test("caps an open-ended playback request to the lookahead piece window", () => {
  const mebibyte = 1024 * 1024;
  const fileSize = 100 * mebibyte;
  const start = 20 * mebibyte;

  assert.deepEqual(
    calculatePlaybackPieceRange({
      fileOffset: 0,
      fileSize,
      lookaheadBytes: 16 * mebibyte,
      pieceCount: 100,
      pieceLength: mebibyte,
      requestedEnd: fileSize - 1,
      start,
    }),
    {
      end: 36 * mebibyte - 1,
      endPiece: 35,
      startPiece: 20,
    },
  );
});

test("maps a whole torrent file to its complete piece range", () => {
  const mebibyte = 1024 * 1024;

  assert.deepEqual(
    calculateTorrentFilePieceRange({
      fileOffset: 3 * mebibyte,
      fileSize: 5 * mebibyte,
      pieceCount: 20,
      pieceLength: mebibyte,
    }),
    {
      endPiece: 7,
      startPiece: 3,
    },
  );
  assert.deepEqual(
    calculateTorrentFilePieceRange({
      fileOffset: mebibyte / 2,
      fileSize: 2 * mebibyte,
      pieceCount: 20,
      pieceLength: mebibyte,
    }),
    {
      endPiece: 2,
      startPiece: 0,
    },
  );
});

test("watch prefetch stays active independently of the player stream", () => {
  assert.equal(
    shouldPrefetchWatchFile({
      complete: false,
      consumerCount: 1,
      downloadActive: false,
    }),
    true,
  );
  assert.equal(
    shouldPrefetchWatchFile({
      complete: true,
      consumerCount: 1,
      downloadActive: false,
    }),
    false,
  );
  assert.equal(
    shouldPrefetchWatchFile({
      complete: false,
      consumerCount: 0,
      downloadActive: false,
    }),
    false,
  );
  assert.equal(
    shouldPrefetchWatchFile({
      complete: false,
      consumerCount: 1,
      downloadActive: true,
    }),
    false,
  );
});

test("rejects malformed, multiple, and unsatisfiable ranges", () => {
  const invalidRanges = [
    undefined,
    null,
    "",
    "bytes=",
    "bytes=-",
    "bytes=-0",
    "bytes=5-4",
    "bytes=100-",
    "bytes=0-1,5-9",
    "bytes=one-two",
    "bytes=1.5-2",
    "items=0-1",
    `bytes=${Number.MAX_SAFE_INTEGER + 1}-`,
  ];

  for (const range of invalidRanges) {
    assert.equal(
      parseHttpByteRange(range, 100),
      null,
      `expected ${String(range)} to be rejected`,
    );
  }
});

test("requires a positive safe integer file size", () => {
  for (const fileSize of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(parseHttpByteRange("bytes=0-", fileSize), null);
  }
});

test("stalled active transfers request bounded peer recovery", () => {
  const baseContext = {
    active: true,
    complete: false,
    lastProgressAt: 1_000,
    lastRecoveryAt: 0,
    maxRecoveryAttempts: 3,
    now: 14_000,
    recoveryAttempts: 0,
    recoveryCooldownMs: 10_000,
    stallAfterMs: 12_000,
  };

  assert.equal(shouldRecoverStalledTransfer(baseContext), true);
  assert.equal(
    shouldRecoverStalledTransfer({
      ...baseContext,
      now: 12_999,
    }),
    false,
  );
  assert.equal(
    shouldRecoverStalledTransfer({
      ...baseContext,
      lastRecoveryAt: 10_000,
    }),
    false,
  );
  assert.equal(
    shouldRecoverStalledTransfer({
      ...baseContext,
      recoveryAttempts: 3,
    }),
    false,
  );
  assert.equal(
    shouldRecoverStalledTransfer({
      ...baseContext,
      active: false,
    }),
    false,
  );
  assert.equal(
    shouldRecoverStalledTransfer({
      ...baseContext,
      complete: true,
    }),
    false,
  );
});

test("foreground recovery resets stalled transfer retry state", () => {
  const state = {
    lastDownloadedBytes: 50,
    lastPeerRecoveryAt: 10_000,
    lastProgressAt: 5_000,
    peerRecoveryAttempts: 3,
  };

  assert.equal(
    resetTransferRecoveryState(state, 75, 20_000),
    state,
  );
  assert.deepEqual(state, {
    lastDownloadedBytes: 75,
    lastPeerRecoveryAt: 0,
    lastProgressAt: 20_000,
    peerRecoveryAttempts: 0,
  });
});

test("stalled transfer recovery receives a fresh retry budget later", () => {
  const state = {
    lastPeerRecoveryAt: 10_000,
    peerRecoveryAttempts: 3,
  };
  const options = {
    maxRecoveryAttempts: 3,
    now: 69_999,
    recoveryResetMs: 60_000,
  };

  assert.equal(
    resetExpiredStalledTransferRecoveryBudget(state, options),
    false,
  );
  assert.equal(state.peerRecoveryAttempts, 3);
  assert.equal(
    resetExpiredStalledTransferRecoveryBudget(state, {
      ...options,
      now: 70_000,
    }),
    true,
  );
  assert.equal(state.peerRecoveryAttempts, 0);
});

test("cancel destroys the immediate torrent once and ignores late readiness", async () => {
  const { additions, client } = createTorrentAddHarness();
  const destroyed = [];
  const cancellation = new Error("viewer left the watch page");
  const operation = addTorrentWithCancellation({
    client,
    destroyTorrent: async (torrent) => {
      destroyed.push(torrent);
    },
    options: { deselect: true },
    source: "magnet:?xt=urn:btih:first",
    timeoutMs: 1_000,
  });

  assert.equal(operation.torrent, additions[0].torrent);
  assert.equal(operation.cancel(cancellation), true);
  assert.equal(operation.cancel(), false);
  await assert.rejects(operation.promise, (error) => error === cancellation);
  assert.deepEqual(destroyed, [operation.torrent]);

  additions[0].onReady(operation.torrent);
  await Promise.resolve();
  assert.deepEqual(destroyed, [operation.torrent]);
});

test("metadata timeout rejects and destroys the immediate torrent once", async () => {
  const { client } = createTorrentAddHarness();
  let destroyCount = 0;
  const operation = addTorrentWithCancellation({
    client,
    destroyTorrent: async () => {
      destroyCount += 1;
    },
    source: "magnet:?xt=urn:btih:timeout",
    timeoutMs: 5,
  });

  await assert.rejects(operation.promise, /metadata source timed out/i);
  assert.equal(destroyCount, 1);
  assert.equal(operation.cancel(), false);
  assert.equal(destroyCount, 1);
});

test("successful readiness resolves without destroying the torrent", async () => {
  const { additions, client } = createTorrentAddHarness();
  let destroyCount = 0;
  const operation = addTorrentWithCancellation({
    client,
    destroyTorrent: async () => {
      destroyCount += 1;
    },
    source: "magnet:?xt=urn:btih:ready",
    timeoutMs: 1_000,
  });

  additions[0].onReady(operation.torrent);

  assert.equal(await operation.promise, operation.torrent);
  assert.equal(operation.cancel(), false);
  assert.equal(destroyCount, 0);
});

test("a duplicate error followed synchronously by ready reuses the existing torrent", async () => {
  const { additions, client } = createTorrentAddHarness();
  const existingTorrent = new EventEmitter();
  let destroyCount = 0;
  const operation = addTorrentWithCancellation({
    client,
    destroyTorrent: async () => {
      destroyCount += 1;
    },
    source: "magnet:?xt=urn:btih:duplicate",
    timeoutMs: 1_000,
  });

  operation.torrent.emit("error", new Error("duplicate torrent"));
  additions[0].onReady(existingTorrent);

  assert.equal(await operation.promise, existingTorrent);
  await Promise.resolve();
  assert.equal(destroyCount, 0);
});

test("independent torrent starts do not wait for each other's metadata", async () => {
  const { additions, client } = createTorrentAddHarness();
  const destroyed = [];
  const first = addTorrentWithCancellation({
    client,
    destroyTorrent: async (torrent) => {
      destroyed.push(torrent);
    },
    source: "magnet:?xt=urn:btih:first",
    timeoutMs: 1_000,
  });
  const second = addTorrentWithCancellation({
    client,
    destroyTorrent: async (torrent) => {
      destroyed.push(torrent);
    },
    source: "magnet:?xt=urn:btih:second",
    timeoutMs: 1_000,
  });

  assert.deepEqual(
    additions.map((addition) => addition.source),
    [
      "magnet:?xt=urn:btih:first",
      "magnet:?xt=urn:btih:second",
    ],
  );

  first.cancel();
  second.cancel();
  await Promise.allSettled([first.promise, second.promise]);

  assert.equal(destroyed.length, 2);
});
