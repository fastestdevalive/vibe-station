/** Small drawing helpers shared by the map's animations. */

export const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
export const inOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
export const out = (k: number) => 1 - Math.pow(1 - k, 3);
export const over = (k: number) => (k <= 0 ? 0 : k >= 1 ? 1 : 1 + 2.4 * Math.pow(k - 1, 3) + 1.4 * Math.pow(k - 1, 2));

export const attr = (e: Element | undefined, o: Record<string, string | number>) => {
  for (const k in o) e?.setAttribute(k, String(o[k]));
};
export const ripple = (e: Element | undefined, x: number, y: number, k: number, r0: number, r1: number) =>
  attr(e, k > 0 && k < 1 ? { cx: x, cy: y, r: r0 + (r1 - r0) * out(k), opacity: (1 - k) * 0.75, "stroke-width": 2.5 * (1 - k) + 0.5 } : { opacity: 0 });

export const find = (root: Element, selector: string, key: string, value: string) =>
  [...root.querySelectorAll<HTMLElement>(selector)].find((e) => e.getAttribute(key) === value);
