import { useCallback, useEffect, useRef, type RefObject } from "react";
import { useMapViewStore, type MapCamera } from "@/store/mapViewStore";
import type { Rect } from "../model/types";
import { tween } from "../motion/tween";
import {
  clampZoom,
  homeCamera,
  labelScale,
  zoomAt,
  zoomClasses,
} from "./camera";

export interface UseCameraOptions {
  mapKey: string;
  box: Rect;
  viewport: { w: number; h: number };
  narrow: boolean;
  scopeKind: "project" | "space" | "vibe";
  cvRef: RefObject<HTMLDivElement | null>;
  worldRef: RefObject<HTMLDivElement | null>;
  zoomPctRef?: RefObject<HTMLSpanElement | null>;
  onZoomText?: (pct: number) => void;
  onUserMove?: () => void;
  /** The viewport is the real one and the map has been drawn: a re-home from here on glides. */
  live?: boolean;
}

export interface CameraControls {
  zoomIn: () => void;
  zoomOut: () => void;
  glideTo: (x: number, y: number, z?: number, home?: boolean) => void;
  jumpTo: (x: number, y: number, z: number, home?: boolean) => void;
  getCamera: () => MapCamera;
  /** Stop a running glide where it is. */
  stop: () => void;
  /** One frame of a motion driven from outside (the pane slide). Not saved until `persist`. */
  setFrame: (camera: MapCamera) => void;
  persist: () => void;
}

/**
 * Imperative camera controller: writes CSS `transform`, `--k`, and `data-zoom` directly
 * to refs so panning and zooming never trigger React re-renders.
 */
