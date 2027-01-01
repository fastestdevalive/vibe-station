import type { MapCamera } from "@/store/mapViewStore";
import type { Rect } from "../model/types";

/** The smallest zoom of everything: wheel, pinch, buttons, Fit, "Whole project". A bigger tree is cropped. */
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 1.6;
const FIT_CAP = 1.05;
export const PAD_NARROW = 14;
export const PAD_WIDE = 36;
export const FIT_BOTTOM = 56;
const HOME_MIN = 0.55;

export function clampZoom(z: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
}

export function labelScale(z: number): number {
  return Math.max(1, 0.88 / z);
}

export function zoomClasses(z: number): { mid: boolean; far: boolean } {
  return { mid: z < 0.74, far: z < 0.6 };
}

/** Zoom to `nextZ` while keeping screen point `(mx, my)` fixed in world space. */
export function zoomAt(cam: MapCamera, nextZ: number, mx: number, my: number): MapCamera {
  const z = clampZoom(nextZ);
  return {
    x: mx - ((mx - cam.x) / cam.z) * z,
    y: my - ((my - cam.y) / cam.z) * z,
    z,
    home: false,
  };
}

/** Fit `box` inside `viewport` (respecting padding, bottom bar reserve, and `FIT_CAP`). */
export function fitBox(
  box: Rect,
  viewport: { w: number; h: number },
  narrow: boolean,
  minZoom = ZOOM_MIN,
  home = false,
): MapCamera {
  const pad = narrow ? PAD_NARROW : PAD_WIDE;
  const w = Math.max(1, box.x1 - box.x0);
  const h = Math.max(1, box.y1 - box.y0);
  const availW = Math.max(40, viewport.w - pad * 2);
  const availH = Math.max(40, viewport.h - pad - FIT_BOTTOM);
  const z = clampZoom(Math.max(minZoom, Math.min(FIT_CAP, availW / w, availH / h)));
  const x = w * z <= availW + 1 ? (viewport.w - w * z) / 2 - box.x0 * z : pad - box.x0 * z;
  const y = h * z <= availH + 1 ? pad + (availH - h * z) / 2 - box.y0 * z : pad - box.y0 * z;
  return { x, y, z, home };
}

/**
 * Initial/home camera: fits everything if readable (>= 0.55), else frames the newest end of main
 * (or top on narrow screens).
 */
export function homeCamera(
  box: Rect,
  viewport: { w: number; h: number },
  narrow: boolean,
  scopeKind: "project" | "space" | "vibe",
): MapCamera {
  if (narrow) {
    const w = Math.max(1, box.x1 - box.x0);
    const z =
      scopeKind !== "vibe"
        ? clampZoom(Math.min(1, viewport.w / 390))
        : clampZoom(Math.max(HOME_MIN, Math.min(1, (viewport.w - 24) / w)));
    const x = scopeKind !== "vibe" ? 0 : Math.max(12, (viewport.w - w * z) / 2);
    const y = 14 - box.y0 * z;
    return { x, y, z, home: true };
  }

  const cam = fitBox(box, viewport, false, HOME_MIN, true);
  const w = Math.max(1, box.x1 - box.x0);
  if (scopeKind !== "vibe" && w * cam.z > viewport.w) {
    cam.x = viewport.w - PAD_WIDE - box.x1 * cam.z;
    cam.y = viewport.h / 2 - 20;
  }
  return cam;
}
