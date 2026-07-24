function normalizeReleaseNotes(releaseNotes) {
  if (typeof releaseNotes === "string") {
    return releaseNotes.trim();
  }

  if (!Array.isArray(releaseNotes)) {
    return "";
  }

  return releaseNotes
    .flatMap((entry) => {
      if (typeof entry === "string") {
        return [entry.trim()];
      }

      if (!entry || typeof entry !== "object") {
        return [];
      }

      const note = String(entry.note ?? "").trim();
      const version = String(entry.version ?? "").trim();

      if (!note) {
        return [];
      }

      return [version ? `${version}\n${note}` : note];
    })
    .filter(Boolean)
    .join("\n\n");
}

function getUpdateErrorMessage(error) {
  const message = String(error?.message ?? error ?? "").trim();

  if (!message) {
    return "Could not check for updates.";
  }

  return message
    .replace(/https?:\/\/[^\s]+/gi, "the update service")
    .replace(/\s+/g, " ")
    .trim();
}

function shouldIgnoreRepeatedUpdateAvailability(
  currentState,
  announcedVersion,
) {
  const currentVersion = String(currentState?.version ?? "").trim();
  const nextVersion = String(announcedVersion ?? "").trim();

  return Boolean(
    currentVersion &&
      currentVersion === nextVersion &&
      ["available", "downloading", "downloaded"].includes(
        currentState?.status,
      ),
  );
}

function shouldStartUpdateCheck(currentState) {
  return !["checking", "downloading", "downloaded"].includes(
    currentState?.status,
  );
}

module.exports = {
  getUpdateErrorMessage,
  normalizeReleaseNotes,
  shouldIgnoreRepeatedUpdateAvailability,
  shouldStartUpdateCheck,
};
