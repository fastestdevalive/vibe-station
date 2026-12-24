import type { CommentTarget } from "@/api/types";
import { isVisible, type Box } from "./rects";

export interface Point {
  x: number;
  y: number;
}

/** Pins closer than this would cover each other, so they join. */
export const MERGE_DISTANCE = 22;
const EDGE = 15;
/** Centre of a margin pin from the surface's right edge. */
const MARGIN = 17;

/**
 * Where a pin goes: outside what it marks (right, left, above, below), or in the corner when it fills the whole
 * surface. `taken` are pins already placed; a spot that would sit on one costs more than a clear one.
 */
export function pinPosition(box: Box, bounds: { w: number; h: number }, gap = 20, taken: readonly Point[] = []): Point {
  const isPoint = !box.w && !box.h;
  const { x, y, w, h } = isPoint ? { x: box.x - 7, y: box.y - 7, w: 14, h: 14 } : box;
  const ym = y + Math.min(h / 2, 12);
  const xm = x + Math.min(w / 2, 12);
  const xr = x + w - Math.min(w / 2, 12);
  const spots: [number, number][] = isPoint
    ? [[xm, y - gap], [x + w + gap, ym], [x - gap, ym], [xm, y + h + gap]]
    : [[x + w + gap, ym], [x - gap, ym], [xr, y - gap], [xm, y - gap], [xr, y + h + gap], [xm, y + h + gap]];
  const maxX = bounds.w > 0 ? bounds.w - EDGE : Infinity;
  const maxY = bounds.h > 0 ? bounds.h - EDGE : Infinity;
  let best: Point | null = null;
  let cost = Infinity;
  spots.forEach(([cx, cy], i) => {
    if (cx < EDGE || cx > maxX || cy < EDGE || cy > maxY) return;
    const c = i + (taken.some((p) => Math.hypot(p.x - cx, p.y - cy) < 28) ? 40 : 0);
    if (c < cost) {
      cost = c;
      best = { x: cx, y: cy };
    }
  });
  return best ?? { x: Number.isFinite(maxX) ? maxX : x, y: EDGE };
}

/** Selected text has text beside it: its pin goes to the surface's margin, on the first line's height. */
export function marginPosition(box: Box, bounds: { w: number; h: number }): Point {
  if (!bounds.w || !bounds.h) return pinPosition(box, bounds);
  const y = box.y + Math.min(box.h / 2, 12);
  return { x: bounds.w - MARGIN, y: Math.max(EDGE, Math.min(y, bounds.h - EDGE)) };
}

/** Text selected in a report or on a page, not an element or a region. */
export const isTextTarget = (t: CommentTarget): boolean => t.kind === "text" || (t.kind !== "unknown" && !!t.quote && !t.element);

export interface PinMark<T> extends Point {
  items: T[];
}

/** Places a pin per item on the surface and joins the ones that would cover each other ("1 +2"). */
export function mergePins<T>(
  items: readonly { item: T; box: Box; gap?: number; margin?: boolean }[],
  bounds: { w: number; h: number },
): PinMark<T>[] {
  const marks: PinMark<T>[] = [];
  for (const { item, box, gap, margin } of items) {
    if (!isVisible(box, bounds)) continue; // scrolled away: no pin
    // The natural spot decides whether it joins; only a new mark is nudged away from its neighbours.
    const want = margin ? marginPosition(box, bounds) : pinPosition(box, bounds, gap);
    const near = marks.find((m) => Math.hypot(m.x - want.x, m.y - want.y) < MERGE_DISTANCE);
    if (near) near.items.push(item);
    else marks.push({ ...(margin ? want : pinPosition(box, bounds, gap, marks)), items: [item] });
  }
  return marks;
}

/** Each click on a joined pin opens the next one. */
export function nextInMark<T>(items: readonly T[], openIndex: number): T {
  return items[(openIndex + 1) % items.length]!;
}
