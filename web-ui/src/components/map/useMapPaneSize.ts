import { useCallback, useEffect, useRef } from "react";
import { holdSize } from "@/lib/paneGlide";
import { DEFAULT_MAP_PANE_WIDTH, MIN_MAP_PANE_WIDTH, useMapViewStore } from "@/store/mapViewStore";
import { holdViewport } from "./motion/viewportHold";

/** The stored width as the pane draws it in this window. */
export function clampWidth(w: number): number {
  const maxW = typeof window !== "undefined" ? Math.max(MIN_MAP_PANE_WIDTH, Math.round(window.innerWidth * 0.7)) : 1200;
  return Math.max(MIN_MAP_PANE_WIDTH, Math.min(maxW, Math.round(w)));
}

interface Drag {
  handle: HTMLElement;
  pane: HTMLElement;
  /** Lets a terminal's box go: held at its size while dragging, so it is resized once, on release. */
  release: () => void;
  startX: number;
  startW: number;
  currentW: number;
  maxW: number;
  before: string;
  raf: number;
}

/**
 * The split between the map and `MapAgentPane`. The edge follows the pointer live: the width is written to the DOM
 * once a frame (no React state, no map re-layout, no camera move), saved once on release; double-click resets.
 */
export function useMapPaneSize({ terminal, onStart }: { terminal: boolean; onStart?: () => void }) {
  const storedWidth = useMapViewStore((s) => s.paneWidth);
  const setPaneWidth = useMapViewStore((s) => s.setPaneWidth);
  const dragRef = useRef<Drag | null>(null);

  const width = clampWidth(storedWidth);

  const end = useCallback(
    (keep: boolean) => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      cancelAnimationFrame(drag.raf);
      const moved = drag.currentW !== drag.startW;
      drag.pane.style.width = keep && moved ? `${drag.currentW}px` : drag.before;
      drag.release();
      drag.handle.classList.remove("is-resizing");
      document.documentElement.classList.remove("map-col-resizing");
      if (keep && moved) setPaneWidth(drag.currentW);
      holdViewport("pane-drag", false);
    },
    [setPaneWidth],
  );

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const handle = e.currentTarget;
      handle.setPointerCapture(e.pointerId);
      const pane = handle.parentElement!;
      // The row the pane shares with the map (`.map-slot` draws no box of its own).
      const row = pane.closest<HTMLElement>(".map-view") ?? pane.parentElement;
      const rowW = row?.getBoundingClientRect().width || window.innerWidth;
      const maxW = Math.max(MIN_MAP_PANE_WIDTH, Math.round(rowW * 0.7));
      const rectW = Math.round(pane.getBoundingClientRect().width);
      const startW = Math.max(MIN_MAP_PANE_WIDTH, Math.min(maxW, rectW || useMapViewStore.getState().paneWidth));
      const body = terminal ? pane.querySelector<HTMLElement>(":scope > .map-pane__body") : null;
      const release = body ? holdSize(body) : () => undefined;
      holdViewport("pane-drag", true);
      onStart?.();
      handle.classList.add("is-resizing");
      document.documentElement.classList.add("map-col-resizing");
      dragRef.current = { handle, pane, release, startX: e.clientX, startW, currentW: startW, maxW, before: pane.style.width, raf: 0 };
    },
    [terminal, onStart],
  );

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    drag.currentW = Math.max(MIN_MAP_PANE_WIDTH, Math.min(drag.maxW, Math.round(drag.startW + (drag.startX - e.clientX))));
    drag.raf ||= requestAnimationFrame(() => {
      drag.raf = 0;
      drag.pane.style.width = `${drag.currentW}px`;
    });
  }, []);

  const onPointerUp = useCallback(() => end(true), [end]);
  const onPointerCancel = useCallback(() => end(false), [end]);

  const onDoubleClick = useCallback(() => {
    end(false);
    setPaneWidth(DEFAULT_MAP_PANE_WIDTH);
  }, [end, setPaneWidth]);

  useEffect(() => () => end(false), [end]);

  return {
    width,
    handleProps: {
      role: "separator" as const,
      "aria-orientation": "vertical" as const,
      "aria-label": "Resize agent pane",
      "aria-valuemin": MIN_MAP_PANE_WIDTH,
      "aria-valuenow": width,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onDoubleClick,
    },
  };
}
