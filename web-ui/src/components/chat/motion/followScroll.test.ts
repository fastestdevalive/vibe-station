import { afterEach, describe, expect, it, vi } from "vitest";
import { animateScrollTop, FOLLOW_MAX_STEP_PX, followScrollTop } from "./motionTokens";

describe("followScrollTop (M11: a block landing at once never jumps)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function run(growAt: number, grow: number) {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.push(cb), frames.length));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const el = document.createElement("div");
    let st = 0;
    Object.defineProperty(el, "scrollTop", { get: () => st, set: (v: number) => (st = v), configurable: true });
    let target = 60; // the first frames see only part of the diagram's height
    let doneCalls = 0;
    followScrollTop(el, () => target, () => doneCalls++);
    const seen = [st];
    for (let f = 0; f < 200 && frames.length; f++) {
      if (f === growAt) target += grow; // the diagram's real height lands mid-glide
      frames.shift()!(f * 16);
      seen.push(st);
    }
    return { seen, end: st, target, doneCalls };
  }

  it("height that lands mid-glide lengthens the glide: no frame moves more than the cap, and it arrives", () => {
    for (const growAt of [1, 2, 5]) {
      const { seen, end, target, doneCalls } = run(growAt, 466);
      const steps = seen.slice(1).map((v, i) => v - seen[i]!);
      expect(Math.max(...steps)).toBeLessThanOrEqual(FOLLOW_MAX_STEP_PX);
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0); // never backwards
      expect(end).toBe(target);
      expect(doneCalls).toBe(1);
    }
  });

  it("a reader's wheel cancels it", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.push(cb), frames.length));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const el = document.createElement("div");
    let done = 0;
    followScrollTop(el, () => 500, () => done++);
    frames.shift()!(16);
    el.dispatchEvent(new Event("wheel"));
    expect(done).toBe(1);
  });

  it("another writer moving the view (a find jump) ends it: the jump is never overridden", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.push(cb), frames.length));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const el = document.createElement("div");
    let st = 0;
    Object.defineProperty(el, "scrollTop", { get: () => st, set: (v: number) => (st = v), configurable: true });
    let done = 0;
    followScrollTop(el, () => 500, () => done++);
    frames.shift()!(16);
    frames.shift()!(32);
    st = 20; // find scrolled back to a match
    frames.shift()?.(48);
    expect(st).toBe(20);
    expect(done).toBe(1);
    expect(frames.length).toBe(0);
  });

  it("both animators report arrival vs cancel; the send tween also yields to another writer", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.push(cb), frames.length));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const el = document.createElement("div");
    let st = 0;
    Object.defineProperty(el, "scrollTop", { get: () => st, set: (v: number) => (st = v), configurable: true });
    const outcomes: boolean[] = [];
    animateScrollTop(el, 300, (arrived) => outcomes.push(arrived));
    frames.shift()!(performance.now() + 16);
    st = 10; // a find jump mid-tween
    frames.shift()?.(performance.now() + 32);
    expect(st).toBe(10);
    followScrollTop(el, () => 30, (arrived) => outcomes.push(arrived));
    let guard = 0;
    while (frames.length && guard++ < 50) frames.shift()!(guard * 16);
    expect(outcomes).toEqual([false, true]);
  });
});
