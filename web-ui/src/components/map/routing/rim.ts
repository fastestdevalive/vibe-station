/*
 * A lead outside the window: its arrows come out of one named sign at the edge. Worked in screen space,
 * from the camera; no DOM reads.
 */
import type { MapCamera } from "@/store/mapViewStore";
import type { MapLayout } from "../model/types";
import type { ArrowLink, Point } from "./arrows";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RimSign extends Box {
  leadId: string;
  text: string;
}

export interface Rim {
  signs: RimSign[];
  /** By the agent's id: the part of its line that shows, from the sign to the agent, in map coordinates. */
  cuts: Map<string, Point[]>;
}

export interface RimInput {
  links: ArrowLink[];
  layout: MapLayout;
  cam: Pick<MapCamera, "x" | "y" | "z">;
  view: { w: number; h: number };
  narrow: boolean;
  /** Lead -> the agent whose line says where the sign stands, so it does not jump while you move the map. */
  memory: Map<string, string>;
}

const EDGE_MARGIN = 10;
/** Kept free at the bottom for the map's tools. */
const BOTTOM = 54;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const overlaps = (a: Box, b: Box, m = 0) => a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;
/** Drop the points in the middle of a straight stretch. */
const corners = (r: Point[]) =>
  r.filter(
    (p, i) => !i || i === r.length - 1 || !((r[i - 1]![0] === p[0] && p[0] === r[i + 1]![0]) || (r[i - 1]![1] === p[1] && p[1] === r[i + 1]![1])),
  );

/** A way for one line from a tile to its sign, around the other tiles and, if it can, around names. */
function walk(
  from: { x: number; y: number; hw: number; hh: number },
  box: Box,
  tiles: Box[],
  names: Box[],
  W: number,
  H: number,
): Point[] | null {
  const C = 10;
  const w = Math.ceil(W / C) + 1;
  const h = Math.ceil(H / C) + 1;
  const wall = new Uint8Array(w * h);
  const dear = new Uint8Array(w * h);
  const cost = new Int32Array(w * h * 4).fill(1e9);
  const prev = new Int32Array(w * h * 4).fill(-1);
  const queue: number[][] = [];
  const put = (c: number, s: number) => (queue[c] ??= []).push(s);
  const mark = (list: Box[], to: Uint8Array, v: number) => {
    for (const o of list)
      for (let y = Math.max(0, Math.ceil((o.y - 4) / C)); y < h && y * C <= o.y + o.h + 4; y++)
        for (let x = Math.max(0, Math.ceil((o.x - 4) / C)); x < w && x * C <= o.x + o.w + 4; x++) to[y * w + x] = v;
  };
  mark(tiles, wall, 1);
  mark(names, dear, 30);
  const D: Point[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const inBox = (x: number, y: number) => x * C >= box.x + 6 && x * C <= box.x + box.w - 6 && y * C >= box.y && y * C <= box.y + box.h;
  const sx = Math.round(from.x / C);
  const sy = Math.round(from.y / C);
  const rx = Math.ceil((from.hw + 5) / C);
  const ry = Math.ceil((from.hh + 5) / C);
  D.forEach(([dx, dy], d) => {
    const x = sx + dx * rx;
    const y = sy + dy * ry;
    if (x < 0 || y < 0 || x >= w || y >= h || wall[y * w + x]) return;
    const s = (y * w + x) * 4 + d;
    cost[s] = d === 2 ? 6 : 0;
    put(cost[s]!, s);
  });
  for (let c = 0; c < queue.length; c++) {
    for (const s of queue[c] ?? []) {
      if (cost[s] !== c) continue;
      const i = s >> 2;
      const d = s & 3;
      const x = i % w;
      const y = (i - x) / w;
      if (inBox(x, y)) {
        const r: Point[] = [];
        let q = s;
        for (;;) {
          const j = q >> 2;
          r.unshift([(j % w) * C, Math.floor(j / w) * C]);
          if (prev[q]! < 0) break;
          q = prev[q]!;
        }
        const f = q & 3;
        r.unshift(f > 1 ? [r[0]![0], from.y + (f === 2 ? 1 : -1) * from.hh] : [from.x + (f === 0 ? 1 : -1) * from.hw, r[0]![1]]);
        return corners(r);
      }
      D.forEach(([dx, dy], e) => {
        if (e === (d ^ 1)) return;
        const X = x + dx;
        const Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h || wall[Y * w + X]) return;
        const t = (Y * w + X) * 4 + e;
        const n = c + 1 + dear[Y * w + X]! + (e === d ? 0 : 5);
        if (n < cost[t]!) {
          cost[t] = n;
          prev[t] = s;
          put(n, t);
        }
      });
    }
  }
  return null;
}

interface Out {
  link: ArrowLink;
  /** The agent's tile, on screen. */
  a: { x: number; y: number; hw: number; hh: number };
  /** The line on screen, from the agent towards the lead. */
  s: Point[];
  /** First point of `s` outside the window's rim. */
  i: number;
  d: Point;
  /** Where the line meets the rim. */
  e: Point;
}

