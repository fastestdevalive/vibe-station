/**
 * The way between Tabs and the tree, as numbers: each stand-in has one progress `k` (0 = where it stands in Tabs,
 * 1 = its spot on the map) on a critically damped spring, so turning round half-way keeps its speed. No DOM here.
 */
export interface Spring {
  k: number;
  v: number;
  to: 0 | 1;
  w: number;
  /** Time (ms) before which it waits. */
  at: number;
}

export type SourceKind = "pane" | "tab" | "row";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => t * t * (3 - 2 * t);

export const restingSpring = (k: 0 | 1): Spring => ({ k, v: 0, to: k, w: 11, at: 0 });

/** Head for `to`. A spring already on its way turns at once; one at rest waits its turn. */
export function aim(s: Spring, to: 0 | 1, w: number, wait: number, now: number): void {
  s.to = to;
  s.w = w;
  s.at = s.k > 0.002 && s.k < 0.998 ? now : now + wait;
}

/**
 * Advance by `dt` seconds. False once it has arrived.
 * The same critically damped step as `spring` in `springs.ts`, on one share with its own wait: change both together.
 */
export function stepSpring(s: Spring, now: number, dt: number): boolean {
  if (now < s.at) return true;
  const d = s.k - s.to;
  if (Math.abs(d) < 0.003 && Math.abs(s.v) < 0.04) {
    s.k = s.to;
    s.v = 0;
    return false;
  }
  const e = Math.exp(-s.w * dt);
  const c = s.v + s.w * d;
  s.k = s.to + (d + c * dt) * e;
  s.v = (s.v - s.w * c * dt) * e;
  return true;
}

/** Stiffness and stagger: panes leave first, tabs and rows follow in order. */
export function flightTiming(kind: SourceKind, order: number, to: 0 | 1): { w: number; wait: number } {
  const row = kind === "row";
  if (to === 1) {
    return {
      w: kind === "pane" ? 8.3 : 9.2,
      wait: (kind === "pane" ? 20 : 90) + Math.min(row ? 130 : 260, order * (row ? 7 : 34)),
    };
  }
  return { w: 8.8, wait: 40 + Math.min(row ? 110 : 180, order * (row ? 6 : 28)) };
}

export interface StandInSource {
  kind: SourceKind;
  /** The pane, tab or row. */
  rect: Box;
  /** Centre and size of its harness icon. */
  icon: Box;
  /** Centre of its name, and the width of the words that are drawn. */
  name: Box;
  /** The words' width when nothing clips them. */
  full?: number;
}

/** Where it ends up: a tree tile, or the pane beside the map (`frame`). Centres. */
export interface StandInDest extends Box {
  /** Map zoom: the tile is `38 * z` wide. */
  z: number;
  /** The tile's corner radius at zoom 1. */
  radius?: number;
  /** The tile waits for the user. */
  need?: boolean;
  /** The width its label has under the tile, at zoom 1. */
  label?: number;
  /** The pane beside the map: the stand-in only frames it, never covers it. */
  frame?: { icon: Box; name: Box };
}

export interface StandInFrame {
  box: { x: number; y: number; w: number; h: number; radius: number; opacity: number; need: boolean };
  icon: { x: number; y: number; scale: number; opacity: number };
  name: { x: number; y: number; scale: number; opacity: number; maxWidth: number };
  /** Opacity of the real tile. */
  tile: number;
}

