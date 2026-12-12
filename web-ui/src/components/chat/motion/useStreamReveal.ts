import { useEffect, useRef, useState } from "react";
import { motionTokens, prefersReducedMotion } from "./motionTokens";
import { pushFresh, stepReveal, type FreshStep, type RevealPace, type RevealState } from "./streamReveal";

/**
 * Steady reveal of the live streaming message (MINIMAL-UI M11), the ONE owner of displayed-vs-received text. The
 * pacing itself is pure (`streamReveal.ts`); this hook only drives it, at most once per animation frame, and
 * re-renders only when the shown prefix actually moved.
 *
 * - `live` (the message is the live tail of an active turn) on: the returned text is a word-boundary prefix of
 *   `text` that advances at a steady, backlog-adaptive pace.
 * - `live` off (the turn ended, the message is no longer the tail), reduced motion (M7) or no rAF: the full `text`,
 *   at once, as today.
 * - Never a replay: only a message first seen live and still short (its first delta, `FRESH_MAX_CHARS`) is revealed
 *   from its start. A row first mounted with more text (a reload, history, a virtualization remount, scroll-back,
 *   fork, edit) or one seen before under `key` (a remount) shows all it has at once and paces only what arrives next.
 * - Soft fade: while pacing, `fresh` lists the steps revealed within the last `--vs-stream-fade` (message offsets and
 *   frame time) for the renderer to fade in. Text shown at once (the start of a remount, the turn's end, reduced
 *   motion) is never fresh, and with pacing off `fresh` is null, so the rendered message carries no effect spans.
 */
const FRESH_MAX_CHARS = 200;
/** Keys of live messages already mounted once (a remount is never a fresh start). Dropped when they stop being live;
 *  bounded (oldest first) for rows that unmount while still live and never come back. */
const seen = new Set<string>();
const SEEN_MAX = 200;
function markSeen(key: string): void {
  seen.delete(key);
  seen.add(key);
  if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
}
/** A frame gap longer than this (a stall, a background tab) is not banked as reveal time: no burst after it. */
const MAX_FRAME_DT = 100;

function pace(): RevealPace {
  const t = motionTokens();
  return { wordsPerSec: t.revealWps, maxLagMs: t.revealMaxLag };
}

export interface StreamReveal {
  /** The displayed text: a word-boundary prefix of the received text while pacing, else all of it. */
  text: string;
  /** The just-revealed steps still fading in; null when not pacing. */
  fresh: readonly FreshStep[] | null;
}

const NO_FRESH: readonly FreshStep[] = [];

export function useStreamReveal(text: string, live: boolean, key?: string): string {
  return useStreamRevealFresh(text, live, key).text;
}

export function useStreamRevealFresh(text: string, live: boolean, key?: string): StreamReveal {
  const pacing = live && !prefersReducedMotion() && typeof requestAnimationFrame === "function";
  const [shown, setShown] = useState(() => {
    if (!pacing) return text.length;
    const fresh = text.length <= FRESH_MAX_CHARS && !(key != null && seen.has(key));
    if (key != null) markSeen(key);
    return fresh ? 0 : text.length;
  });
  const [fresh, setFresh] = useState<readonly FreshStep[]>(NO_FRESH);
  // Pacing that starts after mount (a thinking block opened mid-stream, a row that becomes the live tail) starts
  // from everything already received: never a replay. Derived state, adjusted during render (no stale frame).
  const [wasPacing, setWasPacing] = useState(pacing);
  let current = shown;
  let currentFresh = fresh;
  if (pacing !== wasPacing) {
    setWasPacing(pacing);
    if (pacing) {
      current = text.length;
      setShown(current);
    }
    currentFresh = NO_FRESH;
    setFresh(NO_FRESH);
  }
  const shownRef = useRef(current);
  shownRef.current = current;
  const textRef = useRef(text);
  textRef.current = text;

  useEffect(() => {
    if (!pacing) {
      if (key != null) seen.delete(key);
      return undefined;
    }
    if (key != null) markSeen(key);
    const p = pace();
    const fadeMs = motionTokens().streamFade;
    let state: RevealState = { shown: shownRef.current, budget: 0 };
    let steps: FreshStep[] = [];
    let raf = 0;
    let last = performance.now();
    const frame = (now: number) => {
      const dt = Math.min(MAX_FRAME_DT, Math.max(0, now - last));
      last = now;
      const next = stepReveal(state, textRef.current, dt, false, p);
      if (next.shown !== state.shown) {
        if (fadeMs > 0) {
          steps = pushFresh(steps, state.shown, next.shown, now, fadeMs);
          setFresh(steps);
        }
        setShown(next.shown);
      }
      state = next;
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [pacing, key]);

  if (!pacing) return { text, fresh: null };
  return { text: text.slice(0, Math.min(current, text.length)), fresh: currentFresh };
}

/** Test seam. */
export function __resetStreamRevealForTests(): void {
  seen.clear();
}