/** The line stops where it meets the sign, or turns to it. */
function build({ a, s, i, e }: Out, box: Box): Point[] {
  const inB = (p: Point) => p[0] >= box.x && p[0] <= box.x + box.w && p[1] >= box.y && p[1] <= box.y + box.h;
  const r: Point[] = [s[0]!];
  let done = false;
  for (let j = 1; j < i + 1 && !done; j++) {
    const u = r[r.length - 1]!;
    const v = j === i ? e : s[j]!;
    const k = Math.max(1, Math.ceil(Math.hypot(v[0] - u[0], v[1] - u[1]) / 2));
    for (let m = 1; m <= k; m++) {
      const o: Point = [u[0] + ((v[0] - u[0]) * m) / k, u[1] + ((v[1] - u[1]) * m) / k];
      if (inB(o)) {
        r.push(o);
        done = true;
        break;
      }
    }
    if (!done) r.push(v);
  }
  if (!done) {
    const v = r[r.length - 1]!;
    const o: Point = [clamp(v[0], box.x + 8, box.x + box.w - 8), clamp(v[1], box.y, box.y + box.h)];
    if (Math.abs(o[0] - v[0]) > 0.5 && Math.abs(o[1] - v[1]) > 0.5) r.push([o[0], v[1]]);
    r.push(o);
  }
  // So close to the edge that the line would double back over its own agent, or leave no room for the head:
  // go straight from the tile to the sign.
  const e1 = r[r.length - 1]!;
  const e2 = r[r.length - 2] ?? e1;
  const over = r.slice(1).some((p, j) => {
    const u = r[j]!;
    return (
      Math.max(p[0], u[0]) > a.x - a.hw + 2 &&
      Math.min(p[0], u[0]) < a.x + a.hw - 2 &&
      Math.max(p[1], u[1]) > a.y - a.hh + 2 &&
      Math.min(p[1], u[1]) < a.y + a.hh - 2
    );
  });
  if (!over && Math.hypot(e1[0] - e2[0], e1[1] - e2[1]) >= 9) return r;
  const ym = box.y + box.h / 2;
  const up = ym < a.y;
  const ys = a.y + (up ? -a.hh : a.hh);
  if (Math.abs(ym - a.y) < a.hh - 2) {
    const right = box.x > a.x;
    return [[a.x + (right ? a.hw : -a.hw), ym], [right ? box.x : box.x + box.w, ym]];
  }
  if (a.x > box.x + 8 && a.x < box.x + box.w - 8) return [[a.x, ys], [a.x, up ? box.y + box.h : box.y]];
  return [[a.x, ys], [a.x, ym], [a.x < box.x ? box.x : box.x + box.w, ym]];
}

const length = (r: Point[]) => r.slice(1).reduce((t, p, j) => t + Math.abs(p[0] - r[j]![0]) + Math.abs(p[1] - r[j]![1]), 0);

