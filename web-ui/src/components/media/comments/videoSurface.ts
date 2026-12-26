import type { CommentPathKind, RegionTarget } from "@/api/types";
import type { CommentSurface } from "@/components/comments/surface";
import { captureFrame } from "./captureFrame";
import { contentBox, fromRegion, toRegion } from "./contentBox";

/** A pin shows within this distance of its time. */
const NEAR_MS = 350;
const FREEZE_TIMEOUT_MS = 3000;
/** A playhead this close to a comment's time shows its frame: less than one frame apart at up to 50 fps. */
const SAME_FRAME_MS = 20;
/** `SurfaceHit.data` of the one thing the keyboard can outline: the whole frame. */
const FRAME = "frame";
/** Media events don't bubble: listened on the host in the capture phase, so a replaced `<video>` is still heard. */
const CHANGE_EVENTS = ["seeking", "seeked", "timeupdate", "play", "pause", "loadedmetadata", "loadeddata"];
const READY_EVENTS = ["seeked", "loadeddata", "canplay"];

export interface VideoSurface extends CommentSurface {
  /** A still of the frame on screen if it is the one at `timeMs`, else null. Never seeks. */
  frameAt(timeMs: number): Promise<Blob | null>;
  /** The element has no picture yet, so nothing can be placed on it. */
  loading(): boolean;
  /** Loaded and at rest, and the video ends before `timeMs`: that frame can't be shown. */
  pastEnd(timeMs: number): boolean;
}

export interface VideoSurfaceOptions {
  key: string;
  pathKind: CommentPathKind;
  openedBy?: string;
  /** An element that contains the `<video>` for the player's whole life. */
  host: () => HTMLElement | null;
  video: () => HTMLVideoElement | null;
  /** The playhead in seconds; before the video has a source, the time it will start at. */
  currentTime: () => number;
  /** Give the video a source if it has none yet. */
  load: () => void;
  /** Seek, loading first when needed. */
  seek: (seconds: number) => void;
}

/** The picture's rectangle in viewport pixels, or null before its size is known. */
function pictureBox(video: HTMLVideoElement | null) {
  if (!video?.videoWidth || !video.videoHeight) return null;
  return contentBox(video.getBoundingClientRect(), { width: video.videoWidth, height: video.videoHeight });
}

/** Resolves once `ready()` holds, or after the timeout. */
function whenReady(host: HTMLElement, ready: () => boolean): Promise<void> {
  if (ready()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      READY_EVENTS.forEach((name) => host.removeEventListener(name, check, true));
      resolve();
    };
    const check = () => {
      if (ready()) done();
    };
    const timer = window.setTimeout(done, FREEZE_TIMEOUT_MS);
    READY_EVENTS.forEach((name) => host.addEventListener(name, check, true));
  });
}

export function createVideoSurface(options: VideoSurfaceOptions): VideoSurface {
  const { key, pathKind, openedBy, host, video, currentTime, load, seek } = options;
  /** When the captured picture was taken, so the target says the same moment. */
  let shotMs: number | null = null;

  /** Pause on a 0.1 s step and wait (up to the timeout) for that frame. */
  const settle = async () => {
    const el = video();
    const root = host();
    if (!el || !root) return;
    el.pause();
    load();
    const snapped = Math.round(currentTime() * 10) / 10;
    const ready = () => {
      const now = video();
      return !!now && now.readyState >= 2 && !now.seeking;
    };
    if (ready() && el.currentTime === snapped) return;
    // Seeking (even to the same time) also makes a metadata-only video fetch the frame.
    seek(snapped);
    // A video that had no source yet stops at its metadata: seek again once that is in.
    const fetchFrame = () => {
      const now = video();
      if (now && now.readyState === 1 && !now.seeking) now.currentTime = snapped;
    };
    root.addEventListener("loadedmetadata", fetchFrame, true);
    await whenReady(root, ready);
    root.removeEventListener("loadedmetadata", fetchFrame, true);
  };

  return {
    kind: "video",
    key,
    openedBy,
    hitTest: () => null,
    rectOf({ target }) {
      const el = video();
      const box = pictureBox(el);
      if (!el || !box || target.kind !== "video" || Math.abs(el.currentTime * 1000 - (target.timeMs ?? 0)) > NEAR_MS) return null;
      const rect = fromRegion(target.region, box);
      return new DOMRect(rect.left, rect.top, rect.width, rect.height);
    },
    // A video has no elements: Tab outlines the frame, Enter comments on it.
    step(_from, direction) {
      const box = pictureBox(video());
      if (!box || direction === "parent" || direction === "child") return null;
      return { rect: new DOMRect(box.left, box.top, box.width, box.height), name: "Frame", data: FRAME };
    },
    targetFor({ rect, point, hit }) {
      const el = video();
      const box = pictureBox(el);
      const timeMs = shotMs ?? Math.round(currentTime() * 1000);
      shotMs = null;
      // Nothing to point at yet: the kit asks to pick again and keeps the text.
      if (!el || !box) throw new Error("video has no picture");
      const target: RegionTarget = { kind: "video", key, pathKind, timeMs };
      const size = { w: el.videoWidth, h: el.videoHeight };
      // No region = the whole frame.
      return hit?.data === FRAME ? { ...target, size } : { ...target, region: toRegion(rect, box, point === true), size };
    },
    subscribe(onChange) {
      const el = host();
      if (!el) return () => undefined;
      CHANGE_EVENTS.forEach((name) => el.addEventListener(name, onChange, true));
      window.addEventListener("scroll", onChange, true);
      document.addEventListener("fullscreenchange", onChange);
      const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onChange);
      observer?.observe(el);
      return () => {
        CHANGE_EVENTS.forEach((name) => el.removeEventListener(name, onChange, true));
        window.removeEventListener("scroll", onChange, true);
        document.removeEventListener("fullscreenchange", onChange);
        observer?.disconnect();
      };
    },
    reveal({ target }) {
      video()?.pause();
      if (target.kind === "video" && target.timeMs != null) seek(target.timeMs / 1000);
    },
    // A second pick in the same box does not freeze again: wait for its frame here.
    async capture() {
      await settle();
      const el = video();
      if (!el) return null;
      shotMs = Math.round(el.currentTime * 1000);
      return captureFrame(el);
    },
    freeze: settle,
    loading: () => !pictureBox(video()),
    pastEnd(timeMs) {
      const el = video();
      return !!el && !el.seeking && !!pictureBox(el) && Number.isFinite(el.duration) && timeMs > el.duration * 1000 + NEAR_MS;
    },
    frameAt(timeMs) {
      const el = video();
      if (!el || el.seeking || Math.abs(el.currentTime * 1000 - timeMs) > SAME_FRAME_MS) return Promise.resolve(null);
      // Draws before its first await: the time just checked is the time in the picture.
      return captureFrame(el);
    },
  };
}
