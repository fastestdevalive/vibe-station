import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  useVirtualizer,
  defaultRangeExtractor,
  measureElement as defaultMeasureElement,
  type Virtualizer,
} from "@tanstack/react-virtual";

/** Fallback line height when the measure span hasn't resolved yet. */
export const DEFAULT_LH = 20;

export interface UseCodeVirtualizerOptions {
  lines: string[];
  scrollEl: HTMLElement | null;
  enabled: boolean;
  /** 1-based target line to force into the rendered range (jump-to-line). */
  highlightLine: number | null;
  /** 1-based lines kept mounted wherever they scroll (an open comment box must not lose its editor). */
  pinnedLines?: readonly number[];
}

export interface UseCodeVirtualizerResult {
  virtualizer: Virtualizer<HTMLElement, Element>;
  scrollMargin: number;
  lh: number;
  /** Attach to the sizer div so `scrollMargin` can be measured. */
  sizerRef: RefObject<HTMLDivElement | null>;
  /** Attach to the hidden one-line measure span (observes LH). */
  measureRef: RefObject<HTMLSpanElement | null>;
  /** Clear any captured/pending metrics anchor before a programmatic scroll. */
  cancelAnchor: () => void;
}

/**
 * Virtual-scroll wrapper for the code viewer (Decisions 7–9). Owns:
 * - a hidden one-line measure `<span>` (via `measureRef`) whose `ResizeObserver`
 *   yields the effective line-height `LH`, surviving font-scale changes that a
 *   viewport observer would miss;
 * - one-line height estimates (`estimateSize: () => lhValue`, since rows never
 *   soft-wrap; `measureElement` corrects taller rows such as inline comments);
 * - `scrollMargin` (distance from the scroller top to the sizer top);
 * - a `rangeExtractor` that unions the default visible range with the
 *   jump-to-line target so the target row is in the DOM in the same commit;
 * - scroll-position preservation across an `LH` change.
 */
export function useCodeVirtualizer({
  lines,
  scrollEl,
  enabled,
  highlightLine,
  pinnedLines,
}: UseCodeVirtualizerOptions): UseCodeVirtualizerResult {
  const measureRef = useRef<HTMLSpanElement | null>(null);
  const [lh, setLh] = useState(DEFAULT_LH);

  // Measure the one-line span (line-height). The span carries a single `0`
  // glyph and the same font as the code viewer.
  useLayoutEffect(() => {
    const el = measureRef.current;
    if (!enabled || !el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      const lhVal = parseFloat(cs.lineHeight);
      setLh(Number.isFinite(lhVal) && lhVal > 0 ? lhVal : rect.height > 0 ? rect.height : DEFAULT_LH);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [enabled]);

  const lhValue = Number.isFinite(lh) && lh > 0 ? lh : DEFAULT_LH;

  // scrollMargin: distance from the scroller's content top to the sizer top.
  const [scrollMargin, setScrollMargin] = useState(0);
  const sizerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!enabled || !scrollEl || !sizerRef.current) return;
    const sizer = sizerRef.current;
    setScrollMargin(sizer.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop);
  }, [enabled, scrollEl, lines.length]);

  const virtualizer = useVirtualizer({
    count: lines.length,
    enabled,
    getScrollElement: () => scrollEl,
    // `.workspace-code-line { width: max-content }` prevents soft-wrapping, so every row is one line tall.
    estimateSize: () => lhValue,
    overscan: 20,
    // A 0px measurement means "not laid out" (display:none pane, no layout in
    // jsdom), never a real 0-height line. Trusting it would collapse the total
    // size and mount ever more rows each commit — fall back to the estimate.
    measureElement: (el, entry, instance) => {
      const size = defaultMeasureElement(el, entry, instance);
      return size > 0 ? size : instance.options.estimateSize(instance.indexFromElement(el));
    },
    scrollMargin,
    useFlushSync: false,
    rangeExtractor: (range) => {
      const idxs = defaultRangeExtractor(range);
      const set = new Set(idxs);
      if (highlightLine != null && highlightLine >= 1 && highlightLine <= lines.length) {
        set.add(highlightLine - 1);
      }
      for (const n of pinnedLines ?? []) {
        if (n >= 1 && n <= lines.length) set.add(n - 1);
      }
      return Array.from(set).sort((a, b) => a - b);
    },
  });

  // Preserve the viewport when LH changes (font bump, pinch).
  // The anchor (first row ending below the scroll offset + the offset into it)
  // is captured continuously from the OLD layout — by the time this effect
  // sees new metrics the virtualizer's cache is already a mix of old measured
  // sizes and new estimates, so reading the anchor here would be wrong.
  const anchorRef = useRef<{ index: number; offset: number } | null>(null);
  const captureAnchor = () => {
    if (!enabled || !scrollEl) return;
    const top = scrollEl.scrollTop;
    const first = virtualizer.getVirtualItemForOffset(top);
    if (first) anchorRef.current = { index: first.index, offset: top - first.start };
  };
  const captureAnchorRef = useRef(captureAnchor);
  captureAnchorRef.current = captureAnchor;
  useEffect(() => {
    if (!enabled || !scrollEl) return;
    const onScroll = () => captureAnchorRef.current();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollEl.removeEventListener("scroll", onScroll);
  }, [enabled, scrollEl]);

  const pendingAnchorRef = useRef<{ index: number; offset: number; passes: number } | null>(null);
  const cancelAnchor = useCallback(() => {
    pendingAnchorRef.current = null;
    anchorRef.current = null;
  }, []);
  const applyPendingAnchor = () => {
    const pending = pendingAnchorRef.current;
    if (!pending || !scrollEl) return;
    virtualizer.getTotalSize();
    const [start] = virtualizer.getOffsetForIndex(pending.index, "start") ?? [scrollEl.scrollTop];
    scrollEl.scrollTop = start + pending.offset;
    if (--pending.passes <= 0) {
      pendingAnchorRef.current = null;
      captureAnchor();
    }
  };

  const prevMetricsRef = useRef({ lh: lhValue });
  useLayoutEffect(() => {
    const prev = prevMetricsRef.current;
    const changed = prev.lh !== lhValue;
    prevMetricsRef.current = { lh: lhValue };
    if (!enabled || !scrollEl) return;
    if (!changed) {
      captureAnchor();
      return;
    }
    const anchor = anchorRef.current;
    if (!anchor) return;
    virtualizer.measure();
    // getOffsetForIndex reads the cached measurements without recomputing;
    // getTotalSize() forces the post-measure() recompute (NEW layout).
    virtualizer.getTotalSize();
    // The sizer's DOM height still reflects the OLD total in this commit, so a
    // far scrollTop assignment would be clamped. Keep the anchor pending and
    // re-apply on the next commits (after the sizer has its new height).
    pendingAnchorRef.current = {
      index: anchor.index,
      offset: anchor.offset * (lhValue / prev.lh),
      passes: 3,
    };
    applyPendingAnchor();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lhValue, enabled, scrollEl, virtualizer]);

  // Runs after every commit: finish a pending post-metrics anchor restore once
  // the sizer height has caught up with the new layout.
  useLayoutEffect(() => {
    if (pendingAnchorRef.current) applyPendingAnchor();
  });

  return { virtualizer, scrollMargin, lh: lhValue, sizerRef, measureRef, cancelAnchor };
}