/** Which signs stand at the edge of a `view` seen through `cam`, and where their lines now start. */
export function computeRim({ links, layout, cam, view, narrow, memory }: RimInput): Rim {
  const { x: cx, y: cy, z } = cam;
  const { w: W, h: H } = view;
  const inView = (x: number, y: number, m = 0) => x >= -m && y >= -m && x <= W + m && y <= H + m;
  const toScreen = (p: { x: number; y: number }) => ({ x: p.x * z + cx, y: p.y * z + cy });
  const R = { x0: EDGE_MARGIN, y0: EDGE_MARGIN, x1: W - EDGE_MARGIN, y1: H - BOTTOM };
  const Q = { x0: R.x0 + 16, y0: R.y0 + 13, x1: R.x1 - 16, y1: R.y1 - 13 };
  const inRim = (p: Point) => p[0] >= Q.x0 && p[0] <= Q.x1 && p[1] >= Q.y0 && p[1] <= Q.y1;

  const by = new Map<string, Out[]>();
  for (const link of links) {
    const id = link.onMap ? link.lead.id : null;
    const ln = id ? layout.nodes[id] : undefined;
    const cn = layout.nodes[link.childId];
    if (!id || !ln || !cn) continue;
    const a = toScreen(cn);
    const b = toScreen(ln);
    if (!inView(a.x, a.y) || inView(b.x, b.y, (cn.w / 2) * z * 0.4)) continue;
    const s: Point[] = [...link.pts].reverse().map((p) => [p[0] * z + cx, p[1] * z + cy]);
    let i = s.length - 1;
    while (i > 0 && !inRim(s[i - 1]!)) i--;
    if (!i) continue;
    const p = s[i - 1]!;
    const q = s[i]!;
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    let t = 1;
    if (dx > 0) t = Math.min(t, (Q.x1 - p[0]) / dx);
    if (dx < 0) t = Math.min(t, (Q.x0 - p[0]) / dx);
    if (dy > 0) t = Math.min(t, (Q.y1 - p[1]) / dy);
    if (dy < 0) t = Math.min(t, (Q.y0 - p[1]) / dy);
    const out: Out = {
      link,
      a: { x: a.x, y: a.y, hw: (cn.w / 2) * z, hh: (cn.h / 2) * z },
      s,
      i,
      d: [dx, dy],
      e: [p[0] + dx * t, p[1] + dy * t],
    };
    const list = by.get(id);
    if (list) list.push(out);
    else by.set(id, [out]);
  }

  const signs: RimSign[] = [];
  const cuts = new Map<string, Point[]>();
  if (by.size) {
    const seen = (o: Box) => o.x < W && o.y < H && o.x + o.w > 0 && o.y + o.h > 0;
    const tiles = Object.entries(layout.nodes)
      .map(([id, q]) => ({ id, x: (q.x - q.w / 2) * z + cx - 3, y: (q.y - q.h / 2) * z + cy - 3, w: q.w * z + 6, h: q.h * z + 6 }))
      .filter(seen);
    const names = layout.obstacles
      .filter((o) => o.kind === "zoomedName" || o.kind === "folderName")
      .map((o) => {
        const big = o.kind === "zoomedName";
        const top = o.y - (big ? 14 : 0);
        return { x: o.x * z + cx, y: top * z + cy, w: o.w * (big ? 1.2 : 1) * z, h: (o.y + o.h - top) * z };
      })
      .filter(seen);

    for (const [id, list] of by) {
      const o = list.find((q) => q.link.childId === memory.get(id)) ?? list[0]!;
      memory.set(id, o.link.childId);
      const text = `Lead: ${o.link.lead.name}`;
      const w = Math.min(narrow ? 170 : 250, text.length * 6.6 + 28);
      const h = 26;
      const others = (q: Out) => tiles.filter((t) => t.id !== q.link.childId);
      const meets = (r: Point[], boxes: Box[]) =>
        r.slice(1).some((p, j) =>
          boxes.some(
            (b) =>
              Math.max(p[0], r[j]![0]) > b.x &&
              Math.min(p[0], r[j]![0]) < b.x + b.w &&
              Math.max(p[1], r[j]![1]) > b.y &&
              Math.min(p[1], r[j]![1]) < b.y + b.h,
          ),
        );
      const hits = (q: Out, box: Box) => meets(build(q, box), others(q));

      // The nearest place along the edge that covers no tile and that the line reaches without touching one.
      const at = (x: number, y: number): Box => ({ x: clamp(x, R.x0, R.x1 - w), y: clamp(y, R.y0, R.y1 - h), w, h });
      const b0 = at(o.e[0] - w / 2, o.e[1] - h / 2);
      const vert = Math.abs(o.d[1]) > Math.abs(o.d[0]);
      const full = (b: Box) => signs.some((q) => overlaps(q, b, 4)) || tiles.some((q) => overlaps(q, b, 4));
      let box: Box | null = null;
      let spare: Box | null = null;
      let alt: Box | null = null;
      for (let k = 0; k < 160 && !box; k++) {
        const j = k % 40;
        const row = ((k - j) / 40) * (h + 6);
        const m = (j % 2 ? -1 : 1) * Math.ceil(j / 2) * 22;
        const q = vert ? at(b0.x + m, b0.y + (o.d[1] > 0 ? -row : row)) : at(b0.x, b0.y + m);
        if (full(q)) continue;
        spare ??= q;
        // Over a name only if there is no other place.
        if (names.some((n) => overlaps(n, q))) {
          if (!alt && !hits(o, q)) alt = q;
          continue;
        }
        if (!hits(o, q)) box = q;
      }
      const sign: RimSign = { ...(box ?? alt ?? spare ?? b0), leadId: id, text };
      signs.push(sign);

      for (const q of list) {
        let r = build(q, sign);
        const direct = length(q.s.slice(0, q.i).concat([q.e])) + 90;
        if (meets(r, others(q)) || meets(r, names) || length(r) >= direct) r = walk(q.a, sign, others(q), names, W, H) ?? r;
        const first = r[0]!;
        const last = r[r.length - 1]!;
        if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 4)
          cuts.set(q.link.childId, r.map((p): Point => [(p[0] - cx) / z, (p[1] - cy) / z]).reverse());
      }
    }
  }
  for (const id of [...memory.keys()]) if (!by.has(id)) memory.delete(id);
  return { signs, cuts };
}

/** Where the arrowhead stands and which way it points. */
export function headTransform(pts: Point[]): string {
  const a = pts[pts.length - 2]!;
  const b = pts[pts.length - 1]!;
  const deg = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
  return `translate(${b[0].toFixed(1)} ${b[1].toFixed(1)}) rotate(${deg.toFixed(1)})`;
}
