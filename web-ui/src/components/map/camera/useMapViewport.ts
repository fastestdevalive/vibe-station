/**
 * The size of the map area, read when it stops changing, and the camera following its edge while it slides.
 */
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { MapCamera } from "@/store/mapViewStore";
import type { Size } from "../motion/usePaneSlide";
import { onViewportRelease, viewportHeld } from "../motion/viewportHold";
import type { CameraControls } from "./useCamera";

/** `liveRef`: the map has been drawn with real data, so the camera may be moved along. */
export function useMapViewport(liveRef: MutableRefObject<boolean>) {
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef<CameraControls | null>(null);
  const [viewport, setViewport] = useState({ w: 1000, h: 700 });
  // What the tree is laid out for: the whole map area, so the agent pane never re-arranges it.
  const [room, setRoom] = useState({ w: 1000, h: 700 });
  const [measured, setMeasured] = useState(false);
  // The camera follows a moving edge only when it is framing something (not after the user placed it).
  const followRef = useRef<() => boolean>(() => false);
  // Where the camera will be once a canvas `startW` wide has become `size`.
  const settledRef = useRef<(from: MapCamera, startW: number, size: Size, roomW: number) => MapCamera>((from) => from);

  // A phone's pane covers the whole map. What the map area does under it (the keyboard opening to type a message)
  // is not the map's business: the camera waits, and reads the size again when the pane has gone.
  const coveredRef = useRef(false);
  const rereadRef = useRef<() => void>(() => {});

  useEffect(() => {
    const el = canvasWrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const view = el.closest<HTMLElement>(".map-view") ?? el;
    let seen = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastW = el.clientWidth;
    let followed = false;
    // A sliding edge takes the camera with it. The tools pane says where it will end (`data-map-end-w`), so the
    // camera goes from here to that framing by the share of the way covered. Any other edge (sidebar, window) moves
    // it half as far, which keeps what was centred; the read below then frames exactly.
    let plan: { startW: number; endW: number; from: MapCamera; to: MapCamera } | null = null;
    const follow = () => {
      const [w, startW] = [el.clientWidth, lastW];
      const moved = w - startW;
      lastW = w;
      const cam = cameraRef.current;
      if (!moved || !el.clientWidth || coveredRef.current || viewportHeld() || !liveRef.current || !cam || !followRef.current()) return;
      const c = cam.getCamera();
      cam.stop();
      followed = true;
      const roomW = Number(el.closest<HTMLElement>(".main-stack")?.dataset.mapEndW);
      if (roomW > 0) {
        const endW = w + roomW - view.clientWidth;
        if (!plan || Math.abs(plan.endW - endW) > 1) {
          const to = settledRef.current(c, startW, { w: endW, h: el.clientHeight }, roomW);
          plan = { startW, endW, from: { ...c }, to };
        }
      }
      if (!plan) return cam.setFrame({ ...c, x: c.x + moved / 2 });
      const { from, to } = plan;
      const t = plan.endW === plan.startW ? 1 : Math.min(1, Math.max(0, (w - plan.startW) / (plan.endW - plan.startW)));
      cam.setFrame(
        t === 1
          ? to
          : { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, z: from.z + (to.z - from.z) * t, home: from.home },
      );
    };
    const same = (a: Size, w: number, h: number) => a.w === w && a.h === h;
    const read = () => {
      // Measured once already: a map opened with the pane over it still gets its first size.
      if ((seen && coveredRef.current) || viewportHeld() || el.clientWidth <= 0 || el.clientHeight <= 0) return;
      seen = true;
      setMeasured(true);
      const [w, h, full] = [el.clientWidth, el.clientHeight, view.clientWidth || el.clientWidth];
      setViewport((prev) => (same(prev, w, h) ? prev : { w, h }));
      setRoom((prev) => (same(prev, full, h) ? prev : { w: full, h }));
      if (followed) cameraRef.current?.persist();
      followed = false;
      plan = null;
    };
    // The first size counts at once; later ones when they stop changing, so a sliding edge moves the camera once.
    const later = () => {
      if (!seen) return read();
      if (timer) clearTimeout(timer);
      timer = setTimeout(read, 90);
    };
    read();
    rereadRef.current = later;
    const ro = new ResizeObserver(() => {
      follow();
      later();
    });
    ro.observe(el);
    ro.observe(view);
    // What moved while held was placed by whoever held it.
    const off = onViewportRelease(() => {
      lastW = el.clientWidth;
      later();
    });
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
      off();
    };
  }, [liveRef]);

  return { canvasWrapRef, cameraRef, viewport, setViewport, room, measured, followRef, settledRef, coveredRef, rereadRef };
}
