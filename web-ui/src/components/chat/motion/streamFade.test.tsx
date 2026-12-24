import { act, render, renderHook } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clipFresh, freshKey, parseFreshKey, pushFresh, type FreshStep } from "./streamReveal";
import { easeFollowStep, FOLLOW_MAX_STEP_PX, followScrollTop } from "./motionTokens";
import { __resetStreamRevealForTests, useStreamRevealFresh } from "./useStreamReveal";
import { alignOffsets, rehypeFreshWords, syncFreshAnimations, type FreshRange } from "@/lib/rehypeFreshWords";
import { rehypeFindMarks } from "@/lib/rehypeFindMarks";
import { asRehypePlugin } from "@/components/comments/text/rehypeSourceLines";
import { MarkdownView } from "@/components/preview/MarkdownView";

/** MINIMAL-UI M11 soft fade + smooth line scroll: the pure parts and their wiring. */

describe("fresh ranges (pure)", () => {
  it("pushFresh keeps only steps younger than the fade, in order; an empty step adds nothing", () => {
    let s: FreshStep[] = [];
    s = pushFresh(s, 0, 6, 1000, 200);
    s = pushFresh(s, 6, 12, 1100, 200);
    s = pushFresh(s, 12, 12, 1150, 200);
    expect(s).toEqual([
      { from: 0, to: 6, at: 1000 },
      { from: 6, to: 12, at: 1100 },
    ]);
    // At 1200 the first step's fade (200ms) has ended: it is plain text from now on and is never wrapped again.
    s = pushFresh(s, 12, 18, 1200, 200);
    expect(s.map((x) => x.at)).toEqual([1100, 1200]);
  });

  it("clipFresh rebases to a range and clips at both ends; nothing outside it survives", () => {
    const steps: FreshStep[] = [
      { from: 5, to: 15, at: 1 },
      { from: 15, to: 30, at: 2 },
      { from: 30, to: 40, at: 3 },
    ];
    expect(clipFresh(steps, 10, 10)).toEqual([
      { from: 0, to: 5, at: 1 },
      { from: 5, to: 10, at: 2 },
    ]);
    expect(clipFresh(steps, 100, 10)).toEqual([]);
  });

  it("freshKey round-trips and is empty for none", () => {
    const steps: FreshStep[] = [{ from: 1, to: 4, at: 12.5 }, { from: 4, to: 9, at: 29.25 }];
    expect(parseFreshKey(freshKey(steps))).toEqual(steps);
    expect(freshKey([])).toBe("");
    expect(parseFreshKey("")).toEqual([]);
  });

  it("alignOffsets maps rendered characters back to the source through escapes and stripped indentation", () => {
    const src = "a \\*b\\* c\n   d";
    // remark renders "a *b* c\nd": the escapes and the continuation indent are consumed.
    const off = alignOffsets("a *b* c\nd", src, 0, src.length);
    expect(off.map((o) => src[o])).toEqual([..."a *b* c\nd"]);
    expect(off[off.length - 1]).toBe(src.length - 1);
  });
});

