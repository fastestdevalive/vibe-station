import type { CommentTarget } from "@/api/types";

export interface Size {
  w: number;
  h: number;
}
/** A square window on the picture, in picture pixels. */
export interface Crop {
  x: number;
  y: number;
  side: number;
}

/** Shares of the picture's long side: a point still shows its surroundings, a wide target is not squeezed. */
const MIN_SIDE = 0.1;
const MAX_SIDE = 0.45;
const FILL = 0.92;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

/**
 * The part of a saved picture a thumbnail shows: around the commented spot, never past the picture's edge.
 * `null` = all of it: no region, or a picture that is not of the whole surface (its shape is not `target.size`'s).
 */
export function thumbCrop(target: CommentTarget, picture: Size): Crop | null {
  if (target.kind === "text" || target.kind === "unknown" || !target.region) return null;
  const { w: W, h: H } = picture;
  if (!W || !H) return null;
  const { size, region } = target;
  if (size?.w && size.h && Math.abs((W / H) * (size.h / size.w) - 1) > 0.02) return null;
  const w = (region.w ?? 0) * W;
  const h = (region.h ?? 0) * H;
  const long = Math.max(W, H);
  const side = Math.min(clamp(Math.max(w, h) / FILL, long * MIN_SIDE, long * MAX_SIDE), W, H);
  return {
    x: clamp(region.x * W + w / 2 - side / 2, 0, W - side),
    y: clamp(region.y * H + h / 2 - side / 2, 0, H - side),
    side,
  };
}
