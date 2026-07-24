function normalizeInfoHash(value) {
  const normalizedValue = String(value ?? "").trim().toLowerCase();

  if (/^[a-f0-9]{40}$/.test(normalizedValue)) {
    return normalizedValue;
  }

  if (!/^[a-z2-7]{32}$/.test(normalizedValue)) {
    return null;
  }

  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bufferedBits = 0;
  let bufferedValue = 0;
  let hexadecimalHash = "";

  for (const character of normalizedValue) {
    bufferedValue =
      (bufferedValue << 5) | alphabet.indexOf(character);
    bufferedBits += 5;

    while (bufferedBits >= 8) {
      bufferedBits -= 8;
      hexadecimalHash += ((bufferedValue >> bufferedBits) & 0xff)
        .toString(16)
        .padStart(2, "0");
      bufferedValue &= (1 << bufferedBits) - 1;
    }
  }

  return /^[a-f0-9]{40}$/.test(hexadecimalHash)
    ? hexadecimalHash
    : null;
}

function getOptionalAvailability(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const count = Number(value);

  return Number.isFinite(count) && count >= 0 ? Math.floor(count) : null;
}

export function getReleaseInfoHash(release) {
  for (const value of [
    release?.info_hash,
    release?.infoHash,
    release?.btih,
  ]) {
    const infoHash = normalizeInfoHash(value);

    if (infoHash) {
      return infoHash;
    }
  }

  const magnet = release?.magnet_uri ?? release?.magnet;

  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return null;
  }

  const query = magnet.slice(magnet.indexOf("?") + 1);
  const exactTopics = new URLSearchParams(query).getAll("xt");

  for (const exactTopic of exactTopics) {
    const infoHash = normalizeInfoHash(
      exactTopic.replace(/^urn:btih:/i, ""),
    );

    if (infoHash) {
      return infoHash;
    }
  }

  return null;
}

export function applyNyaaAvailability(releases, nyaaReleases) {
  const nyaaReleaseByInfoHash = new Map();

  for (const release of Array.isArray(nyaaReleases) ? nyaaReleases : []) {
    const infoHash = getReleaseInfoHash(release);

    if (infoHash) {
      nyaaReleaseByInfoHash.set(infoHash, release);
    }
  }

  return (Array.isArray(releases) ? releases : []).map((release) => {
    const infoHash = getReleaseInfoHash(release);
    const nyaaRelease = infoHash
      ? nyaaReleaseByInfoHash.get(infoHash)
      : null;

    if (!nyaaRelease) {
      return release;
    }

    const nyaaSeeders = getOptionalAvailability(nyaaRelease.seeders);
    const nyaaLeechers = getOptionalAvailability(nyaaRelease.leechers);

    if (nyaaSeeders === null && nyaaLeechers === null) {
      return release;
    }

    return {
      ...release,
      availabilitySource: "nyaa",
      leechers: nyaaLeechers ?? release.leechers,
      seeders: nyaaSeeders ?? release.seeders,
    };
  });
}

export function getReportedAvailability(release, field) {
  const count = Number(release?.[field]);

  return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
}

export function getReportedSeederSortValue(release) {
  return getReportedAvailability(release, "seeders");
}

export function compareReleaseSeeders(firstRelease, secondRelease) {
  return (
    getReportedSeederSortValue(secondRelease) -
    getReportedSeederSortValue(firstRelease)
  );
}
