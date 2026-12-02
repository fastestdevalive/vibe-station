import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * How many chips fit on ONE line. `widths` are the chips' natural widths in
 * order; when not all fit, room for a trailing "+N" chip (`plusWidth`) is
 * reserved. Can be 0 on a very narrow line (every agent is then behind `+N`);
 * chips never wrap or scroll.
 */
export function fitCount(widths: number[], available: number, gap: number, plusWidth: number): number {
  const n = widths.length;
  if (n === 0) return 0;
  let used = 0;
  let fit = 0;
  for (let i = 0; i < n; i++) {
    used += (i > 0 ? gap : 0) + widths[i]!;
    if (used > available) break;
    fit = i + 1;
  }
  if (fit === n) return n;
  // Not all fit: reserve room for the +N chip.
  fit = 0;
  used = 0;
  for (let i = 0; i < n; i++) {
    const next = used + (i > 0 ? gap : 0) + widths[i]!;
    if (next + gap + plusWidth > available) break;
    used = next;
    fit = i + 1;
  }
  return fit; // may be 0: a line too narrow for one chip puts every agent behind `+N`
}

/**
 * Measures chip widths in a hidden-measure pattern: the container's children
 * with `data-chip-key` are measured at natural width; the result is how many
 * of `keys` fit. Re-runs on container resize and when `keys` change.
 */
export function useFitChips(
  containerRef: RefObject<HTMLElement | null>,
  keys: string[],
  plusWidth = 36,
): number {
  const [count, setCount] = useState(keys.length);
  const sig = keys.join("\u0000");
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const chips = Array.from(el.querySelectorAll<HTMLElement>("[data-chip-key]"));
      if (chips.length === 0) return;
      const widths = chips.map((c) => c.getBoundingClientRect().width);
      const cs = getComputedStyle(el);
      const gap = parseFloat(cs.columnGap || cs.gap || "0") || 0;
      setCount(fitCount(widths, el.getBoundingClientRect().width, gap, plusWidth));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, plusWidth, containerRef]);
  return Math.min(count, keys.length);
}
