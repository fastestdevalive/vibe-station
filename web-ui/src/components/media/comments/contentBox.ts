import type { TargetRegion } from "@/api/types";

/** A rectangle in any pixel space (element, viewport). */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where the picture sits inside an `object-fit: contain` element (letterbox / pillarbox). */
export function contentBox(element: Box, picture: { width: number; height: number }): Box {
  const scale = Math.min(element.width / picture.width, element.height / picture.height);
  const width = picture.width * scale;
  const height = picture.height * scale;
  return { left: element.left + (element.width - width) / 2, top: element.top + (element.height - height) / 2, width, height };
}

const unit = (n: number) => Math.min(1, Math.max(0, n));

/** A picked rect (same space as `box`) as 0–1 of the picture. A point keeps no `w`/`h`. */
export function toRegion(rect: Box, box: Box, point: boolean): TargetRegion {
  if (point) {
    return { x: unit((rect.left + rect.width / 2 - box.left) / box.width), y: unit((rect.top + rect.height / 2 - box.top) / box.height) };
  }
  const x = unit((rect.left - box.left) / box.width);
  const y = unit((rect.top - box.top) / box.height);
  return { x, y, w: unit((rect.left + rect.width - box.left) / box.width) - x, h: unit((rect.top + rect.height - box.top) / box.height) - y };
}

/** The inverse of `toRegion`. No region = the whole picture; a point has no size. */
export function fromRegion(region: TargetRegion | undefined, box: Box): Box {
  if (!region) return box;
  return { left: box.left + region.x * box.width, top: box.top + region.y * box.height, width: (region.w ?? 0) * box.width, height: (region.h ?? 0) * box.height };
}
