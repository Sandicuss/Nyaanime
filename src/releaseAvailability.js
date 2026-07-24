export function getVerifiedLiveCount(liveStats, field) {
  if (!liveStats?.ok) {
    return null;
  }

  const count = Number(liveStats[field]);

  return Number.isFinite(count) && count >= 0 ? Math.floor(count) : null;
}

export function getLiveAvailabilityLabel(liveStats, field) {
  const liveCount = getVerifiedLiveCount(liveStats, field);

  if (liveCount !== null) {
    return liveCount;
  }

  if (!liveStats) {
    return "Checking";
  }

  return liveStats.retrying ? "Retrying" : "Unverified";
}

export function getLiveSeederSortValue(liveStats) {
  return getVerifiedLiveCount(liveStats, "liveSeeders") ?? -1;
}