describe("smooth follow math (frame-rate independent)", () => {
  it("one 16ms frame lands where two 8ms frames do, and where four 4ms frames do", () => {
    const one = easeFollowStep(0, 22, 16, 130);
    const two = easeFollowStep(easeFollowStep(0, 22, 8, 130), 22, 8, 130);
    let four = 0;
    for (let i = 0; i < 4; i++) four = easeFollowStep(four, 22, 4, 130);
    expect(two).toBeCloseTo(one, 10);
    expect(four).toBeCloseTo(one, 10);
    // pos += (target - pos) * (1 - exp(-dt/130))
    expect(one).toBeCloseTo(22 * (1 - Math.exp(-16 / 130)), 10);
  });

  it("never overshoots and covers 63% of the gap in one time constant", () => {
    expect(easeFollowStep(0, 100, 130, 130)).toBeCloseTo(100 * (1 - Math.exp(-1)), 10);
    expect(easeFollowStep(0, 100, 10_000, 130)).toBeLessThanOrEqual(100);
    expect(easeFollowStep(50, 50, 16, 130)).toBe(50);
  });

  function drive(targetAt: (f: number) => number, frameMs: number, frames = 400) {
    const cbs: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (cbs.push(cb), cbs.length));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const el = document.createElement("div");
    let st = 0;
    Object.defineProperty(el, "scrollTop", { get: () => st, set: (v: number) => (st = v), configurable: true });
    let f = 0;
    let arrived: boolean | null = null;
    followScrollTop(el, () => targetAt(f), (a) => (arrived = a), undefined, 130);
    const seen = [st];
    for (; f < frames && cbs.length; f++) {
      clock += frameMs;
      cbs.shift()!(clock);
      seen.push(st);
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    return { seen, end: st, arrived, ms: f * frameMs };
  }

  it("eases a line step smoothly (no snap), never backwards, ending exactly on the target, at any frame rate", () => {
    const at60 = drive(() => 22, 1000 / 60);
    const at120 = drive(() => 22, 1000 / 120);
    for (const r of [at60, at120]) {
      const steps = r.seen.slice(1).map((v, i) => v - r.seen[i]!);
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...steps)).toBeLessThan(3);
      expect(r.end).toBe(22);
      expect(r.arrived).toBe(true);
    }
    // The same wall-clock curve: arrival times agree within a frame or two.
    expect(Math.abs(at60.ms - at120.ms)).toBeLessThan(40);
  });

  it("a whole block landing inside an eased follow becomes the capped glide (no frame over the cap)", () => {
    const r = drive((f) => (f < 3 ? 20 : 520), 16);
    const steps = r.seen.slice(1).map((v, i) => v - r.seen[i]!);
    expect(Math.max(...steps)).toBeLessThanOrEqual(FOLLOW_MAX_STEP_PX);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    expect(r.end).toBe(520);
  });
});

function renderFresh(md: string, ranges: FreshRange[], find?: string[]) {
  const plugins = [asRehypePlugin(rehypeFreshWords(ranges)), ...(find ? [asRehypePlugin(rehypeFindMarks({ terms: find, keyPrefix: "k" }))] : [])];
  const { container } = render(
    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={plugins}>
      {md}
    </ReactMarkdown>,
  );
  return container;
}

describe("rehypeFreshWords", () => {
  it("wraps only the fresh text, one span per text node per step, with its reveal time", () => {
    const md = "Old words here and new words";
    const c = renderFresh(md, [{ from: md.indexOf("new"), to: md.length, at: 42 }]);
    const spans = c.querySelectorAll(".vs-fresh");
    expect(spans).toHaveLength(1);
    expect(spans[0]!.textContent).toBe("new words");
    expect((spans[0] as HTMLElement).dataset.vsAt).toBe("42");
    expect(c.textContent).toBe(md);
  });

  it("a word spanning inline markup (bold, code, a link) fades as one, with one reveal time", () => {
    const md = "start **bo**ld `co`de [li](https://x.test)nk";
    const c = renderFresh(md, [{ from: md.indexOf("**bo"), to: md.length, at: 7 }]);
    const spans = Array.from(c.querySelectorAll<HTMLElement>(".vs-fresh"));
    expect(spans.every((s) => s.dataset.vsAt === "7")).toBe(true);
    // Every character after "start " is inside a fresh span (inside strong / code / a as well).
    const covered = spans.map((s) => s.textContent).join("");
    expect(covered.replace(/\s/g, "")).toBe("boldcodelink");
    expect(c.querySelector("strong .vs-fresh")).not.toBeNull();
    expect(c.querySelector("code .vs-fresh")).not.toBeNull();
    expect(c.querySelector("a .vs-fresh")).not.toBeNull();
    expect(c.textContent).toBe("start bold code link");
  });

  it("code blocks and tables never fade per word", () => {
    const md = "intro\n\n```js\nconst a = 1;\n```\n\n| h |\n|---|\n| cell |\n";
    const c = renderFresh(md, [{ from: 0, to: md.length, at: 1 }]);
    expect(c.querySelector("pre .vs-fresh")).toBeNull();
    expect(c.querySelector("table .vs-fresh")).toBeNull();
    expect(c.querySelector("p .vs-fresh")?.textContent).toBe("intro");
  });

  it("find marks still mark fresh text (the fade runs first, marks nest its text)", () => {
    const md = "alpha beta gamma";
    const c = renderFresh(md, [{ from: 6, to: md.length, at: 3 }], ["gamma"]);
    const mark = c.querySelector("mark.find-hit");
    expect(mark?.textContent).toBe("gamma");
    expect(mark?.closest(".vs-fresh")).not.toBeNull();
  });
});

