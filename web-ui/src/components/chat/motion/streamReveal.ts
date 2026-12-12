/**
 * Steady reveal of a streaming assistant message (MINIMAL-UI M11): the pure pacing logic behind `useStreamReveal`.
 *
 * The daemon delivers text in bursts (a delta can carry several words or a line); the reader should see it arrive at
 * a steady pace instead. The displayed text is a PREFIX of the received text that advances:
 *   - at word granularity: it only ever ends right after a whitespace character (never inside a word), so a word
 *     appears whole; the received text's unfinished last word waits for its next delta (or the turn's end);
 *   - at a base pace that reads naturally (`--vs-reveal-wps` words/s, ~6 chars a word);
 *   - faster in proportion to the backlog, so it never trails the received text by more than about
 *     `--vs-reveal-max-lag` (the backlog is always cleared within that time at the current rate);
 *   - without stalls: with no new data it simply finishes the backlog at the base pace.
 * On the turn's end the caller shows the full text at once (`useStreamReveal`).
 */

export interface RevealPace {
  /** Base pace, in words per second. */
  wordsPerSec: number;
  /** The most the display may trail the received text, in ms (the rate grows with the backlog to keep this). */
  maxLagMs: number;
}

/** Average characters per word, spaces included (English prose; code is denser, which only reads faster). */
export const CHARS_PER_WORD = 6;

export const DEFAULT_REVEAL: RevealPace = { wordsPerSec: 40, maxLagMs: 300 };

/** Reveal rate in characters per second for a backlog of `backlog` characters. Never below the base pace. */
export function revealRate(backlog: number, pace: RevealPace = DEFAULT_REVEAL): number {
  const base = pace.wordsPerSec * CHARS_PER_WORD;
  if (backlog <= 0) return base;
  return Math.max(base, (backlog * 1000) / Math.max(1, pace.maxLagMs));
}

const WS = /\s/;

/**
 * The largest word boundary `b` with `from < b <= limit` in `text`, or `from` when there is none. A boundary is the
 * end of the text when `complete`, or a position right after a whitespace character (the space that ends a word is
 * shown with it). `limit` is clamped to the text.
 */
export function boundaryAtOrBefore(text: string, from: number, limit: number, complete: boolean): number {
  const end = Math.min(limit, text.length);
  if (complete && end === text.length && end > from) return end;
  for (let i = end; i > from; i--) {
    if (WS.test(text[i - 1]!)) return i;
  }
  return from;
}

/** The furthest position the reveal may reach now: the end of the text when complete, else its last boundary. */
export function revealLimit(text: string, complete: boolean): number {
  return complete ? text.length : boundaryAtOrBefore(text, 0, text.length, false);
}

export interface RevealState {
  /** Characters shown (always a word boundary of the text, or 0). */
  shown: number;
  /** Fractional character budget carried to the next step (so a slow pace still advances on average). */
  budget: number;
  /** The current rate (chars/s). Set when new text arrives (`revealRate` of the backlog then) and HELD until the
   *  display caught up, so a burst clears linearly within `maxLagMs` of its arrival (a rate recomputed from the
   *  shrinking backlog every frame would decay exponentially and trail for seconds). */
  rate?: number;
  /** The reveal limit at the previous step: a larger one means new text arrived. */
  limit?: number;
}

/**
 * Advance the reveal by `dtMs` of time. Pure. The budget accrues at the held rate and is spent only on whole words;
 * an unspent remainder carries over, bounded by the backlog so a long idle wait never banks a burst.
 */
export function stepReveal(state: RevealState, text: string, dtMs: number, complete: boolean, pace: RevealPace = DEFAULT_REVEAL): RevealState {
  const limit = revealLimit(text, complete);
  const shown = Math.min(state.shown, text.length);
  if (shown >= limit) return { shown, budget: 0, limit };
  const backlog = limit - shown;
  const arrived = state.limit == null || limit > state.limit || state.rate == null;
  const rate = arrived ? Math.max(state.rate ?? 0, revealRate(backlog, pace)) : state.rate!;
  const budget = Math.min(backlog, state.budget + (rate * Math.max(0, dtMs)) / 1000);
  const next = boundaryAtOrBefore(text, shown, shown + Math.floor(budget), complete);
  if (next <= shown) return { shown, budget, rate, limit };
  const caughtUp = next >= limit;
  return { shown: next, budget: caughtUp ? 0 : Math.max(0, budget - (next - shown)), ...(caughtUp ? {} : { rate }), limit };
}

/**
 * Soft fade (M11): the text revealed in one step, `[from, to)` in message offsets, and when (`at`, the frame time on
 * the document timeline, ms). Only steps younger than the fade are kept: an older word is plain text, so it can never
 * replay, whatever re-renders or remounts it.
 */
export interface FreshStep {
  from: number;
  to: number;
  at: number;
}

/** The fresh steps after revealing `[from, to)` at `at`: steps whose fade has ended by `at` are dropped. Pure. */
export function pushFresh(steps: readonly FreshStep[], from: number, to: number, at: number, fadeMs: number): FreshStep[] {
  const kept = steps.filter((s) => at - s.at < fadeMs);
  if (to > from) kept.push({ from, to, at });
  return kept;
}

/**
 * The fresh steps that fall in `[start, start + length)`, rebased to that range's own offsets and clipped to it, in
 * order. Pure. Used to hand each rendered segment and block only its own part of the fade.
 */
export function clipFresh(steps: readonly FreshStep[], start: number, length: number): FreshStep[] {
  const out: FreshStep[] = [];
  for (const s of steps) {
    const from = Math.max(0, s.from - start);
    const to = Math.min(length, s.to - start);
    if (to > from) out.push({ from, to, at: s.at });
  }
  return out;
}

/** A stable string for a block's fresh steps (memo key and the plugin's input); "" when there are none. */
export function freshKey(steps: readonly FreshStep[]): string {
  return steps.map((s) => `${s.from}-${s.to}@${s.at}`).join(",");
}

export function parseFreshKey(key: string): FreshStep[] {
  if (!key) return [];
  return key.split(",").map((part) => {
    const [range, at] = part.split("@");
    const [from, to] = (range ?? "").split("-");
    return { from: Number(from), to: Number(to), at: Number(at) };
  });
}
