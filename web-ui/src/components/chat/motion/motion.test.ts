import { afterEach, describe, expect, it, vi } from "vitest";
import { animateScrollTop, cubicBezier, DEFAULT_MOTION, motionTokens, settleTime } from "./motionTokens";
import { __resetSendForTests, armSend, consumeSend, disarmSend, hasArmedSend, playSendRise } from "./sendRise";

function mockReducedMotion(on: boolean) {
  return vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({ matches: on && q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.style.cssText = "";
  document.body.innerHTML = "";
  __resetSendForTests();
});

describe("motionTokens", () => {
  it("falls back to the approved starting values when the tokens are unset", () => {
    expect(motionTokens()).toEqual(DEFAULT_MOTION);
  });

  it("reads tuned tokens live (ms and s units, unitless anchor)", () => {
    const root = document.documentElement.style;
    root.setProperty("--vs-dur-scroll", "0.5s");
    root.setProperty("--vs-dur-collapse", "300ms");
    root.setProperty("--vs-dur-move", "0.25s");
    root.setProperty("--vs-rise-sent", "5px");
    root.setProperty("--vs-anchor", "0.4");
    const t = motionTokens();
    expect(t.durScroll).toBe(500);
    expect(t.durCollapse).toBe(300);
    expect(t.durMove).toBe(250);
    expect(t.riseSent).toBe("5px");
    expect(t.anchor).toBe(0.4);
  });
});

describe("cubicBezier", () => {
  it("pins the endpoints and is monotone for the move curve", () => {
    const f = cubicBezier(DEFAULT_MOTION.easeMove);
    expect(f(0)).toBe(0);
    expect(f(1)).toBe(1);
    let prev = 0;
    for (let i = 1; i < 20; i++) {
      const v = f(i / 20);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
    // ease-out-ish: well ahead of linear at the midpoint
    expect(f(0.5)).toBeGreaterThan(0.7);
  });

  it("is linear for an unparsable value", () => {
    expect(cubicBezier("ease")(0.3)).toBeCloseTo(0.3);
  });
});

describe("animateScrollTop", () => {
  it("jumps under reduced motion and calls onDone once", () => {
    mockReducedMotion(true);
    const el = document.createElement("div");
    const done = vi.fn();
    animateScrollTop(el, 400, done);
    expect(el.scrollTop).toBe(400);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("a wheel from the reader cancels the tween", () => {
    mockReducedMotion(false);
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const el = document.createElement("div");
    const done = vi.fn();
    animateScrollTop(el, 400, done);
    expect(raf).toHaveBeenCalled();
    el.dispatchEvent(new Event("wheel"));
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("a target getter is read every frame, so a target that moves mid-tween is steered to", () => {
    mockReducedMotion(false);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const el = document.createElement("div");
    let target = 400;
    const done = vi.fn();
    animateScrollTop(el, () => target, done);
    target = 448; // the viewport resized (the composer emptied after the send)
    now.mockReturnValue(DEFAULT_MOTION.durScroll);
    frames.shift()!(DEFAULT_MOTION.durScroll);
    expect(el.scrollTop).toBe(448);
    expect(done).toHaveBeenCalledTimes(1);
  });

  // a later send's composer collapsing grows the viewport mid-lift and the browser clamps the view to the
  // end before the frame. That is not a move: the lift skips that frame (the owner's resize pass restores it before
  // paint) and carries on; it never cancels (which dropped the send's follow). A move elsewhere still cancels.
  function scroller(h: { content: number; ch: number }) {
    const el = document.createElement("div");
    let st = 0;
    Object.defineProperty(el, "scrollHeight", { get: () => h.content, configurable: true });
    Object.defineProperty(el, "clientHeight", { get: () => h.ch, configurable: true });
    Object.defineProperty(el, "scrollTop", {
      get: () => (st = Math.max(0, Math.min(st, h.content - h.ch))), // the browser clamps on layout
      set: (v: number) => (st = Math.max(0, Math.min(v, h.content - h.ch))),
      configurable: true,
    });
    return el;
  }

  it("a clamp to the end mid-tween is not a move: one frame skipped, restored by the owner, the lift goes on", () => {
    mockReducedMotion(false);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
    vi.spyOn(performance, "now").mockReturnValue(0);
    const h = { content: 2000, ch: 500 };
    const el = scroller(h);
    el.scrollTop = 1000;
    const done = vi.fn();
    animateScrollTop(el, 1400, done);
    frames.shift()!(DEFAULT_MOTION.durScroll * 0.25);
    const mid = el.scrollTop;
    expect(mid).toBeGreaterThan(1000);
    h.ch = 2000 - (mid - 40); // the viewport grows 40px past the view: clamped to the old end
    expect(el.scrollTop).toBe(mid - 40);
    frames.shift()!(DEFAULT_MOTION.durScroll * 0.4);
    expect(done).not.toHaveBeenCalled(); // not cancelled
    expect(el.scrollTop).toBe(mid - 40); // nothing written that frame
    // The owner grows the tail and restores the position before paint; the lift carries on forward to the target.
    h.content = 2400;
    el.scrollTop = mid;
    let guard = 0;
    while (frames.length && guard++ < 50) frames.shift()!(DEFAULT_MOTION.durScroll * (0.5 + guard * 0.1));
    expect(done).toHaveBeenCalledWith(true);
    expect(el.scrollTop).toBe(1400);
  });

  it("a clamp nobody restores is adopted on the next frame (no cancel); a move away from the end still cancels", () => {
    mockReducedMotion(false);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockReturnValue(0);
    const h = { content: 2000, ch: 500 };
    const el = scroller(h);
    el.scrollTop = 1000;
    const done = vi.fn();
    animateScrollTop(el, () => h.content - h.ch, done);
    frames.shift()!(DEFAULT_MOTION.durScroll * 0.25);
    const mid = el.scrollTop;
    h.ch = 2000 - (mid - 40); // clamped, and never restored
    frames.shift()!(DEFAULT_MOTION.durScroll * 0.4);
    frames.shift()!(DEFAULT_MOTION.durScroll * 0.5);
    expect(done).not.toHaveBeenCalled();
    // A reader / jump moving the view somewhere that is not the end cancels.
    h.content = 4000;
    el.scrollTop = 200;
    frames.shift()!(DEFAULT_MOTION.durScroll * 0.6);
    expect(done).toHaveBeenCalledWith(false);
  });
});

describe("settleTime", () => {
  it("is when the move curve has covered the fraction, within the duration", () => {
    const at = settleTime(DEFAULT_MOTION.easeMove, 400);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(400);
    expect(cubicBezier(DEFAULT_MOTION.easeMove)(at / 400)).toBeGreaterThanOrEqual(0.979);
    expect(settleTime(DEFAULT_MOTION.easeMove, 0)).toBe(0);
  });
});

describe("sendRise", () => {
  function bubbleRow(): { row: HTMLElement; bubble: HTMLElement } {
    const row = document.createElement("div");
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble";
    row.appendChild(bubble);
    document.body.appendChild(row);
    return { row, bubble };
  }

  it("arms, recognises and consumes an own send", () => {
    expect(hasArmedSend("s1")).toBe(false);
    armSend("s1");
    expect(hasArmedSend("s1")).toBe(true);
    consumeSend("s1");
    expect(hasArmedSend("s1")).toBe(false);
    armSend("s2");
    disarmSend("s2");
    expect(hasArmedSend("s2")).toBe(false);
  });

  it("rises the bubble a few px in place, never a ghost from the composer", () => {
    mockReducedMotion(false);
    const { row, bubble } = bubbleRow();
    const animate = vi.fn(() => ({}) as Animation);
    bubble.animate = animate as unknown as HTMLElement["animate"];
    playSendRise(row, 0);
    expect(animate).toHaveBeenCalledTimes(1);
    const [frames, opts] = animate.mock.calls[0] as unknown as [Keyframe[], KeyframeAnimationOptions];
    expect(frames).toEqual([
      { opacity: 0, translate: `0 ${DEFAULT_MOTION.riseSent}` },
      { opacity: 1, translate: "0 0" },
    ]);
    expect(opts).toMatchObject({ duration: DEFAULT_MOTION.durSent, delay: 0, fill: "backwards" });
    expect(document.querySelector(".vs-lift-ghost")).toBeNull();
  });

  it("waits for the anchor scroll to settle before it shows the bubble", () => {
    mockReducedMotion(false);
    const { row, bubble } = bubbleRow();
    const animate = vi.fn(() => ({}) as Animation);
    bubble.animate = animate as unknown as HTMLElement["animate"];
    playSendRise(row, 240);
    const opts = (animate.mock.calls[0] as unknown as [Keyframe[], KeyframeAnimationOptions])[1];
    expect(opts.delay).toBe(settleTime(DEFAULT_MOTION.easeMove, DEFAULT_MOTION.durScroll));
  });

  it("reduced motion: opacity only, no delay", () => {
    mockReducedMotion(true);
    const { row, bubble } = bubbleRow();
    const animate = vi.fn(() => ({}) as Animation);
    bubble.animate = animate as unknown as HTMLElement["animate"];
    playSendRise(row, 240);
    const [frames, opts] = animate.mock.calls[0] as unknown as [Keyframe[], KeyframeAnimationOptions];
    expect(frames).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(opts).toMatchObject({ duration: DEFAULT_MOTION.durReduced });
    expect(opts.delay).toBeUndefined();
  });
});
