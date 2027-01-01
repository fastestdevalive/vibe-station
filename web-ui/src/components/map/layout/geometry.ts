import type { MapAgent, ObstacleKind } from "../model/types";

// Tile size and the offsets of the names around it: keep in step with `mapTree.css`.
export const TILE = 38;
export const BEND = 20;
export const MAIN_WIDTH = 6;
export const FOLDER_TOP = 72;
export const FOLDER_BOTTOM = 74;
export const NAME_HEIGHT = 68;
export const LABEL_RISE = 34;

export interface RawObstacle {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  kind: ObstacleKind;
}

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Approximate text width in px (generous so lines keep clear at every zoom). */
export const wide = (text: string, px = 7.6): number => text.length * px;

/** Long paths are cut at the front, so the folder itself always shows. */
export function cutDir(dir: string, max = 30): string {
  if (dir.length < max) return `/${dir}`;
  const parts = dir.split("/");
  let out = parts.pop() ?? dir;
  while (parts.length > 0 && out.length + parts[parts.length - 1]!.length + 3 <= max) {
    out = `${parts.pop()}/${out}`;
  }
  return `…/${out}`;
}

export function lastDir(dir: string): string {
  return dir.includes("/") ? `…/${dir.split("/").pop()}` : `/${dir}`;
}

export function foldW(dir: string): number {
  const w = (t: string) => t.length * 7.6 + 34;
  return Math.max(w(cutDir(dir)) * 1.5, w(lastDir(dir)) * 2);
}

/** One branch line, drawn from its fork: up or down by `h`, round corner, along to `tip` (solid) and `end` (dashed). */
export function trackD(g: { h: number; tip: number; end: number }): { sol: string; ahead: string } {
  const s = g.h < 0 ? -1 : 1;
  const r = Math.min(BEND, Math.abs(g.h));
  const tipX = Math.max(r, g.tip);
  const endX = Math.max(g.end, r, g.tip);
  return {
    sol: `M0 0V${g.h - s * r}Q0 ${g.h} ${r} ${g.h}H${tipX}`,
    ahead: `M${tipX} ${g.h}H${endX}`,
  };
}

/** Main trunk line SVG path. */
export function mainD(g: { a: number; b: number; x?: number; y?: number }, vert: boolean): string {
  return vert ? `M${g.x ?? 0} ${g.a}V${g.b}` : `M${g.a} ${g.y ?? 0}H${g.b}`;
}

/** A stop narrower than this is on a phone. */
const PHONE_NW = 100;
/** How much larger than at full size a phone sets a name. */
const PHONE_TYPE = 1.75;

/** What a line of a name takes under its tile; a phone draws the names much larger. */
export const nameLineH = (nw: number): number => (nw < PHONE_NW ? 27 : 21);

/** How many lines a name takes under its tile. */
export function nameLines(name: string, nw: number): number {
  if (nw >= PHONE_NW) return wide(name, 7.8) * 1.35 <= nw ? 1 : 2;
  // On a phone it wraps word by word, in a box a little wider than the stop.
  const room = nw + 10;
  const space = wide(" ", 7.8) * PHONE_TYPE;
  let lines = 0;
  let used = Infinity;
  for (const word of name.split(/\s+/).filter(Boolean)) {
    const w = wide(word, 7.8) * PHONE_TYPE;
    if (used + space + w <= room) used += space + w;
    else {
      // A word wider than the box is broken.
      lines += Math.max(1, Math.ceil(w / room));
      used = w % room || room;
    }
  }
  return Math.max(1, lines);
}

/** Obstacles reserved below a stop tile for its name (and need-you pill). */
export function underTile(a: Pick<MapAgent, "name" | "needsYou">, x: number, y: number, nw: number): RawObstacle[] {
  const w = wide(a.name, 7.8);
  const lines = nameLines(a.name, nw);
  const h = lines * nameLineH(nw);
  // A wrapped name is about half its length wide, which leaves the gap between two names free for a line.
  const half = Math.min(nw, lines === 1 ? w * 1.2 : w * 0.65) / 2;
  const rects: RawObstacle[] = [{ x0: x - half, y0: y + 22, x1: x + half, y1: y + 22 + h, kind: "agentName" }];
  if (a.needsYou) {
    rects.push({ x0: x - nw / 2 + 8, y0: y + 22 + h, x1: x + nw / 2 - 8, y1: y + 50 + h, kind: "agentName" });
  }
  return rects;
}
