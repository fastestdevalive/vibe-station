import { useCallback, useEffect, useRef, type MutableRefObject, type RefObject } from "react";
import type { NormalizedEvent } from "@/api/types";
import { itemAnchorKey } from "./messageNav";
import type { RenderItem } from "./renderItem";

/**
 * A trim can cut inside a turn, so thousands of rows may render as one or two:
 * the oldest edge comes on screen, loads earlier, gets trimmed again, forever.
 * So once that edge has been on screen while pinned to the bottom, trimming is
 * held until the reader leaves the bottom or the row that was newest then
 * (remembered by `logSeq`; row keys can change) has scrolled off the top.
 * So one run that keeps growing with the top edge on screen is not trimmed
 * until it ends.
 */
export function useHoldTrimAtTop({
  listRef,
  atBottomRef,
  events,
  items,
  seqIndex,
  topPx,
  onHold,
}: {
  listRef: RefObject<HTMLElement | null>;
  atBottomRef: MutableRefObject<boolean>;
  events: NormalizedEvent[];
  items: RenderItem[];
  seqIndex: Map<number, string>;
  /** `scrollTop` under this shows the oldest edge. */
  topPx: number;
  onHold: ((hold: boolean) => void) | undefined;
}): void {
  /** Null while not held; `seq` is null until a row renders. */
  const latchRef = useRef<{ seq: number | null } | null>(null);
  const reportedRef = useRef(false);

  const evaluate = useCallback(() => {
    const container = listRef.current?.parentElement;
    if (!container) return;
    const newestRendered = () => {
      for (let i = events.length - 1; i >= 0; i--) {
        const seq = events[i]!.logSeq;
        if (seq != null && seqIndex.has(seq)) return seq;
      }
      return null;
    };
    const scrolledOff = (seq: number) => {
      const anchor = seqIndex.get(seq);
      if (!anchor) return false;
      const index = items.findIndex((item) => itemAnchorKey(item)?.split(" ").includes(anchor));
      if (index < 0) return false;
      const row = listRef.current?.querySelector(`[data-row-index="${index}"]`);
      // Not mounted: the virtualizer dropped it, unless the whole list still fits under the top edge.
      if (!row) return container.scrollTop >= topPx;
      return row.getBoundingClientRect().bottom < container.getBoundingClientRect().top;
    };

    const latch = latchRef.current;
    if (!atBottomRef.current) latchRef.current = null;
    else if (!latch) {
      if (events.length > 0 && container.scrollTop < topPx) latchRef.current = { seq: newestRendered() };
    } else if (latch.seq == null) latch.seq = newestRendered();
    else if (scrolledOff(latch.seq)) latchRef.current = null;

    const hold = latchRef.current != null;
    if (hold !== reportedRef.current) {
      reportedRef.current = hold;
      onHold?.(hold);
    }
  }, [listRef, atBottomRef, events, items, seqIndex, topPx, onHold]);

  // A passive effect: the layout effects that pin the view have run by now.
  useEffect(evaluate);

  const evaluateRef = useRef(evaluate);
  evaluateRef.current = evaluate;
  useEffect(() => {
    const container = listRef.current?.parentElement;
    if (!container) return;
    const onScroll = () => evaluateRef.current();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => container.removeEventListener("scroll", onScroll);
  }, [listRef]);

  // Release on unmount, so the next list starts unheld.
  const onHoldRef = useRef(onHold);
  onHoldRef.current = onHold;
  useEffect(
    () => () => {
      if (reportedRef.current) onHoldRef.current?.(false);
      reportedRef.current = false;
      latchRef.current = null;
    },
    [],
  );
}
