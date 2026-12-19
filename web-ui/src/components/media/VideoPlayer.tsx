import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Expand, ExternalLink, FileVideo, Pause, Play, Volume2, VolumeX } from "lucide-react";
import type { ApiInstance } from "@/api";
import { apiFetch, fileBase, tauriToken } from "@/api/client";
import { ApiError } from "@/api/errors";
import { ensureArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import type { FileScope } from "@/api/types";
import { videoFilePath } from "@/lib/videoFile";
import "./videoPlayer.css";

export const VIDEO_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const LONG_PRESS_MS = 500;
/** Same text as a chat image outside the root that is not a registered artifact (`ChatImage` REASON_TEXT.notArtifact). */
export const VIDEO_NOT_ARTIFACT_TEXT = "Not shown — run `vst artifact add <path>`";
/** Automatic re-fetches per mount when the scope's artifact rows change (the Retry button refills it). */
const AUTO_RETRIES = 3;

/** Module singleton: the one video that is playing. Starting another pauses it. */
let playing: HTMLVideoElement | null = null;
export function claimPlayback(el: HTMLVideoElement): void {
  if (playing && playing !== el) playing.pause();
  playing = el;
}
export function releasePlayback(el: HTMLVideoElement): void {
  if (playing === el) playing = null;
}

/** Blob mode cache: one object URL per file, shared only by concurrently mounted players. Revoked on the last release (no idle retention, so a changed file is never served stale). */
interface BlobEntry { url: string; refs: number }
const blobCache = new Map<string, BlobEntry>();
const blobInflight = new Map<string, Promise<string>>();
/** Resolves an object URL for `key` and takes a reference on it (pair with `releaseBlob`). */
function acquireBlob(key: string, fetcher: () => Promise<Blob>): Promise<string> {
  const hit = blobCache.get(key);
  if (hit) {
    hit.refs += 1;
    return Promise.resolve(hit.url);
  }
  let p = blobInflight.get(key);
  if (!p) {
    p = fetcher()
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        blobCache.set(key, { url, refs: 0 });
        return url;
      })
      .finally(() => blobInflight.delete(key));
    blobInflight.set(key, p);
  }
  return p.then((url) => {
    const e = blobCache.get(key);
    if (e) e.refs += 1;
    return url;
  });
}
function releaseBlob(key: string): void {
  const e = blobCache.get(key);
  if (!e) return;
  e.refs -= 1;
  if (e.refs <= 0) {
    URL.revokeObjectURL(e.url);
    blobCache.delete(key);
  }
}
/** Test hook: drop every cached object URL. */
export function clearVideoBlobCache(): void {
  for (const e of blobCache.values()) URL.revokeObjectURL(e.url);
  blobCache.clear();
}

/** Bearer auth can't ride on a <video> request, and the mock/demo API has no daemon to stream from. */
function needsBlob(): boolean {
  if (tauriToken()) return true;
  return import.meta.env.VITE_USE_MOCK === "true" || (globalThis as { __VST_DEMO_API__?: unknown }).__VST_DEMO_API__ != null;
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const isCoarse = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

interface WebkitVideo extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
}

export interface VideoPlayerProps {
  api: ApiInstance | null;
  /** Worktree id, or the project id for a direct session. */
  scopeId: string | null;
  scope: FileScope;
  path: string;
  /** Path is outside the root (read gate: root or live artifact) — same rule as `getFileBlob`. */
  absolute?: boolean;
  /** Fallback card "Open file"; without it the card links to the raw file. */
  onOpenFile?: () => void;
  /** The agent's own link text; shown as the caption in place of the file name. */
  label?: ReactNode;
  className?: string;
}

/**
 * Inline video. Never autoplays, loads metadata only, starts muted. All markup is span/button so it is valid
 * inside a markdown `<p>`. Bytes come from the daemon's byte-range file route (direct URL, cookie auth), or from
 * `getFileBlob` when a Bearer token is needed.
 */
export function VideoPlayer(props: VideoPlayerProps) {
  // A new file starts from clean state (no stale failure / attempt / blob after a path change).
  return <VideoPlayerInner key={`${props.scope}|${props.scopeId}|${props.absolute ? 1 : 0}|${props.path}`} {...props} />;
}

