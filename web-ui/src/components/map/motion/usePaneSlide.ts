/**
 * The agent pane slides in from the right edge while the map narrows and the camera goes to its new place, in one
 * frame callback; closing is the reverse, and either turns round half-way. The pane keeps its final width inside a
 * box (`.map-slot`) whose width moves, so nothing re-wraps and a terminal is sized once. The map's viewport is set
 * once, to where it will end up.
 */
import { useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { MapCamera } from "@/store/mapViewStore";
import type { CameraControls } from "../camera/useCamera";
import { canAnimate, tween } from "./tween";
import { holdViewport } from "./viewportHold";

/** The pane answers a click, so it is quicker than a camera glide. */
export const PANE_SLIDE_MS = 240;

export interface Size {
  w: number;
  h: number;
}

export interface PaneSlideOptions {
  /** The pane is wanted. */
  open: boolean;
  paneId: string | null;
  /** The map is on its way out to Tabs: no slide. */
  frozen: boolean;
  /** The map has been measured; before that everything is immediate. */
  live: () => boolean;
  exists: (id: string) => boolean;
  slotRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLDivElement | null>;
  cameraRef: MutableRefObject<CameraControls | null>;
  /** True from before `target` is asked until the slide is over: the view's own camera effects stand down. */
  sliding: MutableRefObject<boolean>;
  /** Where the camera ends up for a canvas of `size`. Also records it, so no effect moves the camera again. */
  target: (size: Size, opening: boolean) => MapCamera | null;
  /** The pane has arrived or gone (at once where nothing slides). */
  onEnd?: () => void;
}

export function usePaneSlide(o: PaneSlideOptions) {
  const [shownId, setShownId] = useState(o.open ? o.paneId : null);
  if (o.open && o.paneId !== shownId) setShownId(o.paneId);
  else if (!o.open && shownId && (o.frozen || !o.exists(shownId))) setShownId(null);

  const options = useRef(o);
  options.current = o;
  const wasOpen = useRef(o.open);
  const cancel = useRef<(() => void) | null>(null);

  const settle = () => {
    cancel.current?.();
    cancel.current = null;
    const slot = options.current.slotRef.current;
    if (slot?.classList.contains("is-sliding")) {
      slot.classList.remove("is-sliding");
      slot.style.width = "";
      const pane = slot.querySelector<HTMLElement>(":scope > .map-pane");
      if (pane) pane.style.width = pane.dataset.width ?? "";
    }
    options.current.sliding.current = false;
    holdViewport("pane-slide", false);
  };

  useLayoutEffect(() => {
    const { open, frozen, live, slotRef, canvasRef, cameraRef, target } = options.current;
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    const slot = slotRef.current;
    const pane = slot?.querySelector<HTMLElement>(":scope > .map-pane") ?? null;
    const canvas = canvasRef.current;
    const midway = !!slot?.classList.contains("is-sliding");
    const from = midway ? slot!.getBoundingClientRect().width : null;
    settle();
    // The pane's own width, read with no slide in the way.
    const width = pane?.offsetWidth ?? 0;
    if (frozen || !live() || !canAnimate() || !slot || !pane || !canvas || width === 0) {
      if (!open) setShownId(null);
      options.current.onEnd?.();
      return;
    }
    // Where the canvas ends up: as laid out now when opening, without the pane when closing.
    if (!open) slot.style.display = "none";
    const size = { w: canvas.clientWidth, h: canvas.clientHeight };
    slot.style.display = "";

    options.current.sliding.current = true;
    holdViewport("pane-slide", true);
    pane.dataset.width = pane.style.width;
    pane.style.width = `${width}px`;
    const start = from ?? (open ? 0 : width);
    const end = open ? width : 0;
    slot.classList.add("is-sliding");
    slot.style.width = `${start}px`;

    const camera = cameraRef.current;
    const a = camera ? { ...camera.getCamera() } : null;
    camera?.stop();
    const b = target(size, open);

    cancel.current = tween(
      (e) => {
        slot.style.width = `${start + (end - start) * e}px`;
        if (a && b) {
          camera!.setFrame(
            e === 1
              ? b
              : { x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e, z: a.z + (b.z - a.z) * e, home: false },
          );
        }
      },
      () => {
        cancel.current = null;
        camera?.persist();
        // Gone from the tree before its box is let go, or it would show at full width for a frame.
        if (!open) flushSync(() => setShownId(null));
        settle();
        options.current.onEnd?.();
      },
      PANE_SLIDE_MS,
    );
  }, [o.open]);

  useLayoutEffect(() => settle, []);

  return { paneId: o.open ? o.paneId : shownId };
}
