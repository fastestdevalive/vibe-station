import { useCallback, useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { Play } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { VideoCaption, VideoFailedCard, failedCardAttrs } from "./VideoCards";
import { VideoControls } from "./VideoControls";
import { VideoTimeline } from "./VideoTimeline";
import { isCoarse, useLongPressSpeed } from "./useLongPressSpeed";
import { useNotArtifactRetry } from "./useNotArtifactRetry";
import { useVideoComments, type VideoCommentProps } from "./comments/useVideoComments";
import { useVideoFileChanged } from "./useVideoFileChanged";
import { useVideoSrc } from "./useVideoSrc";
import { isBuffered, useVideoState } from "./useVideoState";
import { formatClock } from "./videoFormat";
import { releasePlayback } from "./videoPlayback";
import "./videoPlayer.css";

export interface VideoPlayerProps {
  api: ApiInstance | null;
  /** Worktree id, or the project id for a direct session. */
  scopeId: string | null;
  scope: FileScope;
  path: string;
  /** Path is outside the root (read gate: root or live artifact) — same rule as `getFileBlob`. */
  absolute?: boolean;
  /** Opens the file in the app's preview tab. */
  onOpenFile?: () => void;
  /** The agent's own link text; shown as the caption in place of the file name. */
  label?: ReactNode;
  className?: string;
  /** Comment marks, `[` `]` and the comment surface. */
  comments?: VideoCommentProps;
  /** Comment mode: the picture's own overlays step aside. */
  commenting?: boolean;
  slots?: {
    /** Over the picture. */
    overlay?: ReactNode;
    /** Right after the picture, above the timeline. */
    below?: ReactNode;
    /** Under that, outside the frame, so a floating box never covers it. */
    after?: ReactNode;
    /** In the caption row. */
    caption?: ReactNode;
  };
  onPlayingChange?: (playing: boolean) => void;
  onFailedChange?: (failed: boolean) => void;
  /** The file was replaced on disk; the player is loading the new one. */
  onFileChanged?: () => void;
}

/** State to put back on a `<video>` once it has a source. */
interface Resume {
  play?: boolean;
  time?: number;
  rate?: number;
  muted?: boolean;
}

interface WebkitVideo extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
}

/**
 * Inline video. Never autoplays, loads metadata only, starts muted. All markup is span/button so it is valid
 * inside a markdown `<p>`.
 */
export function VideoPlayer(props: VideoPlayerProps) {
  // A new file starts from clean state (no stale failure / ticket / time after a path change).
  return <VideoPlayerInner key={`${props.scope}|${props.scopeId}|${props.absolute ? 1 : 0}|${props.path}`} {...props} />;
}

