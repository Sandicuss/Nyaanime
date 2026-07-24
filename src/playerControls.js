function toFiniteNumber(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number) ? number : fallback;
}

export function clampMediaTime(time, duration) {
  const normalizedTime = Math.max(0, toFiniteNumber(time));
  const normalizedDuration = toFiniteNumber(duration);

  if (normalizedDuration <= 0) {
    return normalizedTime;
  }

  return Math.min(normalizedTime, normalizedDuration);
}

export function formatMediaTime(time) {
  const totalSeconds = Math.floor(Math.max(0, toFiniteNumber(time)));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return [
      hours,
      String(minutes).padStart(2, "0"),
      String(seconds).padStart(2, "0"),
    ].join(":");
  }

  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function getRelativeSeekTime(currentTime, offsetSeconds, duration) {
  return clampMediaTime(
    toFiniteNumber(currentTime) + toFiniteNumber(offsetSeconds),
    duration,
  );
}

export function getTimelinePreview({
  clientX,
  duration,
  left,
  width,
}) {
  const normalizedDuration = Math.max(0, toFiniteNumber(duration));
  const normalizedWidth = toFiniteNumber(width);

  if (normalizedWidth <= 0 || normalizedDuration <= 0) {
    return { percent: 0, time: 0 };
  }

  const pointerOffset = toFiniteNumber(clientX) - toFiniteNumber(left);
  const ratio = Math.min(1, Math.max(0, pointerOffset / normalizedWidth));

  return {
    percent: ratio * 100,
    time: ratio * normalizedDuration,
  };
}
