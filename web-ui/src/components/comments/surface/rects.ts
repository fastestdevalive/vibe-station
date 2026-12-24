/** Plain box in some local coordinate space. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** `new DOMRect`, also where there is none (jsdom). */
export function makeRect(x: number, y: number, width: number, height: number): DOMRect {
  if (typeof DOMRect === "function") return new DOMRect(x, y, width, height);
  return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({}) } as DOMRect;
}

/** A client rect relative to an origin (a container's `getBoundingClientRect()`). */
export const toLocal = (r: DOMRect, origin: { x: number; y: number }): Box => ({
  x: r.x - origin.x,
  y: r.y - origin.y,
  w: r.width,
  h: r.height,
});

/** Any part of the box is on a surface of this size. An unmeasured surface (0) hides nothing. */
export function isVisible(b: Box, frame: { w: number; h: number }): boolean {
  if (!frame.w || !frame.h) return true;
  return b.x < frame.w && b.y < frame.h && b.x + b.w >= 0 && b.y + b.h >= 0;
}

/** The outline's box: around the target (more for small ones), kept on the surface. */
export function outlineBox(b: Box, frame: { w: number; h: number }): Box {
  const g = Math.min(b.w, b.h) < 16 ? 6 : 4;
  const x = Math.max(0, b.x - g);
  const y = Math.max(0, b.y - g);
  const right = Math.min(frame.w || Infinity, b.x + b.w + g);
  const bottom = Math.min(frame.h || Infinity, b.y + b.h + g);
  return { x, y, w: right - x, h: bottom - y };
}
