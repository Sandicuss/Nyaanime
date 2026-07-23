import { useEffect, useRef, useState } from "react";
import {
  createSubtitleAlignmentCoordinator,
  getSubtitleSegmentStart,
} from "./subtitleAlignment.js";

function formatBytes(bytes) {
  const number = Number(bytes);

  if (!Number.isFinite(number) || number <= 0) {
    return "Unknown size";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  const unitIndex = Math.floor(Math.log(number) / Math.log(1024));
  const size = number / 1024 ** unitIndex;

  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

function getBufferedSecondsAhead(video) {
  const currentTime = video.currentTime;

  for (let index = 0; index < video.buffered.length; index += 1) {
    const start = video.buffered.start(index);
    const end = video.buffered.end(index);

    if (currentTime >= start && currentTime <= end) {
      return Math.max(0, end - currentTime);
    }
  }

  return 0;
}

function getPreferredSubtitle(subtitles) {
  const supportedSubtitles = (subtitles ?? []).filter(
    (subtitle) => subtitle.supported,
  );

  return (
    supportedSubtitles.find((subtitle) => subtitle.preferred) ??
    supportedSubtitles[0] ??
    null
  );
}

function WatchPage({ anime, episode, fileIndex, release, onBack }) {
  const animeTitle = anime.title.english || anime.title.romaji;
  const entryTitle = episode?.title?.en || episode?.nameTvdb || "Untitled";
  const episodeNumber = String(episode?.episode ?? "");
  const entryLabel = /^\d+$/.test(episodeNumber)
    ? `Episode ${episodeNumber}`
    : `${episode?.type ?? "Entry"} ${episodeNumber}`;
  const episodeTitle = `${entryTitle} - ${entryLabel}`;
  const videoRef = useRef(null);
  const embeddedTextTrackRef = useRef(null);
  const loadedSubtitleCuesRef = useRef(new Set());
  const loadedSubtitleSegmentsRef = useRef(new Set());
  const subtitleRequestsRef = useRef(new Map());
  const subtitleGenerationRef = useRef(0);
  const backgroundSubtitleRequestRef = useRef(false);
  const seekInProgressRef = useRef(false);
  const resumeAfterSeekRef = useRef(false);
  const beginEmbeddedSubtitleAlignmentRef = useRef(null);
  const completeEmbeddedSubtitleAlignmentRef = useRef(null);
  const autoplayPendingRef = useRef(true);
  const subtitleSelectionTouchedRef = useRef(false);
  const watchPreparationRef = useRef(null);
  const [subtitleAlignmentCoordinator] = useState(
    createSubtitleAlignmentCoordinator,
  );

  const [preparing, setPreparing] = useState(true);
  const [error, setError] = useState(null);
  const [watchSession, setWatchSession] = useState(null);
  const [selectedVideoFile, setSelectedVideoFile] = useState(null);
  const [selectedSubtitleId, setSelectedSubtitleId] = useState("");
  const [embeddedSubtitleLoading, setEmbeddedSubtitleLoading] = useState(false);
  const [embeddedSubtitleError, setEmbeddedSubtitleError] = useState(null);
  const [subtitleColor, setSubtitleColor] = useState("white");
  const [subtitleSize, setSubtitleSize] = useState("medium");
  const [subtitlePosition, setSubtitlePosition] = useState(94);
  const [subtitleBackground, setSubtitleBackground] = useState("none");
  const [subtitleShadow, setSubtitleShadow] = useState(true);
  const [subtitleTrackReady, setSubtitleTrackReady] = useState(false);
  const [subtitleBuffering, setSubtitleBuffering] = useState(false);
  const [videoDuration, setVideoDuration] = useState(0);
  const [watchFileComplete, setWatchFileComplete] = useState(false);
  const [saveFileLoading, setSaveFileLoading] = useState(false);
  const [savedFilePath, setSavedFilePath] = useState("");
  const [saveFileError, setSaveFileError] = useState("");
  const [allowPlaybackWithoutSubtitles, setAllowPlaybackWithoutSubtitles] =
    useState(false);
  const [videoSourceStarted, setVideoSourceStarted] = useState(false);
  const [playerState, setPlayerState] = useState("loading");
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let canceled = false;
    let preparation = null;

    async function prepareWatch() {
      setPreparing(true);
      setError(null);
      setWatchSession(null);
      setSelectedVideoFile(null);
      setSelectedSubtitleId("");
      setSubtitleTrackReady(false);
      setSubtitleBuffering(false);
      setVideoDuration(0);
      setWatchFileComplete(false);
      setSaveFileLoading(false);
      setSavedFilePath("");
      setSaveFileError("");
      setAllowPlaybackWithoutSubtitles(false);
      setVideoSourceStarted(false);
      setPlayerState("loading");
      autoplayPendingRef.current = true;
      subtitleSelectionTouchedRef.current = false;

      if (!release?.magnet_uri) {
        setError("This release does not have a magnet link.");
        setPreparing(false);
        return;
      }

      try {
        const preparationKey = `${release.magnet_uri}:${fileIndex ?? "auto"}:${retryCount}`;

        preparation = watchPreparationRef.current;

        if (!preparation || preparation.key !== preparationKey) {
          preparation = {
            adopted: false,
            consumers: 0,
            key: preparationKey,
            promise: window.myAPI.startWatchSession(
              release.magnet_uri,
              fileIndex,
            ),
          };
          watchPreparationRef.current = preparation;
        }

        preparation.consumers += 1;
        const session = await preparation.promise;

        if (canceled) {
          return;
        }

        if (session.error) {
          setError(session.error);
          return;
        }

        preparation.adopted = true;

        setSelectedVideoFile({
          length: session.fileSize,
          name: session.fileName,
        });
        setWatchFileComplete(session.fileComplete ?? false);

        const firstSubtitle = getPreferredSubtitle(session.subtitles);

        setSelectedSubtitleId(firstSubtitle?.id ?? "");
        setVideoSourceStarted(
          Boolean(firstSubtitle && firstSubtitle.source !== "embedded"),
        );
        setWatchSession(session);
      } catch (requestError) {
        if (!canceled) {
          setError(requestError.message || "Could not prepare this video.");
        }
      } finally {
        if (!canceled) {
          setPreparing(false);
        }
      }
    }

    prepareWatch();

    return () => {
      canceled = true;

      if (preparation) {
        preparation.consumers = Math.max(0, preparation.consumers - 1);
        preparation.promise
          .then((session) => {
            if (
              preparation.consumers === 0 &&
              !preparation.adopted &&
              session?.sessionId
            ) {
              window.myAPI.stopWatchSession(session.sessionId).catch(() => {});
            }
          })
          .catch(() => {});
      }
    };
  }, [fileIndex, release?.magnet_uri, retryCount]);

  useEffect(() => {
    const sessionId = watchSession?.sessionId;

    return () => {
      if (sessionId) {
        window.myAPI.stopWatchSession(sessionId).catch((cleanupError) => {
          console.error("Could not stop watch session:", cleanupError);
        });
      }
    };
  }, [watchSession?.sessionId]);

  useEffect(() => {
    if (!window.myAPI?.onWatchFileProgress) {
      return undefined;
    }

    return window.myAPI.onWatchFileProgress((progress) => {
      if (progress.sessionId === watchSession?.sessionId) {
        setWatchFileComplete(progress.complete);
      }
    });
  }, [watchSession?.sessionId]);

  useEffect(() => {
    const sessionId = watchSession?.sessionId;

    if (!sessionId || watchSession.embeddedSubtitleStatus === "ready") {
      return undefined;
    }

    let canceled = false;

    async function loadEmbeddedSubtitles() {
      try {
        setEmbeddedSubtitleLoading(true);
        setEmbeddedSubtitleError(null);

        const updatedSession =
          await window.myAPI.extractEmbeddedSubtitles(sessionId);

        if (canceled) {
          return;
        }

        if (updatedSession.error) {
          setEmbeddedSubtitleError(updatedSession.error);
          return;
        }

        setWatchSession(updatedSession);
        setSelectedSubtitleId((currentId) => {
          if (
            subtitleSelectionTouchedRef.current &&
            (updatedSession.subtitles ?? []).some(
              (subtitle) => subtitle.id === currentId && subtitle.supported,
            )
          ) {
            return currentId;
          }

          const firstSubtitle = getPreferredSubtitle(updatedSession.subtitles);

          return firstSubtitle?.id ?? "";
        });
      } catch (requestError) {
        if (!canceled) {
          setEmbeddedSubtitleError(
            requestError.message || "Could not load embedded subtitles.",
          );
        }
      } finally {
        if (!canceled) {
          setEmbeddedSubtitleLoading(false);
        }
      }
    }

    loadEmbeddedSubtitles();

    return () => {
      canceled = true;
    };
  }, [watchSession?.sessionId, watchSession?.embeddedSubtitleStatus]);

  const subtitleOptions = (watchSession?.subtitles ?? []).filter(
    (subtitle) => subtitle.supported,
  );
  const selectedSubtitle = subtitleOptions.find(
    (subtitle) => subtitle.id === selectedSubtitleId,
  );
  const subtitleSearchComplete =
    watchSession?.embeddedSubtitleStatus === "ready";
  const subtitleUnavailable = Boolean(
    watchSession &&
      subtitleOptions.length === 0 &&
      !embeddedSubtitleLoading &&
      (subtitleSearchComplete || embeddedSubtitleError),
  );
  const playbackUnlocked = Boolean(
    watchSession &&
      (subtitleOptions.length > 0 || allowPlaybackWithoutSubtitles),
  );
  const videoSourceReady = Boolean(
    watchSession?.streamUrl && videoSourceStarted,
  );
  const videoClassName = [
    "watch-video",
    `subtitle-color-${subtitleColor}`,
    `subtitle-size-${subtitleSize}`,
    `subtitle-background-${subtitleBackground}`,
    subtitleShadow ? "subtitle-shadow-on" : "subtitle-shadow-off",
  ].join(" ");

  function addEmbeddedSubtitleCues(cues, generation) {
    const textTrack = embeddedTextTrackRef.current;

    if (!textTrack || generation !== subtitleGenerationRef.current) {
      return;
    }

    for (const cueData of cues) {
      const cueKey = [
        cueData.startTime.toFixed(3),
        cueData.endTime.toFixed(3),
        cueData.text,
      ].join(":");

      if (loadedSubtitleCuesRef.current.has(cueKey)) {
        continue;
      }

      const cue = new window.VTTCue(
        cueData.startTime,
        cueData.endTime,
        cueData.text,
      );

      cue.align = "center";
      cue.line = subtitlePosition;
      cue.position = 50;
      cue.snapToLines = false;
      textTrack.addCue(cue);
      loadedSubtitleCuesRef.current.add(cueKey);
    }
  }

  async function requestEmbeddedSubtitleSegment(
    timeSeconds,
    { priority = "foreground" } = {},
  ) {
    if (
      !watchSession?.sessionId ||
      selectedSubtitle?.source !== "embedded"
    ) {
      return { ready: false, stale: true };
    }

    const segmentDuration = watchSession.subtitleSegmentDuration ?? 20;
    const segmentStart = getSubtitleSegmentStart(
      timeSeconds,
      segmentDuration,
    );
    const segmentKey = `${selectedSubtitle.id}:${segmentStart}`;
    const generation = subtitleGenerationRef.current;

    if (loadedSubtitleSegmentsRef.current.has(segmentKey)) {
      return { ready: true };
    }

    const existingRequest = subtitleRequestsRef.current.get(segmentKey);

    if (
      existingRequest &&
      (priority === "background" || existingRequest.priority === "foreground")
    ) {
      return existingRequest.promise;
    }

    let requestPromise;

    requestPromise = (async () => {
      try {
        const segment = await window.myAPI.getWatchSubtitleSegment(
          watchSession.sessionId,
          selectedSubtitle.index,
          segmentStart,
          priority,
        );

        if (generation !== subtitleGenerationRef.current) {
          return { ready: false, stale: true };
        }

        if (segment.error) {
          return {
            canceled: Boolean(segment.canceled),
            error: segment.canceled ? null : segment.error,
            ready: false,
          };
        }

        addEmbeddedSubtitleCues(segment.cues ?? [], generation);
        loadedSubtitleSegmentsRef.current.add(
          `${selectedSubtitle.id}:${segment.segmentStart}`,
        );

        return { ready: true };
      } catch (requestError) {
        return {
          error: requestError.message || "Could not prepare subtitles here.",
          ready: false,
        };
      } finally {
        const currentRequest = subtitleRequestsRef.current.get(segmentKey);

        if (currentRequest?.promise === requestPromise) {
          subtitleRequestsRef.current.delete(segmentKey);
        }
      }
    })();

    subtitleRequestsRef.current.set(segmentKey, {
      priority,
      promise: requestPromise,
    });

    return requestPromise;
  }

  function beginEmbeddedSubtitleAlignment(
    timeSeconds,
    { shouldResume = false } = {},
  ) {
    const video = videoRef.current;
    const segmentDuration = watchSession?.subtitleSegmentDuration ?? 20;
    const alignment = subtitleAlignmentCoordinator.begin({
      generation: subtitleGenerationRef.current,
      segmentStart: getSubtitleSegmentStart(timeSeconds, segmentDuration),
      shouldResume,
    });

    video?.pause();
    setEmbeddedSubtitleError(null);
    setSubtitleTrackReady(false);
    setSubtitleBuffering(true);

    if (watchSession?.sessionId) {
      window.myAPI.cancelWatchSubtitlePrefetch(watchSession.sessionId);
    }

    return alignment;
  }

  async function completeEmbeddedSubtitleAlignment(alignment, timeSeconds) {
    const result = await requestEmbeddedSubtitleSegment(timeSeconds, {
      priority: "foreground",
    });
    const video = videoRef.current;
    const segmentDuration = watchSession?.subtitleSegmentDuration ?? 20;
    const currentSegmentStart = getSubtitleSegmentStart(
      video?.currentTime ?? timeSeconds,
      segmentDuration,
    );
    const completionStatus = subtitleAlignmentCoordinator.finish(alignment, {
      generation: subtitleGenerationRef.current,
      seeking: Boolean(video?.seeking),
      segmentStart: currentSegmentStart,
    });

    if (completionStatus === "retargeted" && video && !video.seeking) {
      const replacementAlignment = beginEmbeddedSubtitleAlignment(
        video.currentTime,
        { shouldResume: alignment.shouldResume },
      );

      return completeEmbeddedSubtitleAlignment(
        replacementAlignment,
        video.currentTime,
      );
    }

    if (completionStatus !== "current") {
      return false;
    }

    seekInProgressRef.current = false;
    resumeAfterSeekRef.current = false;
    setSubtitleBuffering(false);

    if (!result.ready) {
      setSubtitleTrackReady(false);
      setVideoSourceStarted(true);
      setPlayerState("ready");

      if (result.error) {
        setEmbeddedSubtitleError(result.error);
      }

      return false;
    }

    setEmbeddedSubtitleError(null);
    setPlayerState("ready");
    setSubtitleTrackReady(true);
    setVideoSourceStarted(true);

    if (alignment.shouldResume && video) {
      video.play().catch(() => {
        setPlayerState("ready");
      });
    }

    return true;
  }

  useEffect(() => {
    beginEmbeddedSubtitleAlignmentRef.current =
      beginEmbeddedSubtitleAlignment;
    completeEmbeddedSubtitleAlignmentRef.current =
      completeEmbeddedSubtitleAlignment;
  });

  useEffect(() => {
    const video = videoRef.current;

    subtitleAlignmentCoordinator.invalidate();
    subtitleGenerationRef.current += 1;
    loadedSubtitleCuesRef.current.clear();
    loadedSubtitleSegmentsRef.current.clear();
    subtitleRequestsRef.current.clear();
    backgroundSubtitleRequestRef.current = false;
    seekInProgressRef.current = false;
    resumeAfterSeekRef.current = false;

    if (embeddedTextTrackRef.current) {
      embeddedTextTrackRef.current.mode = "disabled";
      embeddedTextTrackRef.current = null;
    }

    if (!selectedSubtitle) {
      return undefined;
    }

    if (selectedSubtitle.source !== "embedded" || !video) {
      return undefined;
    }

    const textTrack = video.addTextTrack(
      "subtitles",
      selectedSubtitle.name,
      "und",
    );

    textTrack.mode = "showing";
    embeddedTextTrackRef.current = textTrack;
    const alignment = beginEmbeddedSubtitleAlignmentRef.current(
      video.currentTime,
      {
        shouldResume: !video.paused,
      },
    );
    completeEmbeddedSubtitleAlignmentRef.current(
      alignment,
      video.currentTime,
    );

    return () => {
      textTrack.mode = "disabled";
      subtitleAlignmentCoordinator.invalidate();
    };
  }, [
    selectedSubtitle,
    subtitlePosition,
    subtitleAlignmentCoordinator,
    watchSession?.streamUrl,
  ]);

  function handleTimeUpdate() {
    const video = videoRef.current;

    if (
      !video ||
      selectedSubtitle?.source !== "embedded" ||
      subtitleAlignmentCoordinator.isBlocking()
    ) {
      return;
    }

    const segmentDuration = watchSession?.subtitleSegmentDuration ?? 20;
    const currentSegmentStart =
      Math.floor(video.currentTime / segmentDuration) * segmentDuration;
    const bufferedSecondsAhead = getBufferedSecondsAhead(video);

    if (video.currentTime - currentSegmentStart >= segmentDuration / 2) {
      requestEmbeddedSubtitleSegment(currentSegmentStart + segmentDuration, {
        priority: "background",
      });
    }

    if (bufferedSecondsAhead < 12) {
      if (backgroundSubtitleRequestRef.current) {
        window.myAPI.cancelWatchSubtitlePrefetch(watchSession.sessionId);
      }

      return;
    }

    const duration =
      videoDuration || watchSession?.mediaDuration || video.duration;

    if (
      bufferedSecondsAhead < 35 ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      backgroundSubtitleRequestRef.current ||
      subtitleRequestsRef.current.size > 0
    ) {
      return;
    }

    let backgroundStart = null;

    for (let start = 0; start < duration; start += segmentDuration) {
      const segmentKey = `${selectedSubtitle.id}:${start}`;

      if (!loadedSubtitleSegmentsRef.current.has(segmentKey)) {
        backgroundStart = start;
        break;
      }
    }

    if (backgroundStart === null) {
      return;
    }

    backgroundSubtitleRequestRef.current = true;
    requestEmbeddedSubtitleSegment(backgroundStart, {
      priority: "background",
    }).finally(() => {
      backgroundSubtitleRequestRef.current = false;
    });
  }

  function handleSeeking() {
    const video = videoRef.current;

    if (!video || selectedSubtitle?.source !== "embedded") {
      return;
    }

    if (!seekInProgressRef.current) {
      resumeAfterSeekRef.current = !video.paused;
      seekInProgressRef.current = true;
    }

    beginEmbeddedSubtitleAlignment(video.currentTime, {
      shouldResume: resumeAfterSeekRef.current,
    });
  }

  async function handleSeeked() {
    const video = videoRef.current;

    if (!video || selectedSubtitle?.source !== "embedded") {
      return;
    }

    const segmentDuration = watchSession?.subtitleSegmentDuration ?? 20;
    const segmentStart = getSubtitleSegmentStart(
      video.currentTime,
      segmentDuration,
    );
    let alignment = subtitleAlignmentCoordinator.getActive();

    if (
      !alignment ||
      alignment.generation !== subtitleGenerationRef.current ||
      alignment.segmentStart !== segmentStart
    ) {
      alignment = beginEmbeddedSubtitleAlignment(video.currentTime, {
        shouldResume: resumeAfterSeekRef.current,
      });
    }

    await completeEmbeddedSubtitleAlignment(alignment, video.currentTime);
  }

  function handlePlaybackStarted(event) {
    if (subtitleAlignmentCoordinator.isBlocking()) {
      event.currentTarget.pause();
      return;
    }

    setPlayerState("ready");
  }

  useEffect(() => {
    const video = videoRef.current;

    if (
      !video ||
      !playbackUnlocked ||
      (selectedSubtitle && !subtitleTrackReady) ||
      subtitleAlignmentCoordinator.isBlocking() ||
      !autoplayPendingRef.current
    ) {
      return;
    }

    autoplayPendingRef.current = false;
    video.play().catch(() => {
      setPlayerState("ready");
    });
  }, [
    playbackUnlocked,
    selectedSubtitle,
    subtitleAlignmentCoordinator,
    subtitleTrackReady,
    watchSession?.streamUrl,
  ]);

  function handleBack() {
    onBack();
  }

  async function handleSaveFile() {
    if (!watchSession?.sessionId) {
      return;
    }

    try {
      setSaveFileLoading(true);
      setSaveFileError("");
      const result = await window.myAPI.saveWatchFile(
        watchSession.sessionId,
      );

      if (result.canceled) {
        return;
      }

      if (result.error) {
        setSaveFileError(result.error);
        return;
      }

      setSavedFilePath(result.filePath);
    } catch (saveError) {
      setSaveFileError(saveError.message || "Could not save this video.");
    } finally {
      setSaveFileLoading(false);
    }
  }

  async function handleRetry() {
    if (watchSession?.sessionId) {
      await window.myAPI.stopWatchSession(watchSession.sessionId);
    }

    setWatchSession(null);
    setRetryCount((currentCount) => currentCount + 1);
  }

  return (
    <main className="watch-page">
      <header className="watch-header">
        <button type="button" className="back-button" onClick={handleBack}>
          Back
        </button>

        <div>
          <p className="eyebrow">{animeTitle}</p>
          <h1>{episodeTitle}</h1>
          <p className="watch-release-name">{release.title}</p>
        </div>
      </header>

      <section className="player-shell">
        {watchSession?.streamUrl && (
          <video
            className={videoClassName}
            controls
            crossOrigin="anonymous"
            onCanPlay={() => setPlayerState("ready")}
            onLoadedMetadata={(event) => {
              const duration = event.currentTarget.duration;

              if (Number.isFinite(duration) && duration > 0) {
                setVideoDuration(duration);
              }
            }}
            onError={() => {
              setError("This video could not be played in the built-in player.");
              setPlayerState("error");
            }}
            onLoadStart={() => setPlayerState("loading")}
            onPlay={handlePlaybackStarted}
            onPlaying={handlePlaybackStarted}
            onSeeked={handleSeeked}
            onSeeking={handleSeeking}
            onTimeUpdate={handleTimeUpdate}
            onWaiting={() => {
              setPlayerState("buffering");

              if (watchSession?.sessionId) {
                window.myAPI.cancelWatchSubtitlePrefetch(
                  watchSession.sessionId,
                );
              }
            }}
            playsInline
            poster={anime.coverImage.large}
            preload="auto"
            ref={videoRef}
            src={videoSourceReady ? watchSession.streamUrl : undefined}
          >
            {selectedSubtitle && selectedSubtitle.source !== "embedded" && (
              <track
                key={`${selectedSubtitle.id}-${subtitlePosition}`}
                default
                kind="subtitles"
                label={selectedSubtitle.name}
                onLoad={(event) => {
                  event.currentTarget.track.mode = "showing";
                  setSubtitleTrackReady(true);
                }}
                src={`${selectedSubtitle.url}?line=${subtitlePosition}`}
                srcLang="und"
              />
            )}
          </video>
        )}

        {!playbackUnlocked && !error && !subtitleUnavailable && (
          <div className="player-loading">
            <span className="spinner" aria-hidden="true" />
            <strong>
              {preparing ? "Preparing video..." : "Preparing subtitles..."}
            </strong>
            <span>Playback will begin when subtitles are ready.</span>
          </div>
        )}

        {playbackUnlocked &&
          (playerState === "loading" ||
            playerState === "buffering" ||
            subtitleBuffering) &&
          !error && (
            <div className="player-loading">
              <span className="spinner" aria-hidden="true" />
              <strong>
                {subtitleBuffering
                  ? "Preparing subtitles here..."
                  : playerState === "buffering"
                    ? "Buffering..."
                    : "Opening stream..."}
              </strong>
              <span>
                {subtitleBuffering
                  ? "Video and captions are being aligned at this position."
                  : "The next playable pieces are being requested."}
              </span>
            </div>
          )}

        {subtitleUnavailable && !allowPlaybackWithoutSubtitles && !error && (
          <div className="player-error">
            <strong>No usable subtitles were found</strong>
            <span>
              {embeddedSubtitleError ||
                "This release does not contain a supported subtitle track."}
            </span>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setAllowPlaybackWithoutSubtitles(true);
                setSubtitleTrackReady(true);
                setVideoSourceStarted(true);
              }}
            >
              Play without subtitles
            </button>
          </div>
        )}

        {error && (
          <div className="player-error">
            <strong>Playback could not start</strong>
            <span>{error}</span>
            <button type="button" className="secondary-button" onClick={handleRetry}>
              Try again
            </button>
          </div>
        )}
      </section>

      <section className="watch-toolbar">
        <div className="playing-file">
          <span>Now playing</span>
          <strong>{selectedVideoFile?.name ?? "Preparing file..."}</strong>
          {selectedVideoFile && <small>{formatBytes(selectedVideoFile.length)}</small>}

          {watchFileComplete && (
            <div className="watch-save-file">
              <button
                type="button"
                className="secondary-button"
                disabled={saveFileLoading || Boolean(savedFilePath)}
                onClick={handleSaveFile}
              >
                {savedFilePath
                  ? "File saved"
                  : saveFileLoading
                    ? "Saving..."
                    : "Save file"}
              </button>

              {savedFilePath && <small>Saved to {savedFilePath}</small>}
              {saveFileError && <small className="subtitle-error">{saveFileError}</small>}
            </div>
          )}
        </div>

        <div className="subtitle-controls">
          <label htmlFor="subtitle-track">Subtitles</label>
          <select
            id="subtitle-track"
            disabled={
              !watchSession ||
              (embeddedSubtitleLoading && subtitleOptions.length === 0)
            }
            value={selectedSubtitleId}
            onChange={(event) => {
              const nextSubtitle = subtitleOptions.find(
                (subtitle) => subtitle.id === event.target.value,
              );

              subtitleSelectionTouchedRef.current = true;
              subtitleAlignmentCoordinator.invalidate();
              setEmbeddedSubtitleError(null);
              setSelectedSubtitleId(event.target.value);
              setSubtitleBuffering(false);
              setSubtitleTrackReady(event.target.value === "");

              if (!nextSubtitle || nextSubtitle.source !== "embedded") {
                setVideoSourceStarted(true);
              }
            }}
          >
            <option value="">Off</option>
            {subtitleOptions.map((subtitle) => (
              <option key={subtitle.id} value={subtitle.id}>
                {subtitle.name}{subtitle.preferred ? " (Recommended)" : ""}
              </option>
            ))}
          </select>

          {embeddedSubtitleLoading && (
            <span className="subtitle-status">
              <span className="spinner small-spinner" aria-hidden="true" />
              Preparing subtitles before playback...
            </span>
          )}

          {!embeddedSubtitleLoading &&
            subtitleSearchComplete &&
            subtitleOptions.length === 0 && (
              <span className="subtitle-status">No subtitles found.</span>
            )}

          {embeddedSubtitleError && (
            <span className="subtitle-error">{embeddedSubtitleError}</span>
          )}
        </div>
      </section>

      {selectedSubtitle && (
        <details className="subtitle-appearance">
          <summary>Subtitle appearance</summary>

          <div className="appearance-controls">
            <fieldset>
              <legend>Color</legend>
              <div className="color-options">
                {["white", "yellow", "cyan"].map((color) => (
                  <button
                    type="button"
                    className={`color-swatch color-swatch-${color}`}
                    aria-label={`${color} subtitles`}
                    aria-pressed={subtitleColor === color}
                    key={color}
                    onClick={() => setSubtitleColor(color)}
                    title={`${color} subtitles`}
                  />
                ))}
              </div>
            </fieldset>

            <fieldset>
              <legend>Size</legend>
              <div className="segmented-control">
                {["small", "medium", "large"].map((size) => (
                  <button
                    type="button"
                    aria-pressed={subtitleSize === size}
                    key={size}
                    onClick={() => setSubtitleSize(size)}
                  >
                    {size}
                  </button>
                ))}
              </div>
            </fieldset>

            <fieldset>
              <legend>Background</legend>
              <div className="segmented-control">
                {["none", "soft", "dark"].map((background) => (
                  <button
                    type="button"
                    aria-pressed={subtitleBackground === background}
                    key={background}
                    onClick={() => setSubtitleBackground(background)}
                  >
                    {background}
                  </button>
                ))}
              </div>
            </fieldset>

            <fieldset className="subtitle-position-control">
              <legend>Position</legend>
              <label>
                <input
                  type="range"
                  aria-label="Subtitle vertical position"
                  min="70"
                  max="94"
                  step="1"
                  value={subtitlePosition}
                  onChange={(event) =>
                    setSubtitlePosition(Number(event.target.value))
                  }
                />
                <output>{subtitlePosition}%</output>
              </label>
            </fieldset>

            <label className="shadow-toggle">
              <input
                type="checkbox"
                checked={subtitleShadow}
                onChange={(event) => setSubtitleShadow(event.target.checked)}
              />
              Text shadow
            </label>
          </div>
        </details>
      )}
    </main>
  );
}

export default WatchPage;