function VideoPlayerInner({ api, scopeId, scope, path, absolute = false, onOpenFile, label, className = "", comments, commenting, slots, onPlayingChange, onFailedChange, onFileChanged }: VideoPlayerProps) {
  const name = path.split("/").pop() || path;
  const source = useVideoSrc({ api, scopeId, scope, path, absolute });
  const state = useVideoState();
  const { src, load } = source;

  // The same element whether the video plays or has failed: the comment surface listens on it.
  const host = useRef<HTMLSpanElement | null>(null);
  const video = useRef<WebkitVideo | null>(null);
  const setVideo = useCallback((node: WebkitVideo | null) => {
    if (!node && video.current) releasePlayback(video.current);
    video.current = node;
  }, []);
  const resume = useRef<Resume | null>(null);
  const speed = useRef<HTMLSelectElement>(null);
  const resumeAfterScrub = useRef(false);

  const play = () => void video.current?.play()?.catch(() => undefined);
  const toggle = () => {
    const v = video.current;
    if (!v) return;
    if (!src) {
      resume.current = { ...resume.current, play: true };
      load();
    } else if (v.paused) play();
    else v.pause();
  };
  const seek = (seconds: number) => {
    const v = video.current;
    if (!v) return;
    state.setTime(seconds);
    if (src) v.currentTime = seconds;
    else {
      resume.current = { ...resume.current, time: seconds };
      load();
    }
  };
  const { timeline, step } = useVideoComments(comments, {
    host,
    video: () => video.current,
    currentTime: () => resume.current?.time ?? video.current?.currentTime ?? 0,
    load,
    seek,
  });

  useEffect(() => {
    const v = video.current;
    const next = resume.current;
    if (!src || !v || !next) return;
    resume.current = null;
    if (next.muted !== undefined) v.muted = next.muted;
    if (next.rate !== undefined) v.defaultPlaybackRate = v.playbackRate = next.rate;
    if (next.time !== undefined) v.currentTime = next.time;
    if (next.play) void v.play()?.catch(() => undefined);
  }, [src]);

  const retry = useCallback(() => {
    if (source.mode === "ticket") resume.current = { play: true };
    source.retry();
  }, [source.mode, source.retry]);
  const onRetry = useNotArtifactRetry(source.failure?.notArtifact === true, api, scope, scopeId, retry);

  useVideoFileChanged(api, scopeId, scope, path, absolute, source.failure !== null, (replaced) => {
    // The new element goes where the viewer was.
    if (src) resume.current ??= { time: state.time, rate: state.rate, muted: state.muted, play: state.playing };
    state.resetPlaying();
    source.reload();
    if (replaced) onFileChanged?.();
  });

  const onError = () => {
    if (source.mode === "ticket" && src) {
      // A re-mint replaces the element: keep where the viewer was.
      resume.current = { time: state.time, rate: state.rate, muted: state.muted, play: state.playing };
      state.resetPlaying();
    }
    source.handleError(video.current?.error?.code, state.time);
  };

  const report = useRef({ onPlayingChange, onFailedChange });
  report.current = { onPlayingChange, onFailedChange };
  useEffect(() => report.current.onPlayingChange?.(state.playing), [state.playing]);
  const failed = source.failure !== null;
  useEffect(() => report.current.onFailedChange?.(failed), [failed]);

  // Scrolling away pauses.
  useEffect(() => {
    if (!host.current || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => !e.isIntersecting)) video.current?.pause();
    });
    io.observe(host.current);
    return () => io.disconnect();
  }, []);

  const fullscreen = () => {
    // A file tab marks its whole content, so its bar (and Comment) stays reachable.
    const target = host.current?.closest<HTMLElement>("[data-video-fullscreen]") ?? host.current;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (target?.requestFullscreen) void target.requestFullscreen();
    else video.current?.webkitEnterFullscreen?.();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    const t = e.target as HTMLElement;
    if (e.ctrlKey || e.metaKey || e.altKey || t.closest("input, textarea, select")) return;
    if (e.key === " " && !t.closest("button")) toggle();
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const by = (e.shiftKey ? 0.1 : 5) * (e.key === "ArrowLeft" ? -1 : 1);
      const at = video.current?.currentTime ?? 0;
      seek(Math.min(state.duration || at + by, Math.max(0, at + by)));
    } else if (comments && (e.key === "[" || e.key === "]")) step(e.key === "]" ? 1 : -1, video.current?.currentTime ?? 0);
    else return;
    e.preventDefault();
  };

  const longPress = useLongPressSpeed(speed);

  // The playhead is outside what has arrived (or there is no URL yet).
  const spinning = source.loading || (state.waiting && !isBuffered(state.time, state.buffered));
  const classes = ["video-player", state.playing && "video-player--playing", state.started && "video-player--started", commenting && "video-player--commenting", className].filter(Boolean).join(" ");
  const { failure } = source;
  return (
    <span
      ref={host}
      {...(failure
        ? { className: `video-player video-player--failed ${className}`, ...failedCardAttrs(failure, name, path) }
        : { className: classes, tabIndex: 0, "aria-label": `Video ${name}`, onKeyDown })}
      role="group"
    >
      {failure ? (
        <>
          <VideoFailedCard failure={failure} onRetry={onRetry} name={name} path={path} label={label} href={source.mode === "direct" ? source.directUrl : null} onOpenFile={onOpenFile}>
            {slots?.caption}
          </VideoFailedCard>
          {/* Unsent comment text stays reachable. */}
          {slots?.below}
          {slots?.after}
        </>
      ) : (
        <>
          {/* The kit's layer lies over the stage; its box goes right after it, inside the frame. */}
          <span className="video-player__frame">
            <span className="video-player__stage">
              <span className="video-player__screen">
                <video
                  {...state.videoEvents}
                  {...longPress.handlers}
                  key={source.generation}
                  ref={setVideo}
                  className="video-player__video"
                  // Before `src`: a CORS ticket URL keeps the canvas readable for stills.
                  {...(source.mode === "ticket" ? { crossOrigin: "anonymous" as const } : {})}
                  {...(src ? { src } : {})}
                  preload="metadata"
                  muted
                  playsInline
                  onCanPlay={() => state.setWaiting(false)}
                onTimeUpdate={(e) => {
                  state.videoEvents.onTimeUpdate?.(e);
                  const v = e.currentTarget;
                  if (!v.paused && !v.seeking) source.handlePlayed(v.currentTime);
                }}
                  onError={onError}
                  onClick={() => !longPress.swallowClick() && toggle()}
                  onContextMenu={(e) => isCoarse() && e.preventDefault()}
                />
                <span className="video-player__big" aria-hidden>
                  <Play size={22} strokeWidth={1.5} />
                </span>
                {spinning ? <span className="video-player__spinner" role="status" aria-label="Loading video" /> : null}
                {state.duration > 0 ? <span className="video-player__dur">{formatClock(state.duration)}</span> : null}
              </span>
              {slots?.overlay}
            </span>
            {slots?.below}
          </span>
          {slots?.after}
          <VideoTimeline
            time={state.time}
            duration={state.duration}
            buffered={state.buffered}
            comments={timeline}
            onSeek={seek}
            onScrubStart={() => {
              resumeAfterScrub.current = state.playing;
              video.current?.pause();
            }}
            onScrubEnd={() => resumeAfterScrub.current && play()}
          />
          <VideoControls
            playing={state.playing}
            time={state.time}
            duration={state.duration}
            muted={state.muted}
            rate={state.rate}
            speedRef={speed}
            onToggle={toggle}
            onRate={(rate) => {
              if (video.current) video.current.playbackRate = rate;
              state.setRate(rate);
            }}
            onMute={() => {
              if (video.current) video.current.muted = !video.current.muted;
            }}
            onFullscreen={fullscreen}
          />
          <VideoCaption name={name} path={path} label={label} href={source.mode === "direct" ? source.directUrl : null} onOpenFile={onOpenFile}>
            {slots?.caption}
          </VideoCaption>
        </>
      )}
    </span>
  );
}
