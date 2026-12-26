import { useCallback, useLayoutEffect, useState, type RefObject } from "react";
import { useDemoEnv } from "@/context/DemoEnv";
import { useCommentsListStore } from "../data/useCommentsListStore";

/** The list never gets smaller than its bar, a heading and about one row. */
export const LIST_MIN = 140;
/** What stays of the tool above an open list. */
const PANE_RESERVE = 110;
/** A shorter pane than this is covered by the list instead. */
export const COVER_BELOW = 420;
const DEFAULT_SHARE = 0.62;

export interface ListHeight {
  /** The height to render now: the drag value, else the stored one, else 62% of the pane; always clamped. */
  shown: number | null;
  min: number;
  max: number;
  /** The pane is too short to split: the list covers the tool. */
  short: boolean;
  setDraft: (n: number | null) => void;
  commit: (n: number) => void;
  reset: () => void;
}

/**
 * Height of the open comment list, measured against the pane it hangs from (the parent of `ref`). The stored
 * size is clamped when shown and never written back clamped, so a larger window restores it.
 */
export function useListHeight(ref: RefObject<HTMLElement | null>, active: boolean): ListHeight {
  const env = useDemoEnv();
  const k = env.demo && env.scale > 0 ? env.scale : 1;
  const stored = useCommentsListStore((s) => s.height);
  const [draft, setDraft] = useState<number | null>(null);
  const [paneH, setPaneH] = useState(0);

  useLayoutEffect(() => {
    const pane = ref.current?.parentElement;
    if (!active || !pane) return undefined;
    const measure = () => setPaneH(Math.round(pane.getBoundingClientRect().height / k));
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(pane);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [ref, active, k]);

  // An unmeasured pane (first paint, jsdom) leaves the height to the CSS default.
  const measured = paneH > 0;
  const max = measured ? Math.max(paneH - PANE_RESERVE, 0) : 0;
  const min = Math.min(LIST_MIN, max);
  const clamp = useCallback((n: number) => Math.round(Math.min(Math.max(n, min), max)), [min, max]);
  const commit = useCallback(
    (n: number) => useCommentsListStore.getState().setHeight(measured ? clamp(n) : n),
    [clamp, measured],
  );
  const reset = useCallback(() => useCommentsListStore.getState().setHeight(null), []);

  return {
    shown: measured ? clamp(draft ?? stored ?? paneH * DEFAULT_SHARE) : null,
    min,
    max,
    short: measured && paneH < COVER_BELOW,
    setDraft,
    commit,
    reset,
  };
}
