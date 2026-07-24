import { useEffect, useRef, useState } from "react";
import {
  getAutomaticUpdatePromptKey,
  shouldAutomaticallyOpenUpdateDialog,
} from "./updatePrompt.js";

const SKIPPED_UPDATE_KEY = "nyaanime-skipped-update-version";

function getButtonLabel(updateState) {
  switch (updateState?.status) {
    case "checking":
      return "Checking...";
    case "available":
      return `Update ${updateState.version ?? ""}`.trim();
    case "downloading":
      return `${Math.round(updateState.progressPercent ?? 0)}%`;
    case "downloaded":
      return "Restart to update";
    default:
      return "Updates";
  }
}

function UpdateManager({ busy = false }) {
  const lastAutomaticPromptKeyRef = useRef("");
  const [updateState, setUpdateState] = useState(null);
  const [dialogVisible, setDialogVisible] = useState(false);
  const [installError, setInstallError] = useState("");

  useEffect(() => {
    let canceled = false;

    function receiveUpdateState(state) {
      if (canceled) {
        return;
      }

      setUpdateState(state);
      const promptKey = getAutomaticUpdatePromptKey(state);

      if (
        shouldAutomaticallyOpenUpdateDialog({
          lastPromptKey: lastAutomaticPromptKeyRef.current,
          skippedVersion: localStorage.getItem(SKIPPED_UPDATE_KEY),
          updateState: state,
        })
      ) {
        setDialogVisible(true);
      }

      if (promptKey) {
        lastAutomaticPromptKeyRef.current = promptKey;
      }
    }

    const removeListener =
      window.myAPI?.onAppUpdateState?.(receiveUpdateState);

    window.myAPI
      ?.getAppUpdateState?.()
      .then(receiveUpdateState)
      .catch(() => {});

    return () => {
      canceled = true;
      removeListener?.();
    };
  }, []);

  async function handleOpenUpdates() {
    setInstallError("");
    setDialogVisible(true);

    if (
      !updateState ||
      ["idle", "current", "error"].includes(updateState.status)
    ) {
      localStorage.removeItem(SKIPPED_UPDATE_KEY);
      const state = await window.myAPI?.checkForAppUpdates?.({
        manual: true,
      });

      if (state) {
        setUpdateState(state);
      }
    }
  }

  async function handleDownloadUpdate() {
    setInstallError("");
    const state = await window.myAPI?.downloadAppUpdate?.();

    if (state) {
      setUpdateState(state);
    }
  }

  async function handleInstallUpdate() {
    setInstallError("");
    const result = await window.myAPI?.installAppUpdate?.();

    if (result?.error) {
      setInstallError(result.error);
    }
  }

  function handleSkipUpdate() {
    if (updateState?.version) {
      localStorage.setItem(SKIPPED_UPDATE_KEY, updateState.version);
    }

    setDialogVisible(false);
  }

  const status = updateState?.status ?? "idle";
  const currentVersion = updateState?.currentVersion ?? "0.1.0";
  const releaseNotes =
    updateState?.releaseNotes ||
    "This release contains fixes and improvements. See the GitHub release for full details.";

  return (
    <>
      <button
        type="button"
        className={`app-update-button update-status-${status}`}
        disabled={status === "checking"}
        onClick={handleOpenUpdates}
      >
        {getButtonLabel(updateState)}
      </button>

      {dialogVisible && (
        <div className="update-dialog-backdrop">
          <section
            className={`update-dialog update-dialog-status-${status}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="update-dialog-title"
          >
            <p className="eyebrow">NyaAnime updates</p>

            {status === "available" && (
              <>
                <div className="update-dialog-scroll-region" tabIndex="0">
                  <h2 id="update-dialog-title">
                    Version {updateState.version} is available
                  </h2>
                  <p className="update-version-copy">
                    You currently have version {currentVersion}. Review the
                    changes before choosing whether to download.
                  </p>
                  <div className="update-release-notes">
                    <strong>What&apos;s new</strong>
                    <p>{releaseNotes}</p>
                  </div>
                </div>
                <div className="update-dialog-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={handleDownloadUpdate}
                  >
                    Download update
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleSkipUpdate}
                  >
                    Skip this version
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setDialogVisible(false)}
                  >
                    Later
                  </button>
                </div>
              </>
            )}

            {status === "downloading" && (
              <>
                <h2 id="update-dialog-title">Downloading update</h2>
                <progress
                  max="100"
                  value={updateState.progressPercent ?? 0}
                />
                <p className="update-version-copy">
                  {Math.round(updateState.progressPercent ?? 0)}% complete. You
                  can keep using NyaAnime while it downloads.
                </p>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setDialogVisible(false)}
                >
                  Continue in background
                </button>
              </>
            )}

            {status === "downloaded" && (
              <>
                <h2 id="update-dialog-title">
                  Version {updateState.version} is ready
                </h2>
                <p className="update-version-copy">
                  Restart NyaAnime to finish installing the update.
                </p>
                {busy && (
                  <p className="update-warning">
                    Finish playback and active downloads before restarting.
                  </p>
                )}
                {installError && (
                  <p className="error-message">{installError}</p>
                )}
                <div className="update-dialog-actions">
                  <button
                    type="button"
                    className="primary-button"
                    disabled={busy}
                    onClick={handleInstallUpdate}
                  >
                    Install and restart
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setDialogVisible(false)}
                  >
                    Install later
                  </button>
                </div>
              </>
            )}

            {status === "checking" && (
              <>
                <h2 id="update-dialog-title">Checking for updates</h2>
                <div className="status-block compact-status">
                  <span className="spinner" aria-hidden="true" />
                  <p>Contacting GitHub Releases...</p>
                </div>
              </>
            )}

            {status === "current" && (
              <>
                <h2 id="update-dialog-title">You&apos;re up to date</h2>
                <p className="update-version-copy">
                  Version {currentVersion} is the latest available release.
                </p>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setDialogVisible(false)}
                >
                  Close
                </button>
              </>
            )}

            {status === "disabled" && (
              <>
                <h2 id="update-dialog-title">Development build</h2>
                <p className="update-version-copy">
                  Automatic updates are enabled in the installed application.
                </p>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setDialogVisible(false)}
                >
                  Close
                </button>
              </>
            )}

            {status === "error" && (
              <>
                <h2 id="update-dialog-title">Could not check for updates</h2>
                <p className="error-message">
                  {updateState.error || "The update service was unavailable."}
                </p>
                <div className="update-dialog-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleOpenUpdates}
                  >
                    Try again
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setDialogVisible(false)}
                  >
                    Close
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </>
  );
}

export default UpdateManager;
