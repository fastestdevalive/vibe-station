/** Helpers for the sidebar's WAAPI motion (MINIMAL-UI sidebar motion). Timing lives in styles/tokens.css. */
const FALLBACK = {
  "--sb-ease": "cubic-bezier(.2,.7,.2,1)",
  "--sb-ease-exit": "cubic-bezier(.4,0,.2,1)",
  "--sb-dur-open": "250ms",
  "--sb-dur-close": "170ms",
  "--sb-dur-row": "180ms",
  "--sb-dur-row-exit": "110ms",
  "--sb-dur-nav": "280ms",
  "--sb-dur-flash": "1400ms",
} as const;

type Token = keyof typeof FALLBACK;

export function sbEase(el: Element, name: "--sb-ease" | "--sb-ease-exit" = "--sb-ease"): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || FALLBACK[name];
}

export function sbMs(el: Element, name: Exclude<Token, "--sb-ease" | "--sb-ease-exit">): number {
  const raw = getComputedStyle(el).getPropertyValue(name).trim() || FALLBACK[name];
  const n = parseFloat(raw);
  return raw.endsWith("ms") ? n : n * 1000;
}

export function reducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
}

/** jsdom and very old engines have no WAAPI: everything then switches instantly. */
export function canAnimate(): boolean {
  return typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
}

export const SB_ROWS = ".tree-row, .sb-note, .sb-group, .sb-more, .sidebar-projects-heading";

/** Rows settle in, top-down. */
export function settleRows(root: Element): Animation[] {
  if (!canAnimate()) return [];
  const rm = reducedMotion();
  const duration = sbMs(root, "--sb-dur-row");
  const easing = sbEase(root);
  return [...root.querySelectorAll(SB_ROWS)].map((row, i) =>
    row.animate(rm ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "none" }], {
      duration,
      delay: rm ? 0 : Math.min(i, 8) * 26,
      easing,
      fill: "backwards",
    }),
  );
}
