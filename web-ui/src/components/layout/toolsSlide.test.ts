import { describe, expect, it } from "vitest";
import { settledLengths, slideBox, slideFrame, ZERO_LENGTHS, type SlideGeometry } from "./toolsSlide";

const base: SlideGeometry = {
  open: true,
  groupMain: 1660,
  railNow: 0,
  railTarget: 36,
  horizontal: true,
  handleNatural: 4,
  fitPx: null,
  sizePct: 20,
};
const linear = (t: number) => t;

describe("tools pane slide — settled lengths", () => {
  it("closed is zero everywhere", () => {
    expect(settledLengths({ ...base, open: false })).toEqual(ZERO_LENGTHS);
  });

  it("the user's split: the library's arithmetic on the group once the rail has its end width", () => {
    // Rail still 0 now, 36 at the end: the group ends 36px narrower.
    expect(settledLengths(base)).toEqual({ px: ((1660 - 36 - 4) * 20) / 100, handle: 4, rail: 36 });
    // Already at the end width: same result.
    expect(settledLengths({ ...base, groupMain: 1624, railNow: 36 })).toEqual(settledLengths(base));
  });

  it("a fit takes its px (no handle), capped at 80% of the group", () => {
    expect(settledLengths({ ...base, fitPx: 240 })).toEqual({ px: 240, handle: 0, rail: 36 });
    expect(settledLengths({ ...base, fitPx: 5000 }).px).toBeCloseTo(0.8 * (1660 - 36));
  });

  it("vertical (phones): the rail never takes from the group's height", () => {
    const v = settledLengths({ ...base, horizontal: false, railTarget: 0, railNow: 0, groupMain: 740, fitPx: 240 });
    expect(v).toEqual({ px: 240, handle: 0, rail: 0 });
  });
});

describe("tools pane slide — frames", () => {
  const to = { px: 300, handle: 4, rail: 36 };

  it("starts at `from`, ends exactly on the target, monotonic in between", () => {
    const plan = { from: ZERO_LENGTHS, start: 1000, dur: 380, ease: linear };
    expect(slideFrame(plan, 1000, to)).toEqual({ at: ZERO_LENGTHS, done: false });
    let last = -1;
    for (let now = 1000; now < 1380; now += 16) {
      const { at, done } = slideFrame(plan, now, to);
      expect(done).toBe(false);
      expect(at.px).toBeGreaterThanOrEqual(last);
      last = at.px;
    }
    expect(slideFrame(plan, 1380, to)).toEqual({ at: to, done: true });
    expect(slideFrame(plan, 9999, to)).toEqual({ at: to, done: true });
  });

  it("re-reads a moving target: the end still lands on the latest one", () => {
    const plan = { from: ZERO_LENGTHS, start: 0, dur: 380, ease: linear };
    expect(slideFrame(plan, 190, { ...to, px: 200 }).at.px).toBeCloseTo(100);
    expect(slideFrame(plan, 380, { ...to, px: 260 }).at).toEqual({ ...to, px: 260 });
  });

  it("a reversal mid-slide starts from the current lengths (no jump)", () => {
    const open = { from: ZERO_LENGTHS, start: 0, dur: 380, ease: linear };
    const mid = slideFrame(open, 152, to).at;
    const close = { from: mid, start: 152, dur: 380, ease: linear };
    expect(slideFrame(close, 152, ZERO_LENGTHS).at).toEqual(mid);
    expect(slideFrame(close, 200, ZERO_LENGTHS).at.px).toBeLessThan(mid.px);
    expect(slideFrame(close, 532, ZERO_LENGTHS)).toEqual({ at: ZERO_LENGTHS, done: true });
  });

  it("zero duration (reduced tokens) is immediate", () => {
    expect(slideFrame({ from: ZERO_LENGTHS, start: 0, dur: 0, ease: linear }, 0, to)).toEqual({ at: to, done: true });
  });

  it("the content box keeps the larger end: final size opening, starting size closing", () => {
    expect(slideBox(ZERO_LENGTHS, to)).toBe(300);
    expect(slideBox(to, ZERO_LENGTHS)).toBe(300);
  });
});
