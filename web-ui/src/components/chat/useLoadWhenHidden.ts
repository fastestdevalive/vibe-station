import { useEffect, useRef, useState } from "react";
import type { NormalizedEvent } from "@/api/types";

/** Past this many rows only the header button loads more. Well under the live
 *  trim's size, so auto-loading can never fight it (trim → load → trim). */
export const AUTO_LOAD_MAX_ROWS = 2000;

/**
 * A window can start inside a turn and hold only rows that render nothing (e.g.
 * the active turn's thinking). Then load earlier without a scroll, at most once
 * per window head, so a failed load does not loop.
 */
export function useLoadWhenHidden({
  events,
  visibleCount,
  hasMore,
  loadingEarlier,
  startLoadEarlier,
}: {
  events: NormalizedEvent[];
  visibleCount: number;
  hasMore: boolean | undefined;
  loadingEarlier: boolean | undefined;
  /** Returns undefined when nothing started (no handler, or a load is pending). */
  startLoadEarlier: () => Promise<void> | undefined;
}): void {
  const triedHeadRef = useRef<string | null>(null);
  // Re-runs the check once a load settles, even if it changed nothing.
  const [, setSettled] = useState(0);
  useEffect(() => {
    if (visibleCount > 0 || !hasMore || loadingEarlier) return;
    if (events.length === 0 || events.length >= AUTO_LOAD_MAX_ROWS) return;
    const head = events[0]!.id;
    if (triedHeadRef.current === head) return;
    const load = startLoadEarlier();
    if (!load) return;
    triedHeadRef.current = head;
    void load.then(() => setSettled((n) => n + 1));
  });
}
