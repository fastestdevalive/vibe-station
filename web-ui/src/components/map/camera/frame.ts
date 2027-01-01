/**
 * The framing rule for "Fit map" and "Whole project": the whole tree when it fits at the smallest zoom, else that
 * zoom, cropped. Cropped, it shows the newest end of main with as many whole branches as fit, moved just enough for
 * the open agent, its lead and its subagents.
 */
import type { MapCamera } from "@/store/mapViewStore";
import type { MapLayout, MapScene, Rect } from "../model/types";
import { FIT_BOTTOM, fitBox, PAD_NARROW, PAD_WIDE, ZOOM_MIN } from "./camera";
import { keepAgentChainBox } from "./focus";

/** Where to put a `box` side of `size` world units on an axis, `z` zoomed: the offset that shows most branches whole. */
function across(
  box: [number, number],
  bounds: [number, number][],
  line: number | undefined,
  start: number,
  size: number,
  z: number,
): number {
  const [lo, hi] = box;
  if ((hi - lo) * z <= size) return start + (size - (hi - lo) * z) / 2 - lo * z;
  const span = size / z;
  const keep = line ?? (lo + hi) / 2;
  // Window starts worth trying: main in the middle, or an edge against a branch's edge.
  const tries = [keep - span / 2, lo, hi - span, ...bounds.flatMap(([a, b]) => [a, b - span])];
  let best = keep - span / 2;
  let score = -1;
  for (const t of tries) {
    const from = Math.max(lo, Math.min(hi - span, t));
    if (line !== undefined && (line < from || line > from + span)) continue;
    const whole = bounds.filter(([a, b]) => a >= from - 0.5 && b <= from + span + 0.5).length;
    if (whole > score || (whole === score && Math.abs(from + span / 2 - keep) < Math.abs(best + span / 2 - keep))) {
      best = from;
      score = whole;
    }
  }
  return start - best * z;
}

/** The newest end of main (right on wide, top on a phone) at the smallest zoom. */
function newestEnd(layout: MapLayout, viewport: { w: number; h: number }, narrow: boolean): MapCamera {
  const pad = narrow ? PAD_NARROW : PAD_WIDE;
  const z = ZOOM_MIN;
  const { box } = layout;
  const rects: Rect[] = Object.values(layout.bounds).filter((r) => r.x1 >= r.x0);
  const main = layout.mains[0];
  const w = viewport.w - pad * 2;
  const h = viewport.h - pad - FIT_BOTTOM;
  const xs = rects.map((r): [number, number] => [r.x0, r.x1]);
  const ys = rects.map((r): [number, number] => [r.y0, r.y1]);
  if (narrow) {
    const tall = (box.y1 - box.y0) * z > h;
    return {
      x: across([box.x0, box.x1], xs, main?.x, pad, w, z),
      y: tall ? pad - box.y0 * z : across([box.y0, box.y1], ys, undefined, pad, h, z),
      z,
      home: false,
    };
  }
  const long = (box.x1 - box.x0) * z > w;
  return {
    x: long ? viewport.w - pad - box.x1 * z : across([box.x0, box.x1], xs, undefined, pad, w, z),
    y: across([box.y0, box.y1], ys, main?.y, pad, h, z),
    z,
    home: false,
  };
}

export function frameTree(
  layout: MapLayout,
  scene: MapScene,
  viewport: { w: number; h: number },
  narrow: boolean,
  openId: string | null,
): MapCamera {
  const fit = fitBox(layout.box, viewport, narrow);
  const pad = narrow ? PAD_NARROW : PAD_WIDE;
  const fits =
    (layout.box.x1 - layout.box.x0) * fit.z <= viewport.w - pad * 2 + 1 &&
    (layout.box.y1 - layout.box.y0) * fit.z <= viewport.h - pad - FIT_BOTTOM + 1;
  if (fits) return fit;
  const end = newestEnd(layout, viewport, narrow);
  if (!openId) return end;
  return keepAgentChainBox(layout, scene, openId, end, viewport, narrow, true) ?? end;
}
