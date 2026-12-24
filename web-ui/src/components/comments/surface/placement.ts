import type { Box } from "./rects";

export const BOX_WIDTH = 320;
/** Under this the box docks. */
export const DOCK_BELOW = { w: 360, h: 420 };

export type Side = "below" | "above" | "right" | "left";

export interface Placement {
  x: number;
  y: number;
  side: Side;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

/**
 * Below the target, else above, else right, else left; never on it. `null` = dock at the bottom. `target` and
 * the answer are relative to the bounds (the tab). The side spots leave room for the pin.
 */
export function placeBox(target: Box, box: { w: number; h: number }, bounds: { w: number; h: number }): Placement | null {
  const { x, y, w, h } = target;
  const { w: pw, h: ph } = box;
  const W = bounds.w;
  const H = bounds.h;
  if (W < DOCK_BELOW.w || H < DOCK_BELOW.h) return null;
  const top = 8;
  const gap = w ? 12 : 18;
  const cx = clamp(x - 4, 8, W - pw - 8);
  const cy = clamp(y - 4, top, H - ph - 8);
  if (y + h + gap + ph <= H - 8 && y + h + gap >= top) return { x: cx, y: y + h + gap, side: "below" };
  if (y - gap - ph >= top && y - gap <= H - 8) return { x: cx, y: y - gap - ph, side: "above" };
  if (x + w + gap + 28 + pw <= W - 8) return { x: x + w + gap + 28, y: cy, side: "right" };
  if (x - gap - 28 - pw >= 8) return { x: x - gap - 28 - pw, y: cy, side: "left" };
  return null;
}
