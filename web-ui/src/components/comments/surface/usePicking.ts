import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { makeRect } from "./rects";
import type { CommentSurface, StepDirection, SurfaceHit, SurfacePick } from "./types";

/** Movement under this is a click. */
const SLOP = 5;
/** A drawn box must be bigger than this both ways, else it was a click. */
const MIN_BOX = 6;
/** On touch a drag scrolls; hold this long first to draw a box. */
const HOLD_MS = 350;

interface Press {
  x: number;
  y: number;
  lastX: number;
  lastY: number;
  mode: "tap" | "box" | "scroll";
  touch: boolean;
  held: boolean;
  timer?: number;
}

interface Ask {
  x: number;
  y: number;
  pick: boolean;
}

export interface PickingOptions {
  surface: CommentSurface;
  active: boolean;
  onPick(pick: SurfacePick): void;
  /** At pointer-up, before the hit test: freeze here. */
  onPickStart?(): Promise<void> | void;
  /** A started pick that will open nothing. */
  onPickCancel?(): void;
  onScrollBy?(dx: number, dy: number, at: { x: number; y: number }): void;
}

/** A box between the press and the pointer, kept on the layer. */
function span(x0: number, y0: number, x1: number, y1: number, el: Element) {
  const r = el.getBoundingClientRect();
  const cx = (x: number) => (r.width ? Math.max(r.left, Math.min(r.right, x)) : x);
  const cy = (y: number) => (r.height ? Math.max(r.top, Math.min(r.bottom, y)) : y);
  const [ax, bx, ay, by] = [cx(x0), cx(x1), cy(y0), cy(y1)];
  return makeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
}

