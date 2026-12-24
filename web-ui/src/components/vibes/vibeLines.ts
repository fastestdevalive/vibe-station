/**
 * The Vibe characters: each is one transit line that bends into a creature, with two stations for eyes.
 * Source drawings: the "Lines" set from the design proposal; 64 px grid. The daemon knows 72 icon keys
 * and 18 are drawn, so every other key shares one of these (see `lineOf`).
 */
import { VIBE_ICON_KEYS, type VibeIconKey } from "@/api/types";

type Point = [number, number];
export type LineColor = "tangerine" | "rose" | "plum" | "indigo" | "sky" | "teal" | "moss" | "clay";
/** p: main route, c: closed loop, q: short branches, e: the two eyes. */
interface Line { name: string; color: LineColor; p: Point[]; c?: boolean; q?: Point[][]; e: Point[] }

const LINES = {
  mochi: { name: "Mochi", color: "rose", p: [[18, 56], [10, 48], [10, 10], [22, 22], [42, 22], [54, 10], [54, 48], [46, 56], [30, 56]], e: [[23, 37], [41, 37]] },
  dozer: { name: "Dozer", color: "plum", p: [[56, 18], [56, 46], [48, 54], [14, 54], [6, 46], [6, 30], [16, 20], [28, 20], [36, 28], [36, 34], [29, 41], [22, 41]], e: [[43, 14], [57, 14]] },
  tank: { name: "Tank", color: "indigo", p: [[10, 56], [10, 18], [20, 8], [44, 8], [54, 18], [54, 46], [46, 54], [38, 54], [32, 48], [32, 40]], e: [[22, 26], [42, 26]] },
  ziggy: { name: "Ziggy", color: "moss", p: [[8, 56], [46, 56], [56, 46], [46, 36], [16, 36], [8, 28], [8, 20], [18, 10], [52, 10]], e: [[25, 10], [41, 10]] },
  waver: { name: "Waver", color: "sky", p: [[56, 20], [44, 20], [34, 8], [22, 8], [12, 18], [12, 46], [22, 56], [46, 56], [56, 46], [56, 38], [36, 38]], e: [[19, 20], [34, 20]] },
  bloop: { name: "Bloop", color: "teal", p: [[58, 8], [58, 38], [42, 54], [18, 54], [6, 42], [6, 30], [14, 22], [36, 22], [46, 32], [58, 32]], e: [[17, 36], [32, 36]] },
  gizmo: { name: "Gizmo", color: "tangerine", p: [[8, 56], [16, 48], [16, 18], [26, 8], [38, 8], [48, 18], [48, 48], [56, 56]], q: [[[27, 56], [27, 44]], [[37, 56], [37, 44]]], e: [[25, 26], [39, 26]] },
  scout: { name: "Scout", color: "tangerine", p: [[32, 57], [10, 35], [10, 7], [24, 20], [40, 20], [54, 7], [54, 35]], c: true, e: [[23, 32], [41, 32]] },
  fizz: { name: "Fizz", color: "sky", p: [[58, 12], [28, 52], [16, 52], [6, 42], [6, 22], [16, 12], [28, 12], [58, 52]], e: [[16, 31], [30, 31]] },
  rex: { name: "Rex", color: "teal", p: [[4, 54], [18, 40], [34, 40], [44, 30], [44, 12], [56, 12]], q: [[[18, 40], [18, 58]], [[34, 40], [34, 58]]], e: [[42, 12], [57, 12]] },
  rusty: { name: "Rusty", color: "clay", p: [[17, 9], [47, 9], [47, 46], [38, 57], [26, 57], [17, 46]], c: true, q: [[[17, 10], [6, 18], [6, 34]], [[47, 10], [58, 18], [58, 34]]], e: [[25, 30], [39, 30]] },
  wiggle: { name: "Wiggle", color: "moss", p: [[5, 56], [14, 56], [14, 34], [24, 24], [34, 34], [34, 56], [42, 56], [50, 48], [50, 18]], e: [[42, 14], [57, 14]] },
  king: { name: "King", color: "plum", p: [[9, 54], [9, 14], [21, 27], [32, 10], [43, 27], [55, 14], [55, 54]], c: true, e: [[23, 41], [41, 41]] },
  telly: { name: "Telly", color: "indigo", p: [[8, 20], [56, 20], [56, 56], [8, 56]], c: true, q: [[[18, 5], [32, 19]], [[46, 5], [32, 19]]], e: [[23, 37], [41, 37]] },
  jolly: { name: "Jolly", color: "rose", p: [[32, 57], [8, 33], [8, 18], [18, 8], [23, 8], [32, 18], [41, 8], [46, 8], [56, 18], [56, 33]], c: true, e: [[22, 28], [42, 28]] },
  nimbus: { name: "Nimbus", color: "sky", p: [[15, 54], [5, 45], [5, 35], [17, 28], [17, 20], [27, 10], [37, 10], [47, 20], [47, 28], [59, 35], [59, 45], [49, 54]], c: true, e: [[24, 38], [40, 38]] },
  sage: { name: "Sage", color: "clay", p: [[7, 11], [32, 22], [57, 11], [57, 44], [45, 57], [19, 57], [7, 44]], c: true, q: [[[32, 22], [32, 42]]], e: [[20, 33], [44, 33]] },
  grumble: { name: "Grumble", color: "tangerine", p: [[6, 6], [6, 16], [14, 24], [50, 24], [58, 16], [58, 6]], q: [[[14, 24], [14, 44], [24, 56], [40, 56], [50, 44], [50, 24]]], e: [[25, 38], [39, 38]] },
} satisfies Partial<Record<VibeIconKey, Line>>;

