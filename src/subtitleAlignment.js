function toFiniteNonNegativeNumber(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function getSubtitleSegmentStart(timeSeconds, segmentDuration) {
  const duration = toFiniteNonNegativeNumber(segmentDuration);
  const time = toFiniteNonNegativeNumber(timeSeconds);

  if (duration <= 0) {
    return 0;
  }

  return Math.floor(time / duration) * duration;
}

// A subtitle extraction can finish after the viewer has already sought again.
// This coordinator makes ownership explicit: only the newest alignment may
// unlock playback or clear the blocking state.
export function createSubtitleAlignmentCoordinator() {
  let activeAlignment = null;
  let sequence = 0;

  function inspect(
    alignment,
    { generation, segmentStart, seeking = false } = {},
  ) {
    if (
      !alignment ||
      !activeAlignment ||
      alignment.id !== activeAlignment.id ||
      alignment.generation !== generation
    ) {
      return "stale";
    }

    if (seeking) {
      return "seeking";
    }

    if (alignment.segmentStart !== segmentStart) {
      return "retargeted";
    }

    return "current";
  }

  return {
    begin({ generation, segmentStart, shouldResume = false }) {
      activeAlignment = Object.freeze({
        generation,
        id: ++sequence,
        segmentStart,
        shouldResume: Boolean(shouldResume),
      });

      return activeAlignment;
    },

    finish(alignment, context) {
      const status = inspect(alignment, context);

      if (status === "current") {
        activeAlignment = null;
      }

      return status;
    },

    getActive() {
      return activeAlignment;
    },

    inspect,

    invalidate() {
      sequence += 1;
      activeAlignment = null;
    },

    isBlocking() {
      return activeAlignment !== null;
    },
  };
}
