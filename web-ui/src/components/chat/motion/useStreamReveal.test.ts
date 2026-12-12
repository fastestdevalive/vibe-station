import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetStreamRevealForTests, useStreamReveal } from "./useStreamReveal";

let frames: FrameRequestCallback[] = [];
let now = 0;

beforeEach(() => {
  frames = [];
  now = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.push(cb), frames.length));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(performance, "now").mockImplementation(() => now);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetStreamRevealForTests();
});

/** Run `n` 16ms frames. */
function tick(n = 1) {
  for (let i = 0; i < n; i++) {
    now += 16;
    const run = frames.splice(0);
    act(() => run.forEach((cb) => cb(now)));
  }
}

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i} `).join("");

describe("useStreamReveal", () => {
  it("a fresh live message is revealed from its start, at a steady pace, at word boundaries", () => {
    const { result, rerender } = renderHook(({ t, live }) => useStreamReveal(t, live, "m1"), { initialProps: { t: "Hello there ", live: true } });
    expect(result.current).toBe("");
    // Base pace 40 words/s ~ 240 chars/s ~ 3.8 chars a frame: "Hello " (6) on the 2nd frame.
    tick(1);
    expect(result.current).toBe("");
    tick(1);
    expect(result.current).toBe("Hello ");
    tick(2);
    expect(result.current).toBe("Hello there ");
    rerender({ t: "Hello there " + words(40), live: true });
    const seen: number[] = [];
    for (let i = 0; i < 40; i++) {
      tick(1);
      seen.push(result.current.length);
      expect(/\s$/.test(result.current)).toBe(true);
    }
    const steps = seen.map((v, i) => v - (seen[i - 1] ?? "Hello there ".length));
    expect(Math.max(...steps)).toBeLessThanOrEqual(12);
    expect(seen[seen.length - 1]).toBe(("Hello there " + words(40)).length);
  });

  it("shows the full text at once when the turn ends", () => {
    const { result, rerender } = renderHook(({ t, live }) => useStreamReveal(t, live, "m2"), { initialProps: { t: "a b c d e f ", live: true } });
    expect(result.current).toBe("");
    rerender({ t: "a b c d e f g", live: false });
    expect(result.current).toBe("a b c d e f g");
  });

  it("never replays: a row first seen with more text (history, reload, scroll-back) shows it all", () => {
    const long = words(100);
    const { result } = renderHook(() => useStreamReveal(long, true, "m3"));
    expect(result.current).toBe(long);
  });

  it("never replays on a remount of the live row (virtualization): it shows everything it has", () => {
    const first = renderHook(() => useStreamReveal("short reply ", true, "m4"));
    expect(first.result.current).toBe("");
    first.unmount();
    const again = renderHook(() => useStreamReveal("short reply more ", true, "m4"));
    expect(again.result.current).toBe("short reply more ");
  });

  it("not live: the text as received (history, every other row)", () => {
    const { result } = renderHook(() => useStreamReveal("x y ", false, "m5"));
    expect(result.current).toBe("x y ");
  });

  it("reduced motion: no pacing (M7)", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q }) as unknown as MediaQueryList);
    const { result } = renderHook(() => useStreamReveal("fresh text ", true, "m6"));
    expect(result.current).toBe("fresh text ");
  });

  it("pacing that starts later (a thinking block opened mid-stream) starts from everything received", () => {
    const { result, rerender } = renderHook(({ t, live }) => useStreamReveal(t, live, "m7"), { initialProps: { t: "ab ", live: false } });
    rerender({ t: "ab cd ef ", live: true });
    expect(result.current).toBe("ab cd ef ");
    rerender({ t: "ab cd ef gh ", live: true });
    expect(result.current).toBe("ab cd ef ");
    tick(2);
    expect(result.current).toBe("ab cd ef gh ");
  });
});
