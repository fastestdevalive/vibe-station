import { useRef, type PointerEvent, type RefObject } from "react";

const LONG_PRESS_MS = 500;

export const isCoarse = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

/** Touch: a long press on the picture opens the speed picker. `swallowClick` eats the click that follows. */
export function useLongPressSpeed(select: RefObject<HTMLSelectElement | null>) {
  const timer = useRef<number | null>(null);
  const opened = useRef(false);

  const cancel = () => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  const openPicker = () => {
    const sel = select.current;
    if (!sel) return false;
    try {
      if (typeof sel.showPicker === "function") {
        sel.showPicker();
        return true;
      }
    } catch {
      /* fall through to focus/click */
    }
    try {
      sel.focus();
      sel.click();
      return true;
    } catch {
      return false;
    }
  };

  return {
    handlers: {
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        if (e.pointerType === "mouse" || !isCoarse()) return;
        opened.current = false;
        cancel();
        timer.current = window.setTimeout(() => (opened.current = openPicker()), LONG_PRESS_MS);
      },
      onPointerUp: cancel,
      onPointerLeave: cancel,
      onPointerCancel: cancel,
    },
    swallowClick: () => {
      const was = opened.current;
      opened.current = false;
      return was;
    },
  };
}