describe("syncFreshAnimations: pinned to the reveal time, never replayed", () => {
  const tokens = () => ({ streamFade: 200, streamBlur: "3px" });
  let calls: Array<{ el: Element; startTime: number | null }>;
  beforeEach(() => {
    calls = [];
    (HTMLElement.prototype as unknown as { animate: unknown }).animate = function (this: HTMLElement) {
      const anim = { startTime: null as number | null, cancel: vi.fn() };
      calls.push({ el: this, get startTime() {
        return anim.startTime;
      } } as never);
      return anim as unknown as Animation;
    };
    Object.defineProperty(document, "timeline", { value: { currentTime: 1100 }, configurable: true });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  });

  it("starts one fade per span at its reveal time; a re-sync with the same time does nothing; an aged span gets none", () => {
    const root = document.createElement("div");
    root.innerHTML = `<p>old <span class="vs-fresh" data-vs-at="1050">new</span> <span class="vs-fresh" data-vs-at="800">aged</span></p>`;
    syncFreshAnimations(root, tokens);
    expect(calls).toHaveLength(1); // 1100 - 800 >= 200: already fully visible, no fade (never a replay)
    expect(calls[0]!.startTime).toBe(1050); // pinned to the reveal time, not "now"
    syncFreshAnimations(root, tokens);
    expect(calls).toHaveLength(1);
    // React reused the span for a newer word: it fades from that word's time.
    (root.querySelector("[data-vs-at='1050']") as HTMLElement).dataset.vsAt = "1090";
    syncFreshAnimations(root, tokens);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.startTime).toBe(1090);
  });
});

describe("useStreamRevealFresh", () => {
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
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) {
      now += 16;
      const run = frames.splice(0);
      act(() => run.forEach((cb) => cb(now)));
    }
  };

  it("lists each revealed step with its frame time while live; null once the turn ends (no spans left)", () => {
    const { result, rerender } = renderHook(({ t, live }) => useStreamRevealFresh(t, live, "f1"), { initialProps: { t: "one two three ", live: true } });
    expect(result.current.fresh).toEqual([]);
    tick(2);
    expect(result.current.text).toBe("one ");
    expect(result.current.fresh).toEqual([{ from: 0, to: 4, at: 32 }]);
    tick(20);
    expect(result.current.text).toBe("one two three ");
    // Only steps younger than the fade remain.
    for (const s of result.current.fresh!) expect(now - s.at).toBeLessThan(200 + 16 * 20);
    rerender({ t: "one two three four", live: false });
    expect(result.current).toEqual({ text: "one two three four", fresh: null });
  });

  it("a remount / reload shows all it has with nothing fresh (no fade replay)", () => {
    const long = "word ".repeat(100);
    const { result } = renderHook(() => useStreamRevealFresh(long, true, "f2"));
    expect(result.current.text).toBe(long);
    expect(result.current.fresh).toEqual([]);
  });

  it("reduced motion: no pacing, nothing fresh", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), addEventListener() {}, removeEventListener() {} }));
    const { result } = renderHook(() => useStreamRevealFresh("a b c ", true, "f3"));
    expect(result.current).toEqual({ text: "a b c ", fresh: null });
  });
});

describe("DOM after the stream ends is identical to a fresh render", () => {
  it("the turn-end render drops every fade span: same innerHTML as a message rendered whole", () => {
    const md = "First paragraph with **bold** text.\n\nSecond one with `code` and a [link](https://x.test).\n";
    const blocks = ["First paragraph with **bold** text.\n\n", "Second one with `code` and a [link](https://x.test).\n"];
    const { container, rerender } = render(<MarkdownView source={md} blocks={blocks} fresh={[{ from: 20, to: md.length, at: 5 }]} />);
    expect(container.querySelectorAll(".vs-fresh").length).toBeGreaterThan(0);
    rerender(<MarkdownView source={md} blocks={blocks} />);
    expect(container.querySelectorAll(".vs-fresh")).toHaveLength(0);
    // A message rendered whole (history, a reload): no blocks at all.
    const whole = render(<MarkdownView source={md} />);
    expect(container.innerHTML).toBe(whole.container.innerHTML);
  });
});
