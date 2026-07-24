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

export function getSubtitleSelectionAfterScan({
  currentId = "",
  preferredId = "",
  selectionTouched = false,
  subtitles = [],
}) {
  const normalizedCurrentId =
    typeof currentId === "string" ? currentId : "";
  const currentSelectionStillExists = Boolean(
    normalizedCurrentId &&
      subtitles.some(
        (subtitle) =>
          subtitle?.supported && subtitle.id === normalizedCurrentId,
      ),
  );

  if (
    currentSelectionStillExists ||
    (selectionTouched && normalizedCurrentId === "")
  ) {
    return normalizedCurrentId;
  }

  return typeof preferredId === "string" ? preferredId : "";
}

export function getSubtitlePrefetchSegmentStarts({
  bufferedEnd,
  currentTime,
  mediaDuration,
  segmentDuration,
  segmentCount = 3,
}) {
  const bufferEnd = Number(bufferedEnd);
  const duration = Number(segmentDuration);
  const time = Number(currentTime);
  const count = Math.max(0, Math.floor(Number(segmentCount)));
  const totalDuration = Number(mediaDuration);
  const hasKnownDuration =
    Number.isFinite(totalDuration) && totalDuration > 0;

  if (
    !Number.isFinite(bufferEnd) ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !Number.isFinite(time) ||
    time < 0 ||
    !Number.isFinite(count) ||
    count <= 0
  ) {
    return [];
  }

  const currentSegmentStart = getSubtitleSegmentStart(time, duration);
  const segmentStarts = [];

  for (let offset = 0; offset < count; offset += 1) {
    const segmentStart = currentSegmentStart + offset * duration;

    if (hasKnownDuration && segmentStart >= totalDuration) {
      break;
    }

    const segmentEnd = hasKnownDuration
      ? Math.min(totalDuration, segmentStart + duration)
      : segmentStart + duration;

    if (segmentEnd <= bufferEnd) {
      segmentStarts.push(segmentStart);
    }
  }

  return segmentStarts;
}

export function getSubtitlePrefetchBufferedEnd({
  browserBufferedEnd,
  currentTime,
  fileComplete,
  mediaDuration,
  segmentCount = 3,
  segmentDuration,
}) {
  if (!fileComplete) {
    return Number(browserBufferedEnd);
  }

  const duration = Number(segmentDuration);
  const count = Math.max(0, Math.floor(Number(segmentCount)));

  if (!Number.isFinite(duration) || duration <= 0 || count <= 0) {
    return Number(browserBufferedEnd);
  }

  const currentSegmentStart = getSubtitleSegmentStart(
    currentTime,
    duration,
  );
  const desiredEnd = currentSegmentStart + duration * count;
  const totalDuration = Number(mediaDuration);

  return Number.isFinite(totalDuration) && totalDuration > 0
    ? Math.min(totalDuration, desiredEnd)
    : desiredEnd;
}

export function shouldResumeAfterSubtitleAlignment({
  completionStatus,
  viewerIntendsPlayback,
}) {
  return completionStatus === "current" && Boolean(viewerIntendsPlayback);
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
