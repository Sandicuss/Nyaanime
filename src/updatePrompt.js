const AUTOMATIC_UPDATE_STATUSES = new Set([
  "available",
  "downloading",
  "downloaded",
]);

export function getAutomaticUpdatePromptKey(updateState) {
  const status = String(updateState?.status ?? "");
  const version = String(updateState?.version ?? "").trim();

  if (!version || !AUTOMATIC_UPDATE_STATUSES.has(status)) {
    return "";
  }

  return `${version}:${status}`;
}

export function shouldAutomaticallyOpenUpdateDialog({
  lastPromptKey,
  skippedVersion,
  updateState,
}) {
  const promptKey = getAutomaticUpdatePromptKey(updateState);

  if (!promptKey || promptKey === lastPromptKey) {
    return false;
  }

  return !(
    updateState.status === "available" &&
    skippedVersion === updateState.version
  );
}