export type LineKey = keyof typeof LINES;

export const LINE_KEYS = Object.keys(LINES) as LineKey[];

/** Which drawing an icon key shows: its own, or a stable stand-in. `null` for keys outside the 72. */
export function lineOf(icon: string): LineKey | null {
  if (Object.prototype.hasOwnProperty.call(LINES, icon)) return icon as LineKey;
  const i = (VIBE_ICON_KEYS as readonly string[]).indexOf(icon);
  return i < 0 ? null : LINE_KEYS[i % LINE_KEYS.length]!;
}

/** A route's path, with corners rounded like a line on a transit map. */
function route(pts: Point[], closed = false, radius = 7): string {
  const n = pts.length;
  let d = "";
  pts.forEach((p, i) => {
    const cmd = i ? "L" : "M";
    if (!closed && (i === 0 || i === n - 1)) {
      d += `${cmd}${p}`;
      return;
    }
    const prev = pts[(i + n - 1) % n]!;
    const next = pts[(i + 1) % n]!;
    const before = Math.hypot(prev[0] - p[0], prev[1] - p[1]);
    const after = Math.hypot(next[0] - p[0], next[1] - p[1]);
    const k = Math.min(radius, before / 2, after / 2);
    const toward = (q: Point, len: number) => [0, 1].map((j) => +(p[j]! + ((q[j]! - p[j]!) * k) / len).toFixed(1));
    d += `${cmd}${toward(prev, before)}Q${p} ${toward(next, after)}`;
  });
  return closed ? `${d}Z` : d;
}

function markup({ p, c, q = [], e }: Line): string {
  const strokes = [route(p, c), ...q.map((branch) => route(branch))]
    .map((d) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="8.4" stroke-linecap="round" stroke-linejoin="round"/>`)
    .join("");
  const eyes = e
    .map(([x, y]) => `<circle class="vibe-bot__eye" cx="${x}" cy="${y}" r="5.6"/><circle class="vibe-bot__pupil" cx="${x + 1}" cy="${y}" r="2.7"/>`)
    .join("");
  return strokes + eyes;
}

export const LINE_ART = Object.fromEntries(
  LINE_KEYS.map((key) => [key, { name: LINES[key].name, color: LINES[key].color, svg: markup(LINES[key]) }]),
) as Record<LineKey, { name: string; color: LineColor; svg: string }>;
