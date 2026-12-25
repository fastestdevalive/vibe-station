/** Browser events → device input. Pure: nothing here logs or keeps what was typed. */
import type { DeviceAction, DevicePoint, TouchPhase } from "@/api/types";

const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));

/** 0-1 of the picture, from a pointer position and the picture's box. */
export function picturePoint(box: { left: number; top: number; width: number; height: number }, clientX: number, clientY: number): DevicePoint {
  return {
    x: box.width > 0 ? clamp((clientX - box.left) / box.width) : 0,
    y: box.height > 0 ? clamp((clientY - box.top) / box.height) : 0,
  };
}

/** Wheel → scroll at a point; `dx`/`dy` are fractions of the picture, positive as in the DOM wheel event. */
export function wheelAction(
  wheel: { deltaX: number; deltaY: number; deltaMode: number; shiftKey?: boolean },
  at: DevicePoint,
  box: { width: number; height: number },
): DeviceAction | null {
  if (box.width <= 0 || box.height <= 0) return null;
  const unit = wheel.deltaMode === 1 ? 16 : wheel.deltaMode === 2 ? box.height : 1;
  const dx = clamp((wheel.deltaX * unit) / box.width, -1, 1);
  const dy = clamp((wheel.deltaY * unit) / box.height, -1, 1);
  if (dx === 0 && dy === 0) return null;
  return { type: "scroll", x: at.x, y: at.y, dx, dy };
}

/** Adds wheel events up and hands over at most one scroll per animation frame. */
export function createWheelBatcher(send: (action: DeviceAction) => void) {
  let frame = 0;
  let dx = 0;
  let dy = 0;
  let at: DevicePoint = { x: 0, y: 0 };
  let size = { width: 0, height: 0 };
  const flush = () => {
    frame = 0;
    const action = wheelAction({ deltaX: dx, deltaY: dy, deltaMode: 0 }, at, size);
    dx = dy = 0;
    if (action) send(action);
  };
  return {
    add(wheel: { deltaX: number; deltaY: number; deltaMode: number }, point: DevicePoint, box: { width: number; height: number }) {
      const unit = wheel.deltaMode === 1 ? 16 : wheel.deltaMode === 2 ? box.height : 1;
      dx += wheel.deltaX * unit;
      dy += wheel.deltaY * unit;
      at = point;
      size = { width: box.width, height: box.height };
      frame ||= requestAnimationFrame(flush);
    },
    cancel() {
      cancelAnimationFrame(frame);
      frame = 0;
      dx = dy = 0;
    },
  };
}

/** Keys sent as keys rather than as text. */
const NAMED = new Set([
  "Backspace", "Delete", "Enter", "NumpadEnter", "Tab", "Escape",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
]);

/** What a key press on a focused screen sends; null = leave it to the browser (⌘/Ctrl shortcuts, modifiers). */
export function keyAction(e: {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}): DeviceAction | null {
  if (e.metaKey || e.ctrlKey || e.isComposing) return null;
  // Shift+Tab stays with the browser, so the keyboard can always leave the screen.
  if (e.code === "Tab" && e.shiftKey) return null;
  if (NAMED.has(e.code) || NAMED.has(e.key)) {
    return { type: "key", code: e.code || e.key, ...(e.shiftKey ? { shift: true } : {}) };
  }
  // A printable character (any layout): `key` is already what was typed.
  if ([...e.key].length === 1) return { type: "type", text: e.key };
  return null;
}

/** One finger. Moves and lifts without a press are dropped; a second pointer is ignored. */
export function createTouchGesture(send: (phase: TouchPhase, at: DevicePoint) => void) {
  let pointer: number | null = null;
  let last: DevicePoint = { x: 0, y: 0 };
  const end = (phase: "up" | "cancel", at: DevicePoint) => {
    pointer = null;
    send(phase, at);
  };
  return {
    down(id: number, at: DevicePoint): boolean {
      if (pointer !== null) return false;
      pointer = id;
      last = at;
      send("down", at);
      return true;
    },
    move(id: number, at: DevicePoint) {
      if (id !== pointer || (at.x === last.x && at.y === last.y)) return;
      last = at;
      send("move", at);
    },
    up(id: number, at: DevicePoint) {
      if (id === pointer) end("up", at);
    },
    /** Lifts the finger: pointer cancelled, screen hidden or the view going away. */
    cancel() {
      if (pointer !== null) end("cancel", last);
    },
  };
}
