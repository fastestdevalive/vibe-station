import { useLayoutEffect, useState, type RefObject } from "react";

export const OVERVIEW_KANBAN_MIN_PX = 640;

/**
 * True while the element's content box is narrower than `minPx`. A width of 0 (not laid out yet, or jsdom) reads
 * as "unknown" and stays false, so nothing is forced to a narrow layout on a guess. Measured before first paint,
 * then followed with a ResizeObserver.
 */
export function useNarrowContainer(ref: RefObject<HTMLElement | null>, minPx: number): boolean {
  const [narrow, setNarrow] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = (w: number) => setNarrow(w > 0 && w < minPx);
    apply(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      apply(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, minPx]);

  return narrow;
}
