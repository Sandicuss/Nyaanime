import { useEffect, useRef, useState } from "react";
import { formatBytes, formatSpeed } from "./downloads.js";
import {
  formatMediaTime,
  getRelativeSeekTime,
  getTimelinePreview,
} from "./playerControls.js";
import {
  createSubtitleAlignmentCoordinator,
  getSubtitlePrefetchBufferedEnd,
  getSubtitlePrefetchSegmentStarts,
  getSubtitleSegmentStart,
  getSubtitleSelectionAfterScan,
  shouldResumeAfterSubtitleAlignment,
} from "./subtitleAlignment.js";

let nextWatchPreparationId = 0;

function createWatchPreparationId() {
  nextWatchPreparationId += 1;

  if (globalThis.crypto?.randomUUID) {
    return `watch-preparation-${globalThis.crypto.randomUUID()}`;
  }

  return `watch-preparation-${Date.now()}-${nextWatchPreparationId}`;
}

function formatByteCount(bytes) {
  const number = Number(bytes);

  if (!Number.isFinite(number) || number < 0) {
    return "Unknown";
  }

  if (number === 0) {
    return "0 B";
  }

  return formatBytes(number);
}

function formatDownloadPercent(progress, downloaded, totalSize) {
  const normalizedProgress = Number(progress);
  const downloadedBytes = Number(downloaded);
  const totalBytes = Number(totalSize);
  const ratio = Number.isFinite(normalizedProgress)
    ? normalizedProgress
    : Number.isFinite(downloadedBytes) &&
        Number.isFinite(totalBytes) &&
        totalBytes > 0
      ? downloadedBytes / totalBytes
      : 0;

  return `${Math.min(100, Math.max(0, ratio * 100)).toFixed(1)}%`;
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

function updateTextTrackCuePosition(textTrack, position) {
  const cues = textTrack?.cues;

  if (!cues) {
    return;
  }

  for (let index = 0; index < cues.length; index += 1) {
    cues[index].line = position;
  }
}

function PlayerIcon({ name }) {
  if (name === "pause") {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M7 5h4v14H7zm6 0h4v14h-4z" />
      </svg>
    );
  }

  if (name === "volume" || name === "muted") {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M4 9v6h4l5 4V5L8 9H4z" />
        {name === "volume" ? (
          <path
            d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.8"
          />
        ) : (
          <path
            d="m16.5 9 5 6m0-6-5 6"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.8"
          />
        )}
      </svg>
    );
  }

  if (name === "fullscreen" || name === "exit-fullscreen") {
    const path =
      name === "fullscreen"
        ? "M9 5H5v4m10-4h4v4m0 6v4h-4M9 19H5v-4"
        : "M5 9h4V5m6 0v4h4m0 6h-4v4m-6 0v-4H5";

    return (
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2"
        />
      </svg>
    );
  }

  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M8 5v14l11-7z" />
    </svg>
  );
}

