/*
 * The map's own keys. They act only while focus is in the map canvas (never the pane, a field, a menu or a
 * dialog): arrows move between the agents, `/` finds, `f` fits, `+`/`-` zoom and Escape steps back to the
 * canvas. Enter is the focused button's own.
 */
import { useEffect, useRef, type RefObject } from "react";
import type { CameraControls } from "./camera/useCamera";
import type { MapLayout } from "./model/types";

interface MapKeysInput {
  layout: Pick<MapLayout, "nodes">;
  viewport: { w: number; h: number };
  controls: Pick<CameraControls, "zoomIn" | "zoomOut" | "glideTo" | "getCamera">;
  onFind?: () => void;
  onFit?: () => void;
  onUserMove?: () => void;
}

const NOT_OURS = 'input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"]';
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
/** How close to the canvas's edge a stop may be before the map brings it in. */
const EDGE = 48;

type Nodes = MapLayout["nodes"];

/** The next agent that way: ahead of `from`, preferring what is straight ahead. */
export function stopToward(nodes: Nodes, from: { x: number; y: number }, [dx, dy]: [number, number]): string | null {
  let best: string | null = null;
  let least = Infinity;
  for (const [id, n] of Object.entries(nodes)) {
    const ahead = (n.x - from.x) * dx + (n.y - from.y) * dy;
    if (ahead < 8) continue;
    const d = ahead + Math.abs((n.x - from.x) * dy - (n.y - from.y) * dx) * 2.2;
    if (d < least) {
      least = d;
      best = id;
    }
  }
  return best;
}

const nearest = (nodes: Nodes, x: number, y: number): string | null =>
  Object.entries(nodes).sort(([, a], [, b]) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0]?.[0] ?? null;

export function useMapKeys(cvRef: RefObject<HTMLElement | null>, input: MapKeysInput): void {
  const latest = useRef(input);
  latest.current = input;

  useEffect(() => {
    const cv = cvRef.current;
    if (!cv) return undefined;

    /** A move by hand that puts a point of the view, given from its corner, in the middle. */
    const bringIn = (x: number, y: number) => {
      const { viewport, controls, onUserMove } = latest.current;
      const cam = controls.getCamera();
      onUserMove?.();
      controls.glideTo(cam.x + viewport.w / 2 - x, cam.y + viewport.h / 2 - y, cam.z);
    };

    /** Tab can land on anything on the map, seen or not. */
    const onFocus = (e: FocusEvent) => {
      const target = e.target as HTMLElement;
      if (target === cv || !target.matches(":focus-visible") || target.closest(NOT_OURS)) return;
      const view = cv.getBoundingClientRect();
      // The browser has already scrolled the canvas to it, and the camera undoes that.
      const box = target.getBoundingClientRect();
      const r = {
        left: box.left + cv.scrollLeft,
        right: box.right + cv.scrollLeft,
        top: box.top + cv.scrollTop,
        bottom: box.bottom + cv.scrollTop,
      };
      if (r.left >= view.left && r.top >= view.top && r.right <= view.right && r.bottom <= view.bottom) return;
      bringIn((r.left + r.right) / 2 - view.left, (r.top + r.bottom) / 2 - view.top);
    };

    /** From a stop: the next one that way. From anything else in the canvas: the one nearest to it. */
    const move = (target: HTMLElement, way: [number, number]) => {
      const { layout, viewport, controls } = latest.current;
      const cam = controls.getCamera();
      const here = target.closest<HTMLElement>("[data-agent]")?.dataset.agent;
      const from = here ? layout.nodes[here] : undefined;
      const id = from
        ? stopToward(layout.nodes, from, way)
        : target === cv || !target.style.left
          ? nearest(layout.nodes, (viewport.w / 2 - cam.x) / cam.z, (viewport.h / 2 - cam.y) / cam.z)
          : nearest(layout.nodes, parseFloat(target.style.left), parseFloat(target.style.top));
      if (!id) return;
      const stop = [...cv.querySelectorAll<HTMLElement>(".map-stop[data-agent]")].find((e) => e.dataset.agent === id);
      stop?.focus({ preventScroll: true });
      const n = layout.nodes[id]!;
      const sx = cam.x + n.x * cam.z;
      const sy = cam.y + n.y * cam.z;
      if (sx >= EDGE && sy >= EDGE && sx <= viewport.w - EDGE && sy <= viewport.h - EDGE) return;
      bringIn(sx, sy);
    };

    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || target.closest(NOT_OURS)) return;
      const { controls, onFind, onFit } = latest.current;
      const way = ARROWS[e.key];
      if (way) move(target, way);
      else if (e.key === "/" && onFind) onFind();
      else if (e.key === "f" && onFit) onFit();
      else if (e.key === "+" || e.key === "=") controls.zoomIn();
      else if (e.key === "-") controls.zoomOut();
      else if (e.key === "Escape" && target !== cv) cv.focus({ preventScroll: true });
      else return;
      e.preventDefault();
    };

    cv.addEventListener("keydown", onKey);
    cv.addEventListener("focusin", onFocus);
    return () => {
      cv.removeEventListener("keydown", onKey);
      cv.removeEventListener("focusin", onFocus);
    };
  }, [cvRef]);
}
