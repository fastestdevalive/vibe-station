import { afterEach, describe, expect, it, vi } from "vitest";
import { tween } from "./tween";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the map's motion", () => {
  it("never moves more than 15% of the way in one frame, however slow the frame", () => {
    let next: FrameRequestCallback | null = null;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => ((next = cb), 1));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.spyOn(performance, "now").mockReturnValue(0);
    const steps = [0];
    tween((e) => steps.push(e));
    for (let t = 100; steps.at(-1)! < 1 && t < 20_000; t += 100) (next as unknown as FrameRequestCallback)(t);
    expect(steps.at(-1)).toBe(1);
    expect(Math.max(...steps.slice(1).map((e, i) => e - steps[i]!))).toBeLessThan(0.15);
  });
});