/** Pointer and keyboard picking: hover outline, click, drag a box, tap and scroll on touch, Tab and Enter. */
export function usePicking(options: PickingOptions) {
  const { surface, active } = options;
  const latest = useRef(options);
  latest.current = options;
  const [hover, setHover] = useState<{ hit: SurfaceHit | null } | null>(null);
  const hovered = useRef(hover);
  hovered.current = hover;
  const [drag, setDrag] = useState<DOMRect | null>(null);
  const press = useRef<Press | null>(null);

  /** One number for every answer, hover or click: an answer for an older number is dropped. */
  const seq = useRef(0);
  /** One hit test in flight plus the latest one asked for. */
  const flight = useRef(0);
  const busy = useRef(false);
  const queued = useRef<Ask | null>(null);
  const clicking = useRef(false);
  /** Where the pointer is, for re-testing; `null` once it left. */
  const over = useRef<{ x: number; y: number } | null>(null);

  const run = (a: Ask) => {
    busy.current = true;
    const mine = ++flight.current;
    const asked = seq.current;
    const answer = (hit: SurfaceHit | null | undefined) => {
      if (mine !== flight.current) return;
      busy.current = false;
      const next = queued.current;
      queued.current = null;
      if (asked === seq.current) {
        if (a.pick) {
          clicking.current = false;
          if (hit === undefined) latest.current.onPickCancel?.();
          else latest.current.onPick(hit ? { rect: hit.rect, hit } : { rect: makeRect(a.x, a.y, 0, 0), point: true });
        } else if (over.current) setHover(hit === undefined ? null : { hit });
      }
      if (next) run(next);
    };
    void new Promise<SurfaceHit | null>((resolve) => resolve(latest.current.surface.hitTest(a.x, a.y))).then(
      answer,
      () => answer(undefined),
    );
  };

  const ask = (a: Ask) => {
    if (!busy.current) run(a);
    else if (a.pick || !queued.current?.pick) queued.current = a;
  };

  /** Forget every pending answer. A click still waiting opens nothing. */
  const drop = () => {
    seq.current += 1;
    queued.current = null;
    if (clicking.current) {
      clicking.current = false;
      latest.current.onPickCancel?.();
    }
  };

  const reset = () => {
    window.clearTimeout(press.current?.timer);
    press.current = null;
    setDrag(null);
  };

  useEffect(() => {
    if (!active) return;
    const unsubscribe = surface.subscribe(() => {
      // What was outlined moved: ask again, or forget a keyboard outline.
      if (over.current) ask({ ...over.current, pick: false });
      else setHover(null);
    });
    return () => {
      unsubscribe();
      drop();
      flight.current += 1; // a surface that never answers must not block the next one
      busy.current = false;
      over.current = null;
      setHover(null);
      reset();
    };
    // `ask`, `drop` and `reset` only touch refs and setters.
  }, [surface, active]);

  const pickHit = async (hit: SurfaceHit) => {
    drop();
    clicking.current = true;
    const asked = seq.current;
    await Promise.resolve(latest.current.onPickStart?.()).catch(() => {});
    if (asked !== seq.current) return;
    clicking.current = false;
    latest.current.onPick({ rect: hit.rect, hit });
  };

  const walk = async (dir: StepDirection, el: Element) => {
    over.current = null;
    seq.current += 1;
    const asked = seq.current;
    let from = hovered.current?.hit ?? null;
    if (!from) {
      const r = el.getBoundingClientRect();
      from = { rect: r, name: "" };
    }
    const next = await latest.current.surface.step?.(from, dir);
    if (asked === seq.current && next) setHover({ hit: next });
  };

  const handlers = {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (!active || e.button > 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const p: Press = {
        x: e.clientX,
        y: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        mode: "tap",
        touch: e.pointerType === "touch",
        held: false,
      };
      if (p.touch) p.timer = window.setTimeout(() => (p.held = true), HOLD_MS);
      press.current = p;
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      if (!active) return;
      const p = press.current;
      if (!p) {
        if (e.pointerType === "touch") return;
        over.current = { x: e.clientX, y: e.clientY };
        ask({ ...over.current, pick: false });
        return;
      }
      if (p.mode === "tap" && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) {
        window.clearTimeout(p.timer);
        p.mode = p.touch && !p.held ? "scroll" : "box";
      }
      if (p.mode === "box") setDrag(span(p.x, p.y, e.clientX, e.clientY, e.currentTarget));
      if (p.mode === "scroll") latest.current.onScrollBy?.(p.lastX - e.clientX, p.lastY - e.clientY, { x: p.x, y: p.y });
      p.lastX = e.clientX;
      p.lastY = e.clientY;
    },
    onPointerUp(e: PointerEvent<HTMLDivElement>) {
      const p = press.current;
      const box = p?.mode === "box" ? span(p.x, p.y, e.clientX, e.clientY, e.currentTarget) : null;
      reset();
      if (!active || !p || p.mode === "scroll") return;
      drop();
      over.current = null;
      setHover(null);
      const started = latest.current.onPickStart?.();
      if (box && box.width > MIN_BOX && box.height > MIN_BOX) {
        void Promise.resolve(started).catch(() => {});
        latest.current.onPick({ rect: box });
        return;
      }
      const at = box ? { x: p.x, y: p.y } : { x: e.clientX, y: e.clientY };
      clicking.current = true;
      const asked = seq.current;
      void Promise.resolve(started)
        .catch(() => {})
        .then(() => {
          if (asked === seq.current) ask({ ...at, pick: true });
        });
    },
    onPointerCancel: reset,
    onPointerLeave() {
      over.current = null;
      if (!queued.current?.pick) queued.current = null;
      setHover(null);
    },
    onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
      if (!active) return;
      if (e.key === "Enter" && hovered.current?.hit) {
        e.preventDefault();
        void pickHit(hovered.current.hit);
        return;
      }
      if (!latest.current.surface.step) return;
      const dir: StepDirection | null =
        e.key === "Tab" ? (e.shiftKey ? "prev" : "next") : e.altKey && e.key === "ArrowUp" ? "parent" : e.altKey && e.key === "ArrowDown" ? "child" : null;
      if (!dir) return;
      e.preventDefault();
      void walk(dir, e.currentTarget);
    },
  };

  const onWheel = (e: WheelEvent) => latest.current.onScrollBy?.(e.deltaX, e.deltaY, { x: e.clientX, y: e.clientY });

  return { hover, drag, handlers, onWheel };
}
