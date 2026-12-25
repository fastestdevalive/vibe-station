/** Presses, drags and the wheel on a device screen, as touches and scrolls. */
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { DeviceAction, DevicePoint, TouchPhase } from "@/api/types";
import { createTouchGesture, createWheelBatcher, picturePoint } from "@/lib/devices/input";
import type { MirrorSource } from "./useMirror";

/** A press that moves less than this is a tap. */
const TAP_SLOP_PX = 5;
/** A still press this long is a long press. */
const LONG_PRESS_MS = 400;

export interface ScreenTouchOptions {
  overlayRef: RefObject<HTMLDivElement | null>;
  mirrorRef: RefObject<MirrorSource | undefined>;
  interactive: boolean;
  /** An agent drives: a press takes control, the wheel is ignored. */
  agent: boolean;
  send: (action: DeviceAction) => void;
  sendTouch: (phase: TouchPhase, at: DevicePoint) => void;
  onBlocked: () => void;
  showRipple: (at: DevicePoint) => void;
  /** Gives the screen the keyboard. */
  focus: () => void;
}

export function useScreenTouch(options: ScreenTouchOptions) {
  const { overlayRef, mirrorRef } = options;
  const latest = useRef(options);
  latest.current = options;
  const [touch] = useState(() => createTouchGesture((phase, at) => latest.current.sendTouch(phase, at)));
  // One batcher for the screen's own wheel and for a layer that lies over it.
  const [wheel] = useState(() => createWheelBatcher((action) => latest.current.send(action)));

  /** A press whose tap is held back until it is lifted, so what is under it can be read first. */
  const held = useRef<{ id: number; at: DevicePoint; x: number; y: number; long: number } | null>(null);
  /** Where a mirrored drag began. */
  const dragged = useRef<DevicePoint | null>(null);
  const release = () => {
    window.clearTimeout(held.current?.long);
    held.current = null;
  };
  /** A held-back press turns into a real finger (a drag or a long press). Not while an earlier tap still waits. */
  const putDown = () => {
    const press = held.current;
    release();
    if (!press || mirrorRef.current?.busy()) return false;
    return touch.down(press.id, press.at);
  };
  const longPress = () => {
    const at = held.current?.at;
    if (!at || latest.current.agent || !putDown()) return;
    latest.current.showRipple(at);
    mirrorRef.current?.missed("Long press not repeated");
  };
  /** Lifts the finger and forgets a held press. */
  const cancel = () => {
    release();
    dragged.current = null;
    touch.cancel();
  };

  const scroll = (dx: number, dy: number, at: { x: number; y: number }, deltaMode = 0) => {
    const el = overlayRef.current;
    if (!el || !latest.current.interactive || latest.current.agent) return;
    const box = el.getBoundingClientRect();
    wheel.add({ deltaX: dx, deltaY: dy, deltaMode }, picturePoint(box, at.x, at.y), box);
  };

  useEffect(() => {
    const el = overlayRef.current;
    // Not a React handler: scrolling the page has to be stopped, which needs a non-passive listener.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || !latest.current.interactive) return;
      e.preventDefault();
      scroll(e.deltaX, e.deltaY, { x: e.clientX, y: e.clientY }, e.deltaMode);
    };
    el?.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el?.removeEventListener("wheel", onWheel);
      release();
      wheel.cancel();
    };
  }, []);

  const at = (e: PointerEvent) => picturePoint(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);

  const handlers = {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (e.button !== 0) return;
      e.preventDefault();
      latest.current.focus();
      const { interactive, agent, onBlocked, showRipple } = latest.current;
      if (!interactive) return onBlocked();
      const point = at(e);
      if (mirrorRef.current) {
        release();
        held.current = { id: e.pointerId, at: point, x: e.clientX, y: e.clientY, long: window.setTimeout(longPress, LONG_PRESS_MS) };
        e.currentTarget.setPointerCapture?.(e.pointerId);
        return;
      }
      if (!touch.down(e.pointerId, point)) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      // A press that only takes over never reaches the device, so it shows no tap.
      if (!agent) showRipple(point);
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      const press = held.current;
      if (press?.id === e.pointerId) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= TAP_SLOP_PX) return;
        if (putDown()) dragged.current = press.at;
      }
      touch.move(e.pointerId, at(e));
    },
    onPointerUp(e: PointerEvent<HTMLDivElement>) {
      const press = held.current;
      if (press?.id === e.pointerId) {
        release();
        const tapped = press.at;
        return mirrorRef.current?.tap(tapped, () => {
          if (!touch.down(press.id, tapped)) return false;
          touch.up(press.id, tapped);
          latest.current.showRipple(tapped);
          return true;
        });
      }
      const from = dragged.current;
      dragged.current = null;
      const to = at(e);
      touch.up(e.pointerId, to);
      // A drag scrolls the other devices by as much.
      if (from) mirrorRef.current?.action({ type: "scroll", ...from, dx: from.x - to.x, dy: from.y - to.y });
    },
    onPointerCancel: cancel,
    // After a plain lift there is nothing left to drop.
    onLostPointerCapture: cancel,
  };

  return { handlers, cancel, scroll };
}