function TorrentStatistics({ session, videoRef }) {
  const [statistics, setStatistics] = useState(() => ({
    downloaded: session?.fileDownloaded ?? 0,
    downloadSpeed: session?.downloadSpeed ?? 0,
    peers:
      session?.connectedPeers ??
      session?.peers ??
      session?.numPeers ??
      0,
    progress: session?.fileProgress ?? (session?.fileComplete ? 1 : 0),
    seeders: session?.connectedSeeders ?? session?.seeders ?? 0,
    totalSize: session?.fileSize ?? 0,
    uploadSpeed: session?.uploadSpeed ?? 0,
    bufferAhead: 0,
  }));

  useEffect(() => {
    if (!session?.sessionId || !window.myAPI?.onWatchFileProgress) {
      return undefined;
    }

    return window.myAPI.onWatchFileProgress((progress) => {
      if (progress.sessionId !== session.sessionId) {
        return;
      }

      setStatistics((currentStatistics) => ({
        downloaded: progress.downloaded ?? currentStatistics.downloaded,
        downloadSpeed:
          progress.downloadSpeed ?? currentStatistics.downloadSpeed,
        peers:
          progress.connectedPeers ??
          progress.peers ??
          progress.numPeers ??
          currentStatistics.peers,
        progress: progress.progress ?? currentStatistics.progress,
        seeders:
          progress.connectedSeeders ??
          progress.seeders ??
          currentStatistics.seeders,
        totalSize: progress.totalSize ?? currentStatistics.totalSize,
        uploadSpeed: progress.uploadSpeed ?? currentStatistics.uploadSpeed,
        bufferAhead: videoRef.current
          ? getBufferedSecondsAhead(videoRef.current)
          : 0,
      }));
    });
  }, [session?.sessionId, videoRef]);

  const percent = formatDownloadPercent(
    statistics.progress,
    statistics.downloaded,
    statistics.totalSize,
  );

  return (
    <details className="torrent-statistics">
      <summary>Torrent statistics</summary>

      <dl className="torrent-statistics-grid">
        <div>
          <dt>Downloaded</dt>
          <dd>{percent}</dd>
          <small>
            {formatByteCount(statistics.downloaded)} /{" "}
            {formatByteCount(statistics.totalSize)}
          </small>
        </div>
        <div>
          <dt>Download speed</dt>
          <dd>{formatSpeed(Number(statistics.downloadSpeed) || 0)}</dd>
        </div>
        <div>
          <dt>Connected peers</dt>
          <dd>{Math.max(0, Number(statistics.peers) || 0)}</dd>
        </div>
        <div>
          <dt>Connected seeders</dt>
          <dd>{Math.max(0, Number(statistics.seeders) || 0)}</dd>
        </div>
        <div>
          <dt>Upload speed</dt>
          <dd>{formatSpeed(Number(statistics.uploadSpeed) || 0)}</dd>
        </div>
        <div>
          <dt>Buffer ahead</dt>
          <dd>{`${statistics.bufferAhead.toFixed(1)} s`}</dd>
        </div>
      </dl>
    </details>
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
  const playerShellRef = useRef(null);
  const playerControlsRef = useRef(null);
  const controlsHideTimerRef = useRef(null);
  const videoRef = useRef(null);
  const embeddedTextTrackRef = useRef(null);
  const loadedSubtitleCuesRef = useRef(new Set());
  const loadedSubtitleSegmentsRef = useRef(new Set());
  const subtitleSegmentRetryAtRef = useRef(new Map());
  const subtitleRequestsRef = useRef(new Map());
  const subtitleGenerationRef = useRef(0);
  const backgroundSubtitleRequestRef = useRef(null);
  const seekInProgressRef = useRef(false);
  const internalPauseRef = useRef(false);
  const subtitleHoldActiveRef = useRef(false);
  const cancelBackgroundSubtitleWorkRef = useRef(null);
  const beginEmbeddedSubtitleAlignmentRef = useRef(null);
  const completeEmbeddedSubtitleAlignmentRef = useRef(null);
  const autoplayPendingRef = useRef(true);
  const viewerPlaybackIntentRef = useRef(true);
  const subtitleSelectionTouchedRef = useRef(false);
  const watchPreparationRef = useRef(null);
  const embeddedSubtitleScanRef = useRef(null);
  const subtitlePositionRef = useRef(94);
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
  const [currentPlaybackTime, setCurrentPlaybackTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [playerMuted, setPlayerMuted] = useState(false);
  const [playerVolume, setPlayerVolume] = useState(1);
  const [timelinePreview, setTimelinePreview] = useState(null);
  const [playerControlsVisible, setPlayerControlsVisible] = useState(true);
  const [videoBufferHealthy, setVideoBufferHealthy] = useState(false);
  const [watchFileComplete, setWatchFileComplete] = useState(false);
  const [saveFileLoading, setSaveFileLoading] = useState(false);
  const [savedFilePath, setSavedFilePath] = useState("");
  const [saveFileError, setSaveFileError] = useState("");
  const [allowPlaybackWithoutSubtitles, setAllowPlaybackWithoutSubtitles] =
    useState(false);
  const [videoSourceStarted, setVideoSourceStarted] = useState(false);
  const [playerState, setPlayerState] = useState("loading");
  const [playbackMessage, setPlaybackMessage] = useState("");
  const [preparationStatus, setPreparationStatus] = useState(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!window.myAPI?.onWatchPreparationStatus) {
      return undefined;
    }

    return window.myAPI.onWatchPreparationStatus((status) => {
      if (
        !status ||
        status.requestId !== watchPreparationRef.current?.requestId
      ) {
        return;
      }

      setPreparationStatus(status);
    });
  }, []);

  useEffect(() => {
    if (!window.myAPI?.onAppForegrounded) {
      return undefined;
    }

    return window.myAPI.onAppForegrounded(() => {
      const video = videoRef.current;

      if (
        !video ||
        !video.currentSrc ||
        video.ended ||
        !viewerPlaybackIntentRef.current ||
        subtitleAlignmentCoordinator.isBlocking()
      ) {
        return;
      }

      video.play().catch(() => {
        setPlaybackMessage(
          "Playback is ready. Press Play to continue.",
        );
        setPlayerState("ready");
      });
    });
  }, [subtitleAlignmentCoordinator]);

  useEffect(() => {
    function handleFullscreenChange() {
      const fullscreen =
        document.fullscreenElement === playerShellRef.current;

      setIsFullscreen(fullscreen);
      setPlayerControlsVisible(true);
      clearTimeout(controlsHideTimerRef.current);

      if (fullscreen && !videoRef.current?.paused) {
        controlsHideTimerRef.current = window.setTimeout(() => {
          if (
            playerControlsRef.current?.matches(":hover") ||
            playerControlsRef.current?.contains(document.activeElement)
          ) {
            return;
          }

          setPlayerControlsVisible(false);
          setTimelinePreview(null);
        }, 2200);
      }
    }

    document.addEventListener("fullscreenchange", handleFullscreenChange);

    return () => {
      document.removeEventListener(
        "fullscreenchange",
        handleFullscreenChange,
      );
      clearTimeout(controlsHideTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let active = true;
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
      setCurrentPlaybackTime(0);
      setIsPlaying(false);
      setTimelinePreview(null);
      setPlayerControlsVisible(true);
      setVideoBufferHealthy(false);
      setWatchFileComplete(false);
      setSaveFileLoading(false);
      setSavedFilePath("");
      setSaveFileError("");
      setAllowPlaybackWithoutSubtitles(false);
      setVideoSourceStarted(false);
      setPlayerState("loading");
      setPlaybackMessage("");
      setPreparationStatus(null);
      autoplayPendingRef.current = true;
      viewerPlaybackIntentRef.current = true;
      internalPauseRef.current = false;
      subtitleHoldActiveRef.current = false;
      subtitleSelectionTouchedRef.current = false;
      embeddedSubtitleScanRef.current = null;

      if (!release?.magnet_uri) {
        setError("This release does not have a magnet link.");
        setPreparing(false);
        return;
      }

      try {
        const preparationKey = `${release.magnet_uri}:${fileIndex ?? "auto"}:${retryCount}`;

        preparation = watchPreparationRef.current;

        if (
          !preparation ||
          preparation.key !== preparationKey ||
          preparation.releaseRequested
        ) {
          const requestId = createWatchPreparationId();

          preparation = {
            consumers: 0,
            key: preparationKey,
            releaseRequested: false,
            requestId,
            promise: null,
          };
          watchPreparationRef.current = preparation;
          preparation.promise = window.myAPI.startWatchSession(
            release.magnet_uri,
            fileIndex,
            {
              forceRecreate: retryCount > 0,
              requestId,
              torrentUrl: release.torrent_url ?? release.torrentUrl,
            },
          );
        }

        preparation.consumers += 1;
        const session = await preparation.promise;

        if (!active) {
          return;
        }

        if (session.error) {
          setError(session.error);
          return;
        }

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
        setPreparationStatus(null);
        setWatchSession(session);
      } catch (requestError) {
        if (active) {
          setError(requestError.message || "Could not prepare this video.");
        }
      } finally {
        if (active) {
          setPreparing(false);
        }
      }
    }

    prepareWatch();

    return () => {
      active = false;

      if (preparation) {
        preparation.consumers = Math.max(0, preparation.consumers - 1);

        queueMicrotask(() => {
          if (
            preparation.consumers > 0 ||
            preparation.releaseRequested
          ) {
            return;
          }

          preparation.releaseRequested = true;

          window.myAPI
            .cancelWatchPreparation?.(preparation.requestId)
            ?.catch((cancelError) => {
              console.error(
                "Could not cancel watch preparation:",
                cancelError,
              );
            });

          preparation.promise
            .then((session) => {
              if (!session?.sessionId) {
                return;
              }

              window.myAPI
                .stopWatchSession(session.sessionId, session.leaseId)
                .catch((cleanupError) => {
                  console.error(
                    "Could not stop watch session:",
                    cleanupError,
                  );
                });
            })
            .catch(() => {});
        });
      }
    };
  }, [
    fileIndex,
    release?.magnet_uri,
    release?.torrent_url,
    release?.torrentUrl,
    retryCount,
  ]);

  useEffect(() => {
    if (!window.myAPI?.onWatchFileProgress) {
      return undefined;
    }

    return window.myAPI.onWatchFileProgress((progress) => {
      if (progress.sessionId === watchSession?.sessionId) {
        setWatchFileComplete(Boolean(progress.complete));
      }
    });
  }, [watchSession?.sessionId]);

  useEffect(() => {
    const sessionId = watchSession?.sessionId;

    if (!sessionId || watchSession.embeddedSubtitleStatus === "ready") {
      return undefined;
    }

    const hasUsableExternalSubtitle = (
      watchSession.subtitles ?? []
    ).some(
      (subtitle) =>
        subtitle.supported && subtitle.source !== "embedded",
    );

    if (
      hasUsableExternalSubtitle &&
      !videoBufferHealthy &&
      !watchFileComplete
    ) {
      return undefined;
    }

    let canceled = false;

    async function loadEmbeddedSubtitles() {
      try {
        setEmbeddedSubtitleLoading(true);
        setEmbeddedSubtitleError(null);

        let scan = embeddedSubtitleScanRef.current;

        if (!scan || scan.sessionId !== sessionId) {
          scan = {
            promise: window.myAPI.extractEmbeddedSubtitles(sessionId),
            sessionId,
          };
          embeddedSubtitleScanRef.current = scan;
        }

        const updatedSession = await scan.promise;

        if (canceled) {
          return;
        }

        if (updatedSession.error) {
          setEmbeddedSubtitleError(updatedSession.error);
          return;
        }

        setWatchSession(updatedSession);
        setSelectedSubtitleId((currentId) => {
          const firstSubtitle = getPreferredSubtitle(updatedSession.subtitles);

          return getSubtitleSelectionAfterScan({
            currentId,
            preferredId: firstSubtitle?.id ?? "",
            selectionTouched: subtitleSelectionTouchedRef.current,
            subtitles: updatedSession.subtitles,
          });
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
  }, [
    videoBufferHealthy,
    watchFileComplete,
    watchSession?.embeddedSubtitleStatus,
    watchSession?.sessionId,
    watchSession?.subtitles,
  ]);

  const subtitleOptions = (watchSession?.subtitles ?? []).filter(
    (subtitle) => subtitle.supported,
  );
  const selectedSubtitle = subtitleOptions.find(
    (subtitle) => subtitle.id === selectedSubtitleId,
  );
  const selectedSubtitleName = selectedSubtitle?.name;
  const selectedSubtitleSource = selectedSubtitle?.source;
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
      cue.line = subtitlePositionRef.current;
      cue.position = 50;
      cue.snapToLines = false;
      textTrack.addCue(cue);
      loadedSubtitleCuesRef.current.add(cueKey);
    }
  }

  function cancelBackgroundSubtitleWork() {
    if (!backgroundSubtitleRequestRef.current) {
      return;
    }

    backgroundSubtitleRequestRef.current = null;

    if (watchSession?.sessionId) {
      window.myAPI.cancelWatchSubtitlePrefetch(watchSession.sessionId);
    }
  }

  function cancelEmbeddedSubtitleWork() {
    const sessionId = watchSession?.sessionId;

    if (!sessionId) {
      return;
    }

    window.myAPI
      .cancelWatchSubtitleWork?.(sessionId)
      ?.catch((cancellationError) => {
        console.error(
          "Could not cancel embedded subtitle work:",
          cancellationError,
        );
      });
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

    if (priority === "background") {
      const video = videoRef.current;

      if (
        !video ||
        video.seeking ||
        (!watchFileComplete && getBufferedSecondsAhead(video) < 12)
      ) {
        return { canceled: true, ready: false };
      }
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
    { shouldResume = viewerPlaybackIntentRef.current } = {},
  ) {
    const video = videoRef.current;
    const segmentDuration = watchSession?.subtitleSegmentDuration ?? 20;
    const segmentStart = getSubtitleSegmentStart(
      timeSeconds,
      segmentDuration,
    );
    const segmentKey = `${selectedSubtitle?.id}:${segmentStart}`;
    const segmentIsCached =
      loadedSubtitleSegmentsRef.current.has(segmentKey);
    const alignment = subtitleAlignmentCoordinator.begin({
      generation: subtitleGenerationRef.current,
      segmentStart,
      shouldResume,
    });

    setEmbeddedSubtitleError(null);
    subtitleHoldActiveRef.current = !segmentIsCached;
    setSubtitleBuffering(!segmentIsCached);
    cancelBackgroundSubtitleWork();

    if (
      !segmentIsCached &&
      shouldResume &&
      video &&
      !video.paused
    ) {
      internalPauseRef.current = true;
      video.pause();
    }

    return alignment;
  }

  function resumePlaybackIfIntended(completionStatus) {
    const video = videoRef.current;

    if (
      !video ||
      !shouldResumeAfterSubtitleAlignment({
        completionStatus,
        viewerIntendsPlayback: viewerPlaybackIntentRef.current,
      }) ||
      !video.paused ||
      video.ended
    ) {
      return;
    }

    video.play().catch(() => {
      setPlaybackMessage(
        "Playback could not resume automatically. Press Play to continue.",
      );
      setPlayerState("ready");
    });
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
        { shouldResume: viewerPlaybackIntentRef.current },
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
    subtitleHoldActiveRef.current = false;
    setSubtitleBuffering(false);

    if (!result.ready) {
      setSubtitleTrackReady(true);
      setVideoSourceStarted(true);
      setPlayerState("ready");

      if (result.error) {
        setEmbeddedSubtitleError(result.error);
      }

      resumePlaybackIfIntended(completionStatus);
      return false;
    }

    setEmbeddedSubtitleError(null);
    setPlayerState("ready");
    setSubtitleTrackReady(true);
    setVideoSourceStarted(true);
    resumePlaybackIfIntended(completionStatus);

    return true;
  }

  useEffect(() => {
    cancelBackgroundSubtitleWorkRef.current =
      cancelBackgroundSubtitleWork;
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
    subtitleSegmentRetryAtRef.current.clear();
    subtitleRequestsRef.current.clear();
    cancelBackgroundSubtitleWorkRef.current?.();
    seekInProgressRef.current = false;
    subtitleHoldActiveRef.current = false;

    if (embeddedTextTrackRef.current) {
      embeddedTextTrackRef.current.mode = "disabled";
      embeddedTextTrackRef.current = null;
    }

    if (!selectedSubtitleId) {
      return undefined;
    }

    if (selectedSubtitleSource !== "embedded" || !video) {
      return undefined;
    }

    const textTrack = video.addTextTrack(
      "subtitles",
      selectedSubtitleName,
      "und",
    );

    textTrack.mode = "showing";
    embeddedTextTrackRef.current = textTrack;
    const alignment = beginEmbeddedSubtitleAlignmentRef.current(
      video.currentTime,
      {
        shouldResume: viewerPlaybackIntentRef.current,
      },
    );
    completeEmbeddedSubtitleAlignmentRef.current(
      alignment,
      video.currentTime,
    );

    return () => {
      subtitleGenerationRef.current += 1;
      cancelBackgroundSubtitleWorkRef.current?.();

      window.myAPI
        .cancelWatchSubtitleWork?.(watchSession?.sessionId)
        ?.catch((cancellationError) => {
          console.error(
            "Could not cancel embedded subtitle work:",
            cancellationError,
          );
        });

      textTrack.mode = "disabled";

      if (embeddedTextTrackRef.current === textTrack) {
        embeddedTextTrackRef.current = null;
      }

      subtitleAlignmentCoordinator.invalidate();
    };
  }, [
    selectedSubtitleId,
    selectedSubtitleName,
    selectedSubtitleSource,
    subtitleAlignmentCoordinator,
    watchSession?.sessionId,
    watchSession?.streamUrl,
  ]);

  function handleSubtitlePositionChange(nextPosition) {
    subtitlePositionRef.current = nextPosition;
    setSubtitlePosition(nextPosition);
    updateTextTrackCuePosition(
      embeddedTextTrackRef.current,
      nextPosition,
    );
  }

  function handleTimeUpdate() {
    const video = videoRef.current;

    if (!video) {
      return;
    }

    setCurrentPlaybackTime(video.currentTime);
    const bufferedSecondsAhead = getBufferedSecondsAhead(video);

    if (bufferedSecondsAhead >= 12 && !videoBufferHealthy) {
      setVideoBufferHealthy(true);
    }

    if (
      selectedSubtitle?.source !== "embedded" ||
      subtitleAlignmentCoordinator.isBlocking()
    ) {
      return;
    }

    const segmentDuration = watchSession?.subtitleSegmentDuration ?? 20;
    const currentSegmentStart = getSubtitleSegmentStart(
      video.currentTime,
      segmentDuration,
    );
    const currentSegmentKey =
      `${selectedSubtitle.id}:${currentSegmentStart}`;

    if (!loadedSubtitleSegmentsRef.current.has(currentSegmentKey)) {
      if (!subtitleSegmentRetryAtRef.current.has(currentSegmentKey)) {
        const alignment = beginEmbeddedSubtitleAlignment(
          video.currentTime,
          { shouldResume: viewerPlaybackIntentRef.current },
        );

        subtitleSegmentRetryAtRef.current.set(
          currentSegmentKey,
          alignment,
        );
        completeEmbeddedSubtitleAlignment(
          alignment,
          video.currentTime,
        ).then((ready) => {
          if (
            subtitleSegmentRetryAtRef.current.get(currentSegmentKey) !==
            alignment
          ) {
            return;
          }

          if (ready) {
            subtitleSegmentRetryAtRef.current.delete(currentSegmentKey);
          } else {
            window.setTimeout(() => {
              if (
                subtitleSegmentRetryAtRef.current.get(currentSegmentKey) ===
                alignment
              ) {
                subtitleSegmentRetryAtRef.current.delete(currentSegmentKey);
              }
            }, 5000);
          }
        });
      }

      return;
    }

    if (!watchFileComplete && bufferedSecondsAhead < 12) {
      cancelBackgroundSubtitleWork();
      return;
    }

    if (
      backgroundSubtitleRequestRef.current ||
      subtitleRequestsRef.current.size > 0 ||
      subtitleAlignmentCoordinator.isBlocking()
    ) {
      return;
    }

    const duration =
      videoDuration || watchSession?.mediaDuration || video.duration;
    const bufferedEnd = getSubtitlePrefetchBufferedEnd({
      browserBufferedEnd: video.currentTime + bufferedSecondsAhead,
      currentTime: video.currentTime,
      fileComplete: watchFileComplete,
      mediaDuration: duration,
      segmentDuration,
    });
    const prefetchSegmentStarts = getSubtitlePrefetchSegmentStarts({
      bufferedEnd,
      currentTime: video.currentTime,
      mediaDuration: duration,
      segmentDuration,
    });
    const backgroundStart = prefetchSegmentStarts.find(
      (segmentStart) =>
        !loadedSubtitleSegmentsRef.current.has(
          `${selectedSubtitle.id}:${segmentStart}`,
        ),
    );

    if (backgroundStart === undefined) {
      return;
    }

    const backgroundPromise = requestEmbeddedSubtitleSegment(backgroundStart, {
      priority: "background",
    });
    backgroundSubtitleRequestRef.current = {
      promise: backgroundPromise,
      segmentStart: backgroundStart,
    };

    backgroundPromise.finally(() => {
      if (
        backgroundSubtitleRequestRef.current?.promise === backgroundPromise
      ) {
        backgroundSubtitleRequestRef.current = null;
      }
    });
  }

  function handleSeeking() {
    const video = videoRef.current;

    if (!video || selectedSubtitle?.source !== "embedded") {
      return;
    }

    if (!seekInProgressRef.current) {
      seekInProgressRef.current = true;
      subtitleAlignmentCoordinator.invalidate();
      subtitleGenerationRef.current += 1;
      subtitleRequestsRef.current.clear();
      cancelBackgroundSubtitleWork();
      cancelEmbeddedSubtitleWork();
    }

    beginEmbeddedSubtitleAlignment(video.currentTime, {
      shouldResume: viewerPlaybackIntentRef.current,
    });
  }

  async function handleSeeked() {
    const video = videoRef.current;

    if (!video || selectedSubtitle?.source !== "embedded") {
      return;
    }

    seekInProgressRef.current = false;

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
        shouldResume: viewerPlaybackIntentRef.current,
      });
    }

    await completeEmbeddedSubtitleAlignment(alignment, video.currentTime);
  }

  function handlePlaybackStarted(event) {
    viewerPlaybackIntentRef.current = true;
    setIsPlaying(true);
    setPlaybackMessage("");
    showPlayerControls();

    if (document.activeElement === document.body) {
      playerShellRef.current?.focus({ preventScroll: true });
    }

    if (
      subtitleAlignmentCoordinator.isBlocking() &&
      subtitleHoldActiveRef.current
    ) {
      internalPauseRef.current = true;
      event.currentTarget.pause();
      return;
    }

    setPlayerState("ready");
  }

  function handlePlaybackPaused() {
    setIsPlaying(false);
    showPlayerControls();

    if (internalPauseRef.current) {
      internalPauseRef.current = false;
      return;
    }

    if (document.hidden || !document.hasFocus()) {
      return;
    }

    viewerPlaybackIntentRef.current = false;
  }

  function updateVideoBufferHealth(video) {
    if (getBufferedSecondsAhead(video) >= 12) {
      setVideoBufferHealthy(true);
    }
  }

  function getPlayableDuration() {
    const video = videoRef.current;
    const duration =
      videoDuration || watchSession?.mediaDuration || video?.duration;

    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  function clearPlayerControlsHideTimer() {
    clearTimeout(controlsHideTimerRef.current);
    controlsHideTimerRef.current = null;
  }

  function schedulePlayerControlsHide() {
    clearPlayerControlsHideTimer();

    if (
      document.fullscreenElement !== playerShellRef.current ||
      videoRef.current?.paused
    ) {
      return;
    }

    controlsHideTimerRef.current = window.setTimeout(() => {
      if (
        playerControlsRef.current?.matches(":hover") ||
        playerControlsRef.current?.contains(document.activeElement)
      ) {
        return;
      }

      setPlayerControlsVisible(false);
      setTimelinePreview(null);
    }, 2200);
  }

  function showPlayerControls() {
    setPlayerControlsVisible(true);
    schedulePlayerControlsHide();
  }

  function seekToTime(nextTime) {
    const video = videoRef.current;

    if (!video) {
      return;
    }

    const targetTime = getRelativeSeekTime(
      nextTime,
      0,
      getPlayableDuration(),
    );

    video.currentTime = targetTime;
    setCurrentPlaybackTime(targetTime);
  }

  function seekBy(offsetSeconds) {
    const video = videoRef.current;

    if (!video) {
      return;
    }

    seekToTime(
      getRelativeSeekTime(
        video.currentTime,
        offsetSeconds,
        getPlayableDuration(),
      ),
    );
  }

  function togglePlayback() {
    const video = videoRef.current;

    playerShellRef.current?.focus({ preventScroll: true });

    if (!video) {
      return;
    }

    if (video.paused || video.ended) {
      viewerPlaybackIntentRef.current = true;
      video.play().catch(() => {
        setPlaybackMessage(
          "Playback could not start. Press Play to try again.",
        );
      });
    } else {
      video.pause();
    }
  }

  function handlePlayerKeyDown(event) {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.target?.classList?.contains("player-volume")
    ) {
      return;
    }

    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      seekBy(event.key === "ArrowLeft" ? -5 : 5);
    }
  }

  function handleTimelinePointerMove(event) {
    const bounds = event.currentTarget.getBoundingClientRect();

    setTimelinePreview(
      getTimelinePreview({
        clientX: event.clientX,
        duration: getPlayableDuration(),
        left: bounds.left,
        width: bounds.width,
      }),
    );
  }

  function handleVolumeChange(event) {
    const video = videoRef.current;
    const nextVolume = Number(event.target.value);

    if (!video || !Number.isFinite(nextVolume)) {
      return;
    }

    video.volume = nextVolume;

    if (nextVolume > 0 && video.muted) {
      video.muted = false;
    }
  }

  function toggleMuted() {
    const video = videoRef.current;

    if (video) {
      video.muted = !video.muted;
    }
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === playerShellRef.current) {
        await document.exitFullscreen();
      } else {
        await playerShellRef.current?.requestFullscreen();
      }
    } catch {
      setPlaybackMessage("Full screen is not available.");
    }
  }

  useEffect(() => {
    const video = videoRef.current;

    if (
      !video ||
      !playbackUnlocked ||
      (selectedSubtitle && !subtitleTrackReady) ||
      !autoplayPendingRef.current
    ) {
      return;
    }

    autoplayPendingRef.current = false;
    video.play().catch(() => {
      setPlaybackMessage(
        "Playback could not start automatically. Press Play to continue.",
      );
      setPlayerState("ready");
    });
  }, [
    playbackUnlocked,
    selectedSubtitle,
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

  function handleRetry() {
    setWatchSession(null);
    setRetryCount((currentCount) => currentCount + 1);
  }

  const playableDuration =
    videoDuration || watchSession?.mediaDuration || 0;
  const normalizedPlayableDuration =
    Number.isFinite(playableDuration) && playableDuration > 0
      ? playableDuration
      : 0;
  const timelineProgress = normalizedPlayableDuration
    ? Math.min(
        100,
        Math.max(
          0,
          (currentPlaybackTime / normalizedPlayableDuration) * 100,
        ),
      )
    : 0;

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

      <section
        aria-label="Video player"
        className={`player-shell${
          isFullscreen && !playerControlsVisible
            ? " is-controls-hidden"
            : ""
        }`}
        onKeyDown={handlePlayerKeyDown}
        onPointerMove={showPlayerControls}
        ref={playerShellRef}
        tabIndex="0"
      >
        {watchSession?.streamUrl && (
          <video
            className={videoClassName}
            crossOrigin="anonymous"
            onCanPlay={(event) => {
              setPlayerState("ready");
              updateVideoBufferHealth(event.currentTarget);
            }}
            onLoadedMetadata={(event) => {
              const duration = event.currentTarget.duration;

              if (Number.isFinite(duration) && duration > 0) {
                setVideoDuration(duration);
              }
            }}
            onClick={togglePlayback}
            onDurationChange={(event) => {
              const duration = event.currentTarget.duration;

              if (Number.isFinite(duration) && duration > 0) {
                setVideoDuration(duration);
              }
            }}
            onEnded={() => {
              setIsPlaying(false);
              showPlayerControls();
            }}
            onError={() => {
              setError("This video could not be played in the built-in player.");
              setPlayerState("error");
            }}
            onLoadStart={() => setPlayerState("loading")}
            onPause={handlePlaybackPaused}
            onPlay={handlePlaybackStarted}
            onPlaying={handlePlaybackStarted}
            onProgress={(event) =>
              updateVideoBufferHealth(event.currentTarget)
            }
            onSeeked={handleSeeked}
            onSeeking={handleSeeking}
            onTimeUpdate={handleTimeUpdate}
            onVolumeChange={(event) => {
              setPlayerMuted(event.currentTarget.muted);
              setPlayerVolume(event.currentTarget.volume);
            }}
            onWaiting={() => {
              setPlayerState("buffering");
              cancelBackgroundSubtitleWork();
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

        {videoSourceReady && (
          <div
            className={`custom-player-controls${
              playerControlsVisible ? "" : " is-hidden"
            }`}
            onFocusCapture={showPlayerControls}
            onPointerEnter={clearPlayerControlsHideTimer}
            onPointerLeave={showPlayerControls}
            ref={playerControlsRef}
          >
            <div
              className="player-timeline-wrap"
              onPointerLeave={() => setTimelinePreview(null)}
              onPointerMove={handleTimelinePointerMove}
            >
              {timelinePreview && (
                <output
                  className="player-timeline-tooltip"
                  style={{
                    left: `${
                      Math.min(97, Math.max(3, timelinePreview.percent))
                    }%`,
                  }}
                >
                  {formatMediaTime(timelinePreview.time)}
                </output>
              )}
              <input
                aria-label="Video timeline"
                aria-valuetext={
                  `${formatMediaTime(currentPlaybackTime)} of ` +
                  formatMediaTime(normalizedPlayableDuration)
                }
                className="player-timeline"
                disabled={!normalizedPlayableDuration}
                max={normalizedPlayableDuration || 0.1}
                min="0"
                onChange={(event) => seekToTime(Number(event.target.value))}
                step="0.1"
                style={{ "--timeline-progress": `${timelineProgress}%` }}
                type="range"
                value={Math.min(
                  currentPlaybackTime,
                  normalizedPlayableDuration || 0,
                )}
              />
            </div>

            <div className="player-control-row">
              <button
                aria-label={isPlaying ? "Pause" : "Play"}
                className="player-icon-button"
                onClick={togglePlayback}
                title={isPlaying ? "Pause" : "Play"}
                type="button"
              >
                <PlayerIcon name={isPlaying ? "pause" : "play"} />
              </button>
              <span className="player-time-readout">
                {formatMediaTime(currentPlaybackTime)} /{" "}
                {formatMediaTime(normalizedPlayableDuration)}
              </span>
              <button
                aria-label={
                  playerMuted || playerVolume === 0 ? "Unmute" : "Mute"
                }
                className="player-icon-button"
                onClick={toggleMuted}
                title={
                  playerMuted || playerVolume === 0 ? "Unmute" : "Mute"
                }
                type="button"
              >
                <PlayerIcon
                  name={
                    playerMuted || playerVolume === 0 ? "muted" : "volume"
                  }
                />
              </button>
              <input
                aria-label="Volume"
                className="player-volume"
                max="1"
                min="0"
                onChange={handleVolumeChange}
                step="0.05"
                type="range"
                value={playerMuted ? 0 : playerVolume}
              />
              <span className="player-control-spacer" />
              <button
                aria-label={
                  isFullscreen ? "Exit full screen" : "Enter full screen"
                }
                className="player-icon-button"
                onClick={toggleFullscreen}
                title={
                  isFullscreen ? "Exit full screen" : "Enter full screen"
                }
                type="button"
              >
                <PlayerIcon
                  name={isFullscreen ? "exit-fullscreen" : "fullscreen"}
                />
              </button>
            </div>
          </div>
        )}

        {!playbackUnlocked && !error && !subtitleUnavailable && (
          <div className="player-loading">
            <span className="spinner" aria-hidden="true" />
            <strong>
              {preparing ? "Preparing video..." : "Preparing subtitles..."}
            </strong>
            <span
              aria-live="polite"
              className={
                preparationStatus
                  ? `watch-preparation-status is-${preparationStatus.tone ?? "info"}`
                  : undefined
              }
            >
              {preparing && preparationStatus?.message
                ? preparationStatus.message
                : "Playback will begin when subtitles are ready."}
            </span>
          </div>
        )}

        {playbackUnlocked &&
          (playerState === "loading" || playerState === "buffering") &&
          !error && (
            <div className="player-loading">
              <span className="spinner" aria-hidden="true" />
              <strong>
                {playerState === "buffering"
                  ? "Buffering..."
                  : "Opening stream..."}
              </strong>
              <span>
                The next playable pieces are being requested.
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

      {playbackMessage && (
        <p className="watch-player-message">{playbackMessage}</p>
      )}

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
              const leavingEmbeddedSubtitle =
                selectedSubtitle?.source === "embedded" &&
                nextSubtitle?.source !== "embedded";
              const changingEmbeddedSubtitle =
                selectedSubtitle?.source === "embedded" &&
                event.target.value !== selectedSubtitleId;
              const shouldReleaseHold =
                leavingEmbeddedSubtitle &&
                subtitleHoldActiveRef.current;

              subtitleSelectionTouchedRef.current = true;
              subtitleAlignmentCoordinator.invalidate();

              if (changingEmbeddedSubtitle) {
                cancelEmbeddedSubtitleWork();
              }

              if (leavingEmbeddedSubtitle) {
                subtitleHoldActiveRef.current = false;
              }

              setEmbeddedSubtitleError(null);
              setSelectedSubtitleId(event.target.value);
              setSubtitleBuffering(false);
              setSubtitleTrackReady(event.target.value === "");

              if (!nextSubtitle || nextSubtitle.source !== "embedded") {
                setVideoSourceStarted(true);
              }

              if (shouldReleaseHold) {
                resumePlaybackIfIntended("current");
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
              Checking embedded subtitle tracks...
            </span>
          )}

          {subtitleBuffering && selectedSubtitle?.source === "embedded" && (
            <span className="subtitle-status">
              <span className="spinner small-spinner" aria-hidden="true" />
              Preparing captions here; playback will resume automatically.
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
                    handleSubtitlePositionChange(
                      Number(event.target.value),
                    )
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

      {watchSession?.sessionId && (
        <TorrentStatistics
          key={watchSession.sessionId}
          session={watchSession}
          videoRef={videoRef}
        />
      )}
    </main>
  );
}

export default WatchPage;
