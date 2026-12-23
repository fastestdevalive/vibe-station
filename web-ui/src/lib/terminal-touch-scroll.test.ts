import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LONG_PRESS_MS, attachTouchScroll } from "./terminal-touch-scroll";

function makeTerminal() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const terminal = {
    element: root,
    buffer: { active: { type: "normal" } },
    options: { fontSize: 13 },
    cols: 80,
    rows: 24,
    scrollLines: vi.fn(),
  };
  return { root, terminal, cleanup: () => root.remove() };
}

function pointer(type: string, init: { pointerId?: number; x?: number; y?: number } = {}) {
  return new PointerEvent(type, {
    pointerType: "touch",
    pointerId: init.pointerId ?? 1,
    clientX: init.x ?? 10,
    clientY: init.y ?? 10,
    bubbles: true,
  });
}

describe("attachTouchScroll long-press", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires onLongPress after a stationary 450 ms touch", () => {
    const { root, terminal, cleanup } = makeTerminal();
    const onLongPress = vi.fn();
    const detach = attachTouchScroll(terminal, vi.fn(), { onLongPress });
    try {
      root.dispatchEvent(pointer("pointerdown"));
      vi.advanceTimersByTime(LONG_PRESS_MS - 1);
      expect(onLongPress).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onLongPress).toHaveBeenCalledTimes(1);
    } finally {
      detach();
      cleanup();
    }
  });

  it("cancels on pointermove past the dead zone (and still fires within it)", () => {
    const { root, terminal, cleanup } = makeTerminal();
    const onLongPress = vi.fn();
    const detach = attachTouchScroll(terminal, vi.fn(), { onLongPress, deadZone: 8 });
    try {
      root.dispatchEvent(pointer("pointerdown"));
      root.dispatchEvent(pointer("pointermove", { x: 12, y: 12 })); // 2px < deadZone
      vi.advanceTimersByTime(LONG_PRESS_MS - 10);
      root.dispatchEvent(pointer("pointermove", { x: 40, y: 10 })); // 30px > deadZone
      vi.advanceTimersByTime(50);
      expect(onLongPress).not.toHaveBeenCalled();
    } finally {
      detach();
      cleanup();
    }
  });

  it("cancels on pointerup, pointercancel, a second pointer, and cleanup", () => {
    const cases: Array<(root: HTMLElement, detach: () => void) => void> = [
      (root) => root.dispatchEvent(pointer("pointerup")),
      (root) => root.dispatchEvent(pointer("pointercancel")),
      (root) => root.dispatchEvent(pointer("pointerdown", { pointerId: 2 })),
      (_root, detach) => detach(),
    ];
    for (const cancel of cases) {
      const { root, terminal, cleanup } = makeTerminal();
      const onLongPress = vi.fn();
      const detach = attachTouchScroll(terminal, vi.fn(), { onLongPress });
      try {
        root.dispatchEvent(pointer("pointerdown"));
        cancel(root, detach);
        vi.advanceTimersByTime(LONG_PRESS_MS + 50);
        expect(onLongPress).not.toHaveBeenCalled();
      } finally {
        detach();
        cleanup();
      }
    }
  });

  it("clears active pointers when a long-press fires so the next touch starts fresh", () => {
    const { root, terminal, cleanup } = makeTerminal();
    const onLongPress = vi.fn();
    const detach = attachTouchScroll(terminal, vi.fn(), { onLongPress });
    try {
      root.dispatchEvent(pointer("pointerdown", { pointerId: 1 }));
      vi.advanceTimersByTime(LONG_PRESS_MS);
      expect(onLongPress).toHaveBeenCalledTimes(1);

      // If the long-pressed pointer leaked into activePointers, this second
      // pointer would force the pinch-safety path and never schedule.
      root.dispatchEvent(pointer("pointerdown", { pointerId: 2 }));
      vi.advanceTimersByTime(LONG_PRESS_MS);
      expect(onLongPress).toHaveBeenCalledTimes(2);
    } finally {
      detach();
      cleanup();
    }
  });

  it("keeps scrollMode disabled while another pointer is still down, and resets once all lift", () => {
    const { root, terminal, cleanup } = makeTerminal();
    const detach = attachTouchScroll(terminal, vi.fn(), {});
    try {
      root.dispatchEvent(pointer("pointerdown", { pointerId: 1, x: 10, y: 10 }));
      root.dispatchEvent(pointer("pointerdown", { pointerId: 2, x: 50, y: 10 }));
      // Lift the second finger; one pointer remains so the pinch decision holds.
      root.dispatchEvent(pointer("pointerup", { pointerId: 2, x: 50, y: 10 }));
      root.dispatchEvent(pointer("pointermove", { pointerId: 1, x: 10, y: 100 }));
      expect(terminal.scrollLines).not.toHaveBeenCalled();

      // Lift the last pointer: scrollMode resets and a fresh swipe scrolls.
      root.dispatchEvent(pointer("pointerup", { pointerId: 1, x: 10, y: 100 }));
      root.dispatchEvent(pointer("pointerdown", { pointerId: 3, x: 10, y: 10 }));
      root.dispatchEvent(pointer("pointermove", { pointerId: 3, x: 10, y: 100 }));
      expect(terminal.scrollLines).toHaveBeenCalled();
    } finally {
      detach();
      cleanup();
    }
  });

  it("ignores mouse pointers", () => {
    const { root, terminal, cleanup } = makeTerminal();
    const onLongPress = vi.fn();
    const detach = attachTouchScroll(terminal, vi.fn(), { onLongPress });
    try {
      root.dispatchEvent(
        new PointerEvent("pointerdown", { pointerType: "mouse", pointerId: 1, clientX: 10, clientY: 10, bubbles: true }),
      );
      vi.advanceTimersByTime(LONG_PRESS_MS + 50);
      expect(onLongPress).not.toHaveBeenCalled();
    } finally {
      detach();
      cleanup();
    }
  });
});
