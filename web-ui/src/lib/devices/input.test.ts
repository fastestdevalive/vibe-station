import { describe, expect, it, vi } from "vitest";
import { createTouchGesture, keyAction, picturePoint, wheelAction, createWheelBatcher } from "./input";

const key = (k: string, code: string, mods: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {}) => ({
  key: k,
  code,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  ...mods,
});

describe("device input", () => {
  it("maps a point to 0-1 of the picture and clamps outside it", () => {
    const box = { left: 10, top: 20, width: 200, height: 400 };
    expect(picturePoint(box, 110, 120)).toEqual({ x: 0.5, y: 0.25 });
    expect(picturePoint(box, -5, 9999)).toEqual({ x: 0, y: 1 });
  });

  it("sends wheel scrolls as fractions of the picture", () => {
    const at = { x: 0.5, y: 0.5 };
    expect(wheelAction({ deltaX: 0, deltaY: 100, deltaMode: 0 }, at, { width: 200, height: 400 })).toMatchObject({
      type: "scroll",
      dy: 0.25,
    });
    expect(wheelAction({ deltaX: 0, deltaY: 0, deltaMode: 0 }, at, { width: 200, height: 400 })).toBeNull();
  });

  it("sends text and named keys, and leaves browser shortcuts alone", () => {
    expect(keyAction(key("a", "KeyA"))).toEqual({ type: "type", text: "a" });
    expect(keyAction(key("Backspace", "Backspace"))).toEqual({ type: "key", code: "Backspace" });
    expect(keyAction(key("r", "KeyR", { metaKey: true }))).toBeNull();
    expect(keyAction(key("c", "KeyC", { ctrlKey: true }))).toBeNull();
    expect(keyAction(key("Shift", "ShiftLeft", { shiftKey: true }))).toBeNull();
  });

  it("keeps one finger: no lift without a press, cancel lifts where it was", () => {
    const sent: string[] = [];
    const g = createTouchGesture((phase, at) => sent.push(`${phase}@${at.x}`));
    g.up(1, { x: 0.1, y: 0 });
    g.down(1, { x: 0.2, y: 0 });
    expect(g.down(2, { x: 0.9, y: 0 })).toBe(false);
    g.move(2, { x: 0.9, y: 0 });
    g.move(1, { x: 0.3, y: 0 });
    g.cancel();
    g.up(1, { x: 0.3, y: 0 });
    expect(sent).toEqual(["down@0.2", "move@0.3", "cancel@0.3"]);
  });
});

describe("wheel batching", () => {
  it("sends one scroll per frame with the deltas added up", () => {
    let run: FrameRequestCallback | undefined;
    const raf = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => ((run = cb), 1));
    const send = vi.fn();
    const batch = createWheelBatcher(send);
    const box = { width: 100, height: 200 };
    batch.add({ deltaX: 0, deltaY: 10, deltaMode: 0 }, { x: 0.1, y: 0.1 }, box);
    batch.add({ deltaX: 0, deltaY: 1, deltaMode: 1 }, { x: 0.5, y: 0.5 }, box);
    expect(send).not.toHaveBeenCalled();
    expect(raf).toHaveBeenCalledTimes(1);
    run!(0);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 0.13 });
    raf.mockRestore();
  });
});