function VideoPlayerInner({ api, scopeId, scope, path, absolute = false, onOpenFile, label, className }: VideoPlayerProps) {
  const name = path.split("/").pop() || path;
  const rel = videoFilePath(path, absolute);
  const directUrl = scopeId ? `${fileBase(scope, scopeId)}/files/${rel}` : null;
  const blobMode = needsBlob();
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ size: number | null; notArtifact?: boolean } | null>(null);
  // Bumped by Retry / a change of the artifact rows: re-reads the file (blob) or re-mounts the <video> (direct).
  const [attempt, setAttempt] = useState(0);

  // Callback refs: the host / <video> are re-created after Retry, so effects follow the live elements.
  const [hostEl, setHostEl] = useState<HTMLSpanElement | null>(null);
  const video = useRef<WebkitVideo | null>(null);
  const setVideo = useCallback((node: WebkitVideo | null) => {
    if (!node && video.current) releasePlayback(video.current);
    video.current = node;
  }, []);
  const select = useRef<HTMLSelectElement>(null);
  const wantPlay = useRef(false);
  const blobKey = `${scope}|${scopeId}|${absolute ? path : rel}`;
  const [isPlaying, setIsPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(true);
  const [rate, setRate] = useState(1);
  const pressTimer = useRef<number | null>(null);
  const pressed = useRef(false);

  // Blob mode: nothing is fetched until the user presses play (a card is shown until then). Shared, ref-counted URL.
  const [loading, setLoading] = useState(false);
  const held = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (held.current) releaseBlob(held.current);
      held.current = null;
    };
  }, []);
  const loadBlob = useCallback(() => {
    if (!blobMode || !api || !scopeId || blobUrl || loading) return;
    setLoading(true);
    const key = blobKey;
    acquireBlob(key, () => api.getFileBlob(scopeId, absolute ? path : rel, scope, absolute ? { absolute: true } : undefined))
      .then((url) => {
        if (!alive.current) return releaseBlob(key);
        held.current = key;
        setBlobUrl(url);
      })
      // 413/422 (over the 50 MB cap), 403/404 and network errors all land on the same fallback card.
      .catch((e: unknown) => {
        // Outside the root the daemon answers 403 for anything but a live artifact: same rule as chat images.
        if (alive.current) setFailed({ size: null, notArtifact: absolute && e instanceof ApiError && e.status === 403 });
      })
      .finally(() => alive.current && setLoading(false));
  }, [blobMode, api, scopeId, blobUrl, loading, blobKey, absolute, path, rel, scope]);
  // Retry / artifact-rows refresh re-reads the file right away (the user already asked for it).
  useEffect(() => {
    if (attempt > 0 && blobMode) {
      wantPlay.current = true;
      loadBlob();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);
  // Once the bytes are there, start the playback that asked for them.
  useEffect(() => {
    if (blobUrl && wantPlay.current) {
      wantPlay.current = false;
      void video.current?.play()?.catch(() => undefined);
    }
  }, [blobUrl]);

  // A refused absolute path may become playable when the agent runs `vst artifact add` afterwards.
  const notArtifact = failed?.notArtifact === true;
  const rows = useArtifactsStore((s) => {
    const st = notArtifact && scopeId ? s.byScope[scopeId] : undefined;
    return st?.status === "ready" ? st.rows : undefined;
  });
  useEffect(() => {
    if (notArtifact && api && scopeId && typeof api.listArtifacts === "function") {
      ensureArtifactScope(api, scope === "project" ? "project" : "worktree", scopeId);
    }
  }, [notArtifact, api, scopeId, scope]);
  const baseline = useRef<{ rows: unknown; used: number }>({ rows: undefined, used: 0 });
  useEffect(() => {
    if (!notArtifact) {
      baseline.current = { rows: undefined, used: baseline.current.used };
      return;
    }
    if (!rows) return;
    if (baseline.current.rows === undefined) {
      baseline.current.rows = rows;
      return;
    }
    if (rows === baseline.current.rows || baseline.current.used >= AUTO_RETRIES) return;
    baseline.current = { rows: undefined, used: baseline.current.used + 1 };
    setFailed(null);
    setAttempt((n) => n + 1);
  }, [notArtifact, rows]);
  const retry = () => {
    baseline.current = { rows: undefined, used: 0 };
    setFailed(null);
    setAttempt((n) => n + 1);
  };

  // Scrolling away pauses. Follows the live host element (it is re-created after Retry).
  useEffect(() => {
    if (!hostEl || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => !e.isIntersecting)) video.current?.pause();
    });
    io.observe(hostEl);
    return () => io.disconnect();
  }, [hostEl]);

  const onVideoError = useCallback(() => {
    // The element can't tell 413/422 (> 50 MB) from an unplayable codec; ask the route for a size (best effort).
    const settle = (size: number | null, notArtifact = false) => setFailed({ size, notArtifact });
    if (blobMode || !directUrl) return settle(null);
    apiFetch(directUrl, { method: "HEAD" })
      .then((res) => {
        if (res.status === 403 && absolute) return settle(null, true);
        const len = Number(res.headers.get("content-length"));
        settle(res.ok && Number.isFinite(len) && len > 0 ? len : null);
      })
      .catch(() => settle(null));
  }, [blobMode, directUrl, absolute]);

  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (blobMode && !blobUrl) {
      wantPlay.current = true;
      loadBlob();
    } else if (v.paused) void v.play()?.catch(() => undefined);
    else v.pause();
  }, [blobMode, blobUrl, loadBlob]);

  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    const t = e.target as HTMLElement;
    if (e.key === " " && !(t instanceof HTMLButtonElement) && !(t instanceof HTMLInputElement)) {
      e.preventDefault();
      toggle();
    }
  };

  const fullscreen = () => {
    const v = video.current;
    if (!v) return;
    if (isCoarse() && v.webkitEnterFullscreen) v.webkitEnterFullscreen();
    else if (document.fullscreenElement) void document.exitFullscreen();
    else void hostEl?.requestFullscreen?.();
  };

  const clearPress = () => {
    if (pressTimer.current != null) window.clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.pointerType === "mouse" || !isCoarse()) return;
    pressed.current = false;
    clearPress();
    pressTimer.current = window.setTimeout(() => {
      const sel = select.current;
      let opened = false;
      try {
        if (sel && typeof sel.showPicker === "function") {
          sel.showPicker();
          opened = true;
        }
      } catch {
        /* fall through to focus/click */
      }
      if (!opened && sel) {
        try {
          sel.focus();
          sel.click();
          opened = true;
        } catch {
          /* no picker could be opened */
        }
      }
      // Only swallow the following click when a picker actually opened.
      pressed.current = opened;
    }, LONG_PRESS_MS);
  };
  const onSurfaceClick = () => {
    if (pressed.current) {
      pressed.current = false;
      return;
    }
    toggle();
  };

  if (failed?.notArtifact) {
    return (
      <span className={`video-player video-player--failed ${className ?? ""}`} role="group" aria-label={`${name}: ${VIDEO_NOT_ARTIFACT_TEXT}`} title={path.slice(0, 200)}>
        <span className="video-player__screen video-player__screen--msg">{VIDEO_NOT_ARTIFACT_TEXT}</span>
        <span className="video-player__caption">
          <FileVideo size={14} aria-hidden />
          <span className="video-player__name">{label ?? name}</span>
          <button type="button" className="video-player__ghost video-player__ghost--text" onClick={retry}>Retry</button>
        </span>
      </span>
    );
  }
  if (failed) {
    return (
      <span className={`video-player video-player--failed ${className ?? ""}`} role="group" aria-label={`Video ${name} can't be played`}>
        <span className="video-player__screen video-player__screen--msg">Can't play this video</span>
        <span className="video-player__caption">
          <FileVideo size={14} aria-hidden />
          <span className="video-player__name" title={path}>{label ?? name}</span>
          {failed.size != null ? <span className="video-player__size">{formatBytes(failed.size)}</span> : null}
          {onOpenFile ? (
            <button type="button" className="video-player__ghost" aria-label="Open file" title="Open file" onClick={onOpenFile}>
              <ExternalLink size={14} aria-hidden />
            </button>
          ) : directUrl ? (
            <a className="video-player__ghost" aria-label="Open file" title="Open file" href={directUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={14} aria-hidden />
            </a>
          ) : null}
        </span>
      </span>
    );
  }

  const src = blobMode ? blobUrl : directUrl;
  // A blob URL is revocable, so it never backs an open-in-new-tab link; blob mode opens the file in-app instead.
  const openHref = blobMode ? null : src;
  const pct = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0;
  return (
    <span ref={setHostEl} className={`video-player${isPlaying ? " video-player--playing" : ""} ${className ?? ""}`} tabIndex={0} role="group" aria-label={`Video ${name}`} onKeyDown={onKeyDown}>
      <span className="video-player__screen">
      <video
        key={attempt}
        ref={setVideo}
        className="video-player__video"
        {...(src ? { src } : {})}
        preload="metadata"
        muted
        playsInline
        onClick={onSurfaceClick}
        onPointerDown={onPointerDown}
        onPointerUp={clearPress}
        onPointerLeave={clearPress}
        onPointerCancel={clearPress}
        onContextMenu={(e) => isCoarse() && e.preventDefault()}
        onError={onVideoError}
        onPlay={(e) => {
          const el = e.currentTarget;
          claimPlayback(el);
          setIsPlaying(true);
        }}
        onPause={(e) => {
          releasePlayback(e.currentTarget);
          setIsPlaying(false);
        }}
        onEnded={() => setIsPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onDurationChange={(e) => setDuration(e.currentTarget.duration)}
        onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
        onRateChange={(e) => setRate(e.currentTarget.playbackRate)}
      />
      <span className="video-player__big" aria-hidden>
        <Play size={22} strokeWidth={1.5} />
      </span>
      {duration > 0 ? <span className="video-player__dur">{formatClock(duration)}</span> : null}
      </span>
      <span className="video-player__controls">
        <button type="button" className="video-player__btn" aria-label={isPlaying ? "Pause" : "Play"} onClick={toggle}>
          {isPlaying ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
        </button>
        <span className="video-player__time"><span className="sr-only">Elapsed </span>{formatClock(time)}</span>
        <span className="video-player__track">
          <span className="video-player__fill" style={{ width: `${pct}%` }} aria-hidden />
          <input
            type="range"
            className="video-player__scrub"
            aria-label="Seek"
            min={0}
            max={duration > 0 ? duration : 0}
            step="any"
            value={Math.min(time, duration || 0)}
            onChange={(e) => {
              const t = Number(e.target.value);
              if (video.current) video.current.currentTime = t;
              setTime(t);
            }}
          />
        </span>
        <span className="video-player__time"><span className="sr-only">Duration </span>{formatClock(duration)}</span>
        <select
          ref={select}
          className="video-player__speed"
          aria-label="Playback speed"
          value={String(rate)}
          onChange={(e) => {
            const r = Number(e.target.value);
            if (video.current) video.current.playbackRate = r;
            setRate(r);
          }}
        >
          {[...new Set<number>([...VIDEO_SPEEDS, rate])].sort((x, y) => x - y).map((r) => (
            <option key={r} value={String(r)}>{r}x</option>
          ))}
        </select>
        <button
          type="button"
          className="video-player__btn"
          aria-label={muted ? "Unmute" : "Mute"}
          aria-pressed={!muted}
          onClick={() => {
            if (video.current) video.current.muted = !video.current.muted;
          }}
        >
          {muted ? <VolumeX size={15} aria-hidden /> : <Volume2 size={15} aria-hidden />}
        </button>
        <button type="button" className="video-player__btn" aria-label="Fullscreen" onClick={fullscreen}>
          <Expand size={15} aria-hidden />
        </button>
      </span>
      <span className="video-player__caption">
        <FileVideo size={14} aria-hidden />
        <span className="video-player__name" title={path}>{label ?? name}</span>
        {openHref ? (
          <a className="video-player__ghost" aria-label="Open in new tab" title="Open in new tab" href={openHref} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={14} aria-hidden />
          </a>
        ) : onOpenFile ? (
          <button type="button" className="video-player__ghost" aria-label="Open file" title="Open file" onClick={onOpenFile}>
            <ExternalLink size={14} aria-hidden />
          </button>
        ) : null}
      </span>
    </span>
  );
}