export function standInFrame(src: StandInSource, dest: StandInDest | null, k: number): StandInFrame {
  const r = src.rect;
  if (!dest) {
    // Nothing on the map for it: it goes where it stands.
    const f = 1 - clamp01(k / 0.4);
    return {
      box: { x: r.x, y: r.y, w: r.w, h: r.h, radius: 0, opacity: 0, need: false },
      icon: { x: src.icon.x, y: src.icon.y, scale: src.icon.w / 18, opacity: f },
      name: { x: src.name.x, y: src.name.y, scale: 1, opacity: f, maxWidth: src.name.w },
      tile: 1,
    };
  }
  const arrived = clamp01((k - 0.97) / 0.022);
  const q = 1 - Math.pow(1 - clamp01(k), 1.7);
  const w = lerp(r.w, dest.w, q);
  const h = lerp(r.h, dest.h, q);
  const cx = lerp(r.x + r.w / 2, dest.x, k);
  const cy = lerp(r.y + r.h / 2, dest.y, k);
  const x = cx - w / 2;
  const y = cy - h / 2;
  // The name narrows (or opens out) from what was drawn to what its place there holds, never wider than the words.
  const room = dest.frame ? dest.frame.name.w : dest.label;
  const maxWidth = room ? lerp(src.name.w, Math.min(src.full ?? src.name.w, room), clamp01(k * 1.25)) : src.name.w;

  if (dest.frame) {
    const t = smooth(clamp01(k));
    const see = 1 - arrived;
    return {
      box: { x, y, w, h, radius: 0, opacity: Math.sin(Math.PI * clamp01(k)), need: false },
      icon: {
        x: lerp(src.icon.x, dest.frame.icon.x, t),
        y: lerp(src.icon.y, dest.frame.icon.y, t),
        scale: lerp(src.icon.w, dest.frame.icon.w, t) / 18,
        opacity: see,
      },
      name: { x: lerp(src.name.x, dest.frame.name.x, t), y: lerp(src.name.y, dest.frame.name.y, t), scale: 1, opacity: see, maxWidth },
      tile: 1,
    };
  }

  const c1 = smooth(clamp01(k / 0.62));
  const drop = smooth(clamp01(k / 0.34));
  const into = smooth(clamp01((k - 0.12) / 0.5));
  const bump = 1 + (src.kind === "pane" ? 0.45 * Math.sin(Math.PI * clamp01(k)) : 0);
  // The icon goes to the middle of the shrinking box and the name drops below it, so they never cover each other.
  const ix = lerp(x + src.icon.x - r.x, cx, c1);
  const iy = lerp(y + src.icon.y - r.y, cy, c1);
  const see = 1 - arrived;
  return {
    box: {
      x,
      y,
      w: Math.max(1, w),
      h: Math.max(1, h),
      radius: lerp(0, (dest.radius ?? 11) * dest.z, smooth(clamp01(k))),
      need: !!dest.need && k > 0.5,
      // A pane shows itself at rest; a tab or row only grows a tile once it has left.
      opacity: (src.kind === "pane" ? clamp01(k / 0.15) : clamp01((k - 0.25) / 0.4)) * see,
    },
    icon: { x: ix, y: iy, scale: lerp(src.icon.w / 18, dest.z, k) * bump, opacity: see },
    name: {
      x: ix + lerp(src.name.x - src.icon.x, 0, into),
      y: iy + lerp(src.name.y - src.icon.y, 29.5 * dest.z * bump, drop),
      scale: lerp(1, dest.z, k),
      opacity: see,
      maxWidth,
    },
    tile: arrived,
  };
}

/** What fades or draws while agents travel. Each has its own spring; `onWait` is when a branch or stop joins in. */
export type ScenePart = "panes" | "chrome" | "main" | "branch" | "stop" | "extra";

export function sceneTiming(part: ScenePart, to: 0 | 1, onWait = 0): { w: number; wait: number } {
  const on = to === 1;
  switch (part) {
    case "panes": // what Tabs shows: gone at once, back late
      return on ? { w: 22, wait: 0 } : { w: 18, wait: 220 };
    case "chrome":
      return on ? { w: 11, wait: 140 } : { w: 18, wait: 40 };
    case "main":
      return on ? { w: 11, wait: 0 } : { w: 12, wait: 170 };
    case "branch":
      return on ? { w: 10, wait: onWait } : { w: 12.5, wait: Math.max(60, 240 - onWait * 0.5) };
    case "stop":
      return on ? { w: 13, wait: Math.min(560, onWait + 230) } : { w: 20, wait: 0 };
    case "extra":
      return on ? { w: 11, wait: 430 } : { w: 20, wait: 0 };
  }
}

/**
 * When a branch starts to trace: as main's drawing reaches its fork. `f` is how far the fork is from where main
 * started, as a share of that side.
 */
export function branchWait(f: number): number {
  const share = Math.min(0.96, Math.max(0, f));
  let t = 0;
  while (t < 900 && 1 - (1 + (11 * t) / 1000) * Math.exp((-11 * t) / 1000) < share) t += 12;
  return Math.min(380, 30 + t * 0.82);
}

/** Reduced motion: a plain 160 ms cross-fade. */
export function fadeStep(p: number, to: 0 | 1, dt: number): number {
  const step = dt / 0.16;
  return to === 1 ? Math.min(1, p + step) : Math.max(0, p - step);
}
