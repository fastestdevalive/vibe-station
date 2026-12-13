import { describe, expect, it } from "vitest";
import { boundaryAtOrBefore, CHARS_PER_WORD, DEFAULT_REVEAL, revealLimit, revealRate, stepReveal, type RevealState } from "./streamReveal";

const base = DEFAULT_REVEAL.wordsPerSec * CHARS_PER_WORD;

describe("revealRate", () => {
  it("is the base pace for a small backlog and grows with the backlog beyond it", () => {
    expect(revealRate(0)).toBe(base);
    expect(revealRate(10)).toBe(base);
    // 3000 chars must clear within maxLag (300ms): 10 000 chars/s.
    expect(revealRate(3000)).toBe(10_000);
    expect(revealRate(6000)).toBe(2 * revealRate(3000));
  });
});

describe("word boundaries", () => {
  it("only ever ends right after whitespace (or at the end of a complete text)", () => {
    const t = "hello brave new world";
    expect(boundaryAtOrBefore(t, 0, 3, false)).toBe(0);
    expect(boundaryAtOrBefore(t, 0, 8, false)).toBe(6);
    expect(boundaryAtOrBefore(t, 0, t.length, false)).toBe(16);
    expect(boundaryAtOrBefore(t, 0, t.length, true)).toBe(t.length);
    expect(revealLimit(t, false)).toBe(16); // "world" may still be growing
    expect(revealLimit(t, true)).toBe(t.length);
    expect(revealLimit("one\ntwo", false)).toBe(4);
  });
});

/** Drive a stream: `arrivals` are [ms, appended text]; steps every `frame` ms; returns per-frame [t, shown, received]. */
function simulate(arrivals: [number, string][], until: number, frame = 16) {
  let text = "";
  let st: RevealState = { shown: 0, budget: 0 };
  const out: { t: number; shown: number; text: string }[] = [];
  const queue = [...arrivals];
  for (let t = 0; t <= until; t += frame) {
    while (queue.length && queue[0]![0] <= t) text += queue.shift()![1];
    st = stepReveal(st, text, frame, false);
    out.push({ t, shown: st.shown, text });
  }
  return out;
}

const words = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `word${from + i} `).join("");

describe("stepReveal", () => {
  it("never splits a word: every shown prefix ends after whitespace", () => {
    const run = simulate([[0, words(40)], [200, words(40, 40)]], 2000);
    for (const f of run) if (f.shown > 0) expect(/\s/.test(f.text[f.shown - 1]!)).toBe(true);
  });

  it("is steady: a burst of 40 words is revealed over several frames at the base pace, not at once", () => {
    const run = simulate([[0, words(40)]], 2000);
    const steps = run.map((f, i) => f.shown - (run[i - 1]?.shown ?? 0)).filter((d) => d > 0);
    expect(steps.length).toBeGreaterThan(10);
    // No single frame shows more than ~2 words at the base pace (+1 word of boundary rounding).
    expect(Math.max(...steps)).toBeLessThanOrEqual(3 * "word00 ".length);
  });

  it("bounded lag: a huge backlog is cleared within about maxLag", () => {
    const big = words(2000);
    const run = simulate([[0, big]], 1000);
    const caughtUp = run.find((f) => f.shown === revealLimit(big, false))!;
    expect(caughtUp.t).toBeLessThanOrEqual(DEFAULT_REVEAL.maxLagMs + 100);
  });

  it("never stalls: with no new data the backlog finishes at the base pace", () => {
    const run = simulate([[0, words(10)]], 3000);
    expect(run[run.length - 1]!.shown).toBe(revealLimit(words(10), false));
  });

  it("an unfinished last word waits for its next delta", () => {
    const run = simulate([[0, "alpha beta gam"], [500, "ma delta "]], 1000);
    expect(run.find((f) => f.t === 400)!.shown).toBe("alpha beta ".length);
    expect(run[run.length - 1]!.shown).toBe("alpha beta gamma delta ".length);
  });

  it("a long idle wait never banks a burst (the budget is bounded by the backlog)", () => {
    let st: RevealState = { shown: 0, budget: 0 };
    st = stepReveal(st, "", 5000, false);
    expect(st.budget).toBe(0);
    st = stepReveal(st, words(20), 16, false);
    expect(st.shown).toBeLessThanOrEqual(2 * "word00 ".length);
  });

  it("clamps when the text shrinks (an edit / fork rewrote it)", () => {
    expect(stepReveal({ shown: 50, budget: 0 }, "short ", 16, false).shown).toBe(6);
  });
});