export function useCamera({
  mapKey,
  box,
  viewport,
  narrow,
  scopeKind,
  cvRef,
  worldRef,
  zoomPctRef,
  onZoomText,
  onUserMove,
  live = false,
}: UseCameraOptions): CameraControls {
  const onUserMoveRef = useRef(onUserMove);
  onUserMoveRef.current = onUserMove;
  const onZoomTextRef = useRef(onZoomText);
  onZoomTextRef.current = onZoomText;
  const initial =
    useMapViewStore.getState().cameraByMap[mapKey] ?? homeCamera(box, viewport, narrow, scopeKind);
  const camRef = useRef<MapCamera>(initial);
  const cancelGlideRef = useRef<(() => void) | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMapKeyRef = useRef(mapKey);
  const liveRef = useRef(live);
  liveRef.current = live;

  const applyCam = useCallback(() => {
    const c = camRef.current;
    const world = worldRef.current;
    const cv = cvRef.current;
    if (world) {
      world.style.transform = `translate(${c.x}px, ${c.y}px) scale(${c.z})`;
      world.style.setProperty("--k", labelScale(c.z).toFixed(2));
      // Not a class: React owns `className` and would wipe it on its next change.
      const { mid, far } = zoomClasses(c.z);
      world.dataset.zoom = far ? "mid far" : mid ? "mid" : "";
    }
    if (cv) {
      const g = `${16 * Math.max(1, c.z)}px`;
      cv.style.backgroundSize = `${g} ${g}`;
      cv.style.backgroundPosition = `${c.x}px ${c.y}px`;
    }
    const pct = Math.round(c.z * 100);
    if (zoomPctRef?.current) {
      zoomPctRef.current.textContent = `${pct}%`;
    }
    onZoomTextRef.current?.(pct);
  }, [cvRef, worldRef, zoomPctRef]);

  const persistNow = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    useMapViewStore.getState().setCamera(mapKey, { ...camRef.current });
  }, [mapKey]);

  const schedulePersist = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      useMapViewStore.getState().setCamera(mapKey, { ...camRef.current });
    }, 180);
  }, [mapKey]);

  const stop = useCallback(() => {
    cancelGlideRef.current?.();
    cancelGlideRef.current = null;
  }, []);

  const setFrame = useCallback(
    (camera: MapCamera) => {
      camRef.current = camera;
      applyCam();
    },
    [applyCam],
  );

  const jumpTo = useCallback(
    (x: number, y: number, z: number, home = false) => {
      stop();
      camRef.current = { x, y, z: clampZoom(z), home };
      applyCam();
      persistNow();
    },
    [applyCam, persistNow, stop],
  );

  const glideTo = useCallback(
    (x: number, y: number, z?: number, home = false) => {
      const start = { ...camRef.current };
      const targetZ = z !== undefined ? clampZoom(z) : start.z;
      stop();
      camRef.current.home = home;
      // Saved up front: a map left mid-glide comes back where it was going, as it is already counted as framed.
      useMapViewStore.getState().setCamera(mapKey, { x, y, z: targetZ, home });
      cancelGlideRef.current = tween(
        (e) =>
          setFrame(
            e === 1
              ? { x, y, z: targetZ, home }
              : {
                  x: start.x + (x - start.x) * e,
                  y: start.y + (y - start.y) * e,
                  z: start.z + (targetZ - start.z) * e,
                  home,
                },
          ),
        persistNow,
      );
    },
    [mapKey, setFrame, persistNow, stop],
  );

  // Cancel any running glide and flush pending wheel-pan saves on unmount.
  useEffect(() => {
    return () => {
      cancelGlideRef.current?.();
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        useMapViewStore.getState().setCamera(lastMapKeyRef.current, { ...camRef.current });
      }
    };
  }, []);

  // Restore saved camera on mapKey switch, or re-home when `home` is still true.
  useEffect(() => {
    if (lastMapKeyRef.current !== mapKey) {
      const prevKey = lastMapKeyRef.current;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        useMapViewStore.getState().setCamera(prevKey, { ...camRef.current });
      }
      stop();
      lastMapKeyRef.current = mapKey;
      const saved = useMapViewStore.getState().cameraByMap[mapKey];
      camRef.current = saved ?? homeCamera(box, viewport, narrow, scopeKind);
      applyCam();
      return;
    }
    if (camRef.current.home) {
      const next = homeCamera(box, viewport, narrow, scopeKind);
      const c = camRef.current;
      if (liveRef.current && (next.x !== c.x || next.y !== c.y || next.z !== c.z)) {
        glideTo(next.x, next.y, next.z, true);
        return;
      }
      camRef.current = next;
    }
    applyCam();
  }, [mapKey, box, viewport, narrow, scopeKind, applyCam, glideTo, stop]);

  // Pointer pan, two-finger pinch, spacebar pan, and wheel pan/zoom.
  useEffect(() => {
    const cv = cvRef.current;
    if (!cv) return undefined;

    const ptr = new Map<number, [number, number]>();
    let gesture:
      | { t: "pan"; sx: number; sy: number; cx: number; cy: number; on: boolean; touch?: boolean }
      | { t: "pinch"; d: number; z: number; mx: number; my: number }
      | null = null;
    let spaceHeld = false;
    let ateClick = false;

    const onKeyDown = (e: KeyboardEvent) => {
      // A pan that ended off its target leaves a click to be eaten: not the one Enter makes.
      if (e.key === "Enter") ateClick = false;
      if (e.code === "Space" && !e.repeat) {
        const active = document.activeElement;
        if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || (active as HTMLElement).isContentEditable)) {
          return;
        }
        spaceHeld = true;
        cv.classList.add("is-space");
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        spaceHeld = false;
        cv.classList.remove("is-space");
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      ateClick = false;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".map-tools, .map-find")) return;
      stop();
      ptr.set(e.pointerId, [e.clientX, e.clientY]);

      const c = camRef.current;
      if (ptr.size === 2) {
        const [a, b] = [...ptr.values()];
        gesture = {
          t: "pinch",
          d: Math.max(1, Math.hypot(a![0] - b![0], a![1] - b![1])),
          z: c.z,
          mx: (a![0] + b![0]) / 2,
          my: (a![1] + b![1]) / 2,
        };
        ateClick = true;
        return;
      }

      if (e.pointerType === "touch") {
        gesture = { t: "pan", sx: e.clientX, sy: e.clientY, cx: c.x, cy: c.y, on: false, touch: true };
        return;
      }

      const isMiddleOrRight = e.button === 1 || e.button === 2;
      const isEmptyLeft = e.button === 0 && (spaceHeld || !target?.closest("button, a, [data-agent], [data-place], [data-fold]"));
      if (isMiddleOrRight || isEmptyLeft) {
        if (isMiddleOrRight || spaceHeld) e.preventDefault();
        gesture = { t: "pan", sx: e.clientX, sy: e.clientY, cx: c.x, cy: c.y, on: false };
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (ptr.has(e.pointerId)) ptr.set(e.pointerId, [e.clientX, e.clientY]);
      if (!gesture) return;

      if (gesture.t === "pinch") {
        if (ptr.size < 2) return;
        const [a, b] = [...ptr.values()];
        const d = Math.max(1, Math.hypot(a![0] - b![0], a![1] - b![1]));
        const mx = (a![0] + b![0]) / 2;
        const my = (a![1] + b![1]) / 2;
        const r = cv.getBoundingClientRect();
        camRef.current = {
          ...camRef.current,
          x: camRef.current.x + (mx - gesture.mx),
          y: camRef.current.y + (my - gesture.my),
        };
        gesture.mx = mx;
        gesture.my = my;
        camRef.current = zoomAt(camRef.current, (gesture.z * d) / gesture.d, mx - r.left, my - r.top);
        onUserMoveRef.current?.();
        applyCam();
        return;
      }

      const dx = e.clientX - gesture.sx;
      const dy = e.clientY - gesture.sy;
      if (!gesture.on && Math.hypot(dx, dy) < (gesture.touch ? 8 : 4)) return;
      if (!gesture.on) {
        gesture.on = true;
        ateClick = true;
        cv.classList.add("is-panning");
      }
      onUserMoveRef.current?.();
      camRef.current = {
        ...camRef.current,
        x: gesture.cx + dx,
        y: gesture.cy + dy,
        home: false,
      };
      applyCam();
    };

    const onPointerUp = (e: PointerEvent) => {
      ptr.delete(e.pointerId);
      const g = gesture;
      if (!g) return;
      if (g.t === "pinch") {
        if (ptr.size === 0) {
          gesture = null;
          persistNow();
        } else {
          const p = [...ptr.values()][0]!;
          gesture = {
            t: "pan",
            sx: p[0],
            sy: p[1],
            cx: camRef.current.x,
            cy: camRef.current.y,
            on: true,
            touch: true,
          };
        }
        return;
      }
      gesture = null;
      cv.classList.remove("is-panning");
      if (g.on) persistNow();
    };

    const onClickCapture = (e: MouseEvent) => {
      if (ateClick) {
        ateClick = false;
        e.stopPropagation();
        e.preventDefault();
      }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      stop();
      onUserMoveRef.current?.();
      const u = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) {
        const r = cv.getBoundingClientRect();
        const factor = Math.exp(-e.deltaY * u * (Math.abs(e.deltaY) < 40 ? 0.01 : 0.0025));
        camRef.current = zoomAt(camRef.current, camRef.current.z * factor, e.clientX - r.left, e.clientY - r.top);
      } else {
        const dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * u;
        const dy = (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * u;
        camRef.current = {
          ...camRef.current,
          x: camRef.current.x - dx,
          y: camRef.current.y - dy,
          home: false,
        };
      }
      applyCam();
      schedulePersist();
    };

    const onScroll = () => {
      cv.scrollLeft = 0;
      cv.scrollTop = 0;
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    };

    cv.addEventListener("pointerdown", onPointerDown);
    cv.addEventListener("mousedown", onMouseDown);
    cv.addEventListener("contextmenu", onContextMenu);
    cv.addEventListener("click", onClickCapture, true);
    cv.addEventListener("wheel", onWheel, { passive: false });
    cv.addEventListener("scroll", onScroll);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);

    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      cv.removeEventListener("pointerdown", onPointerDown);
      cv.removeEventListener("mousedown", onMouseDown);
      cv.removeEventListener("contextmenu", onContextMenu);
      cv.removeEventListener("click", onClickCapture, true);
      cv.removeEventListener("wheel", onWheel);
      cv.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [cvRef, applyCam, persistNow, schedulePersist, stop]);

  const zoomBy = useCallback(
    (factor: number) => {
      onUserMoveRef.current?.();
      const c = camRef.current;
      const next = zoomAt(c, c.z * factor, viewport.w / 2, viewport.h / 2);
      glideTo(next.x, next.y, next.z);
    },
    [viewport, glideTo],
  );

  return {
    zoomIn: useCallback(() => zoomBy(1.25), [zoomBy]),
    zoomOut: useCallback(() => zoomBy(0.8), [zoomBy]),
    glideTo,
    jumpTo,
    getCamera: useCallback(() => camRef.current, []),
    stop,
    setFrame,
    persist: persistNow,
  };
}
