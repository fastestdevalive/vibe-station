/*
 * Reporting arrows: one per agent that has a lead (`parentSessionId`), from the lead to the agent.
 * A line finds its way over a grid of 10px cells laid on the finished layout: tiles are walls with room
 * around them, names, folder headers and other lines cost extra, so a line may cross a branch but never
 * touches the tile of an agent it does not belong to. A lead with several agents: the first line is a
 * trunk, the next ones leave it where they have to. Pure: no DOM reads.
 */
import { leadOf, signText, type Lead, type LeadContext } from "./leadWords";
import type { MapAgent, MapLayout, Rect, ObstacleKind } from "../model/types";

const CELL = 10;
const CLEAR = 8;
const HEAD_LENGTH = 9;
/** A name or a folder header: a line goes around it unless there is no other way at all. */
const KEEP_OFF = 1000;
const BEND_COST = 5;
const MEMO = 24;

export type Point = [number, number];

export interface Relation {
  childId: string;
  childName: string;
  lead: Lead;
  /** The lead is drawn on this map. */
  onMap: boolean;
}

export interface LeadSign {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  leadId: string | null;
  childIds: string[];
}

export interface ArrowLink extends Relation {
  /** From the lead (or its sign) to the agent. */
  pts: Point[];
  /** Where this line leaves another line of the same lead. */
  fork: Point | null;
  sign: LeadSign | null;
}

export interface Arrows {
  links: ArrowLink[];
  signs: LeadSign[];
  /** The layout's box, grown to hold the signs. */
  box: Rect;
}

export function relations(shown: MapAgent[], ctx: LeadContext): Relation[] {
  const on = new Set(shown.map((a) => a.id));
  return shown.flatMap((a) => {
    const lead = leadOf(a.session, ctx);
    return lead ? [{ childId: a.id, childName: a.name, lead, onMap: !!lead.id && on.has(lead.id) }] : [];
  });
}

/* ---- routing ---- */

const memo = new Map<string, Arrows>();
const NAME_COST = 120;
/** What crossing each kind of obstacle costs. An agent's own name is dearer than a way around. */
const OBSTACLE_COST: Record<ObstacleKind, number> = {
  zoomedName: KEEP_OFF,
  folderHead: KEEP_OFF,
  folderName: KEEP_OFF,
  agentName: NAME_COST,
  folderSide: 6,
  gapMark: 4,
};

/** Routes every relation whose agent the layout draws. Remembered by what the layout looks like. */
export function routeArrows(layout: MapLayout, all: Relation[], opts: { narrow: boolean }): Arrows {
  const rel = all.filter((r) => layout.nodes[r.childId]);
  const lines = Object.entries(layout.poses).filter(([k]) => /^(main|t:|o:)/.test(k));
  // Only what moves a line or a sign: a rename or a lead that moved place does not route everything again.
  const routed = rel.map((r) => [r.childId, r.lead.id, r.onMap, r.lead.same, r.onMap ? "" : signText(r.lead)]);
  const key = JSON.stringify([opts.narrow, layout.nodes, routed, layout.obstacles, layout.box, layout.vertical, lines]);
  let found = memo.get(key);
  if (!found) {
    found = routeAll(layout, rel, opts.narrow);
    memo.set(key, found);
    if (memo.size > MEMO) memo.delete(memo.keys().next().value!);
  }
  const now = new Map(rel.map((r) => [r.childId, r]));
  return {
    links: found.links.map((l) => ({ ...l, ...now.get(l.childId)! })),
    signs: found.signs,
    // The layout's own box unless signs stand outside it, so the camera can tell that nothing changed.
    box: found.signs.length ? found.box : layout.box,
  };
}

interface Node {
  x: number;
  y: number;
  w: number;
  h: number;
  /** A lead's sign rather than a tile. */
  sign?: boolean;
  /** A tile with its name beside it, not under it. */
  side?: boolean;
}

interface Port {
  i: number;
  /** 0 right, 1 left, 2 down, 3 up: the way out of the tile. */
  d: number;
  cost: number;
  x: number;
  y: number;
  n: Node;
}

interface Route {
  pts: Point[];
  a?: Port;
  b?: Port;
  cells?: number[];
  root?: Route;
  fork?: Point;
}

function routeAll(layout: MapLayout, rel: Relation[], narrow: boolean): Arrows {
  const b = layout.box;
  const M = 60;
  const X0 = narrow ? 4 : Math.floor((b.x0 - M) / CELL) * CELL;
  const Y0 = Math.floor((b.y0 - M) / CELL) * CELL;
  // A phone's grid is at least the window (39 cells), and as wide as a branch that is wider than it.
  const W = narrow ? Math.max(39, Math.ceil((b.x1 + 14 - X0) / CELL) + 1) : Math.ceil((b.x1 + M - X0) / CELL) + 1;
  const H = Math.ceil((b.y1 + M - Y0) / CELL) + 1;
  const N = W * H;
  const wall = new Uint8Array(N);
  const soft = new Float32Array(N);
  const hc = new Float32Array(N);
  const vc = new Float32Array(N);
  const usedH = new Uint8Array(N);
  const usedV = new Uint8Array(N);
  const taken = new Set<string>();
  const cx = (i: number) => X0 + (i % W) * CELL;
  const cy = (i: number) => Y0 + Math.floor(i / W) * CELL;
  const at = (c: number, r: number) => (c < 0 || r < 0 || c >= W || r >= H ? -1 : r * W + c);
  const over = (x0: number, y0: number, x1: number, y1: number, f: (i: number) => void) => {
    for (let r = Math.max(0, Math.ceil((y0 - Y0) / CELL)); r <= Math.min(H - 1, Math.floor((y1 - Y0) / CELL)); r++)
      for (let c = Math.max(0, Math.ceil((x0 - X0) / CELL)); c <= Math.min(W - 1, Math.floor((x1 - X0) / CELL)); c++)
        f(r * W + c);
  };
  const block = (n: Node) =>
    over(n.x - n.w / 2 - CLEAR + 0.5, n.y - n.h / 2 - CLEAR + 0.5, n.x + n.w / 2 + CLEAR - 0.5, n.y + n.h / 2 + CLEAR - 0.5, (i) => {
      wall[i] = 1;
    });

  const nodes: Record<string, Node> = { ...layout.nodes };
  Object.values(nodes).forEach(block);
  for (const o of layout.obstacles) {
    const cost = OBSTACLE_COST[o.kind];
    const name = o.kind === "zoomedName";
    // A branch or group name is drawn larger when zoomed out, upwards and to the right.
    over(o.x - 3, o.y - (name ? 14 : 3), o.x + o.w + (name ? o.w * 0.2 : 3), o.y + o.h + 3, (i) => {
      soft[i] = Math.max(soft[i]!, cost);
    });
  }

  // Branch lines and main: cheap to cross, dear to run along.
  const hor = (y: number, x0: number, x1: number, c: number) =>
    over(Math.min(x0, x1) - 4, y - 8, Math.max(x0, x1) + 4, y + 8, (i) => {
      hc[i]! += c;
      vc[i]! += 1;
    });
  const ver = (x: number, y0: number, y1: number, c: number) =>
    over(x - 8, Math.min(y0, y1) - 4, x + 8, Math.max(y0, y1) + 4, (i) => {
      vc[i]! += c;
      hc[i]! += 1;
    });
  for (const [k, g] of Object.entries(layout.poses)) {
    if (k.startsWith("main")) {
      if (layout.vertical) ver(g.x!, g.a!, g.b!, 7);
      else hor(g.y ?? 0, g.a!, g.b!, 7);
    } else if (k.startsWith("t:")) {
      ver(g.x!, g.y!, g.y! + g.h!, 5);
      hor(g.y! + g.h!, g.x!, g.x! + g.end!, 5);
    }
  }

  /** The places on a tile where a line may leave or arrive. */
  const ports = (n: Node): Port[] => {
    const res: Port[] = [];
    const X = Math.max(4, n.w / 2 - 7);
    const Y = Math.max(4, n.h / 2 - 7);
    const add = (c: number, row: number, d: number, cost: number, x: number, y: number) => {
      const i = at(c, row);
      if (i >= 0 && !wall[i]) res.push({ i, d, cost, x, y, n });
    };
    const C = CLEAR + 3; // room for the head
    const top = Math.floor((n.y - n.h / 2 - C - Y0) / CELL);
    const bottom = Math.ceil((n.y + n.h / 2 + C - Y0) / CELL);
    const left = Math.floor((n.x - n.w / 2 - C - X0) / CELL);
    const right = Math.ceil((n.x + n.w / 2 + C - X0) / CELL);
    for (let c = Math.ceil((n.x - X - X0) / CELL); c <= Math.floor((n.x + X - X0) / CELL); c++) {
      const x = X0 + c * CELL;
      const off = Math.abs(x - n.x) * 0.05;
      const middle = n.side && Math.abs(x - n.x) < 6;
      add(c, top, 3, off + (n.sign ? 1 : middle ? 12 : n.side ? 2 : 0), x, n.y - n.h / 2);
      add(c, bottom, 2, off + (n.sign ? 0 : middle ? 12 : n.side ? 2 : 44), x, n.y + n.h / 2);
    }
    for (let q = Math.ceil((n.y - Y - Y0) / CELL); q <= Math.floor((n.y + Y - Y0) / CELL); q++) {
      const y = Y0 + q * CELL;
      const dy = y - n.y;
      if (!n.sign && !n.side && Math.abs(dy) < 5) continue;
      const c = n.sign ? 1 : 2.5;
      add(left, q, 1, c, n.x - n.w / 2, y);
      if (!n.side && (n.sign || dy < 0)) add(right, q, 0, c, n.x + n.w / 2, y);
    }
    return res;
  };

  // A* over cells and directions.
  const g = new Float32Array(N * 4);
  const from = new Int32Array(N * 4);
  const seen = new Int32Array(N * 4);
  const DX = [1, -1, 0, 0];
  const DY = [0, 0, 1, -1];
  let mark = 0;
  let hf: number[] = [];
  let hs: number[] = [];
  const push = (f: number, s: number) => {
    let i = hf.length;
    hf.push(f);
    hs.push(s);
    while (i) {
      const p = (i - 1) >> 1;
      if (hf[p]! <= f) break;
      hf[i] = hf[p]!;
      hs[i] = hs[p]!;
      i = p;
    }
    hf[i] = f;
    hs[i] = s;
  };
  const pop = (): number => {
    const s = hs[0]!;
    const f = hf.pop()!;
    const q = hs.pop()!;
    const n = hf.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && hf[c + 1]! < hf[c]!) c++;
        if (hf[c]! >= f) break;
        hf[i] = hf[c]!;
        hs[i] = hs[c]!;
        i = c;
      }
      hf[i] = f;
      hs[i] = q;
    }
    return s;
  };
  const portKey = (p: Port) => `${p.i}|${p.d}|${p.x}|${p.y}`;
  const busy = (p: Port) => (taken.has(portKey(p)) ? 60 : 0);

  /** `kin`: the lines that already go to the same lead. Reaching one of them is as good as reaching the lead. */
  const find = (src: Port[], dst: Port[], kin: Route[]): Route | null => {
    if (!src.length || !dst.length) return null;
    const joins = new Map<number, { r: Route; j: number; out: number }>();
    for (const r of kin) {
      const cells = r.cells!;
      for (let j = 2; j < cells.length; j++) {
        const i = cells[j]! >> 2;
        if (!joins.has(i)) joins.set(i, { r, j, out: j + 1 < cells.length ? cells[j + 1]! & 3 : r.b!.d ^ 1 });
      }
    }
    mark++;
    hf = [];
    hs = [];
    const goal = new Map<number, Port>();
    for (const p of dst) {
      const o = goal.get(p.i);
      if (!o || o.cost + busy(o) > p.cost + busy(p)) goal.set(p.i, p);
    }
    const ends = [...dst.map((p) => p.i), ...joins.keys()];
    const gx = ends.map((i) => i % W);
    const gy = ends.map((i) => Math.floor(i / W));
    const x0 = Math.min(...gx);
    const x1 = Math.max(...gx);
    const y0 = Math.min(...gy);
    const y1 = Math.max(...gy);
    const h = (i: number) => {
      const x = i % W;
      const y = (i - x) / W;
      return Math.max(0, x0 - x, x - x1) + Math.max(0, y0 - y, y - y1);
    };
    for (const p of src) {
      const s = p.i * 4 + p.d;
      const v = p.cost + busy(p);
      if (seen[s] === mark && g[s]! <= v) continue;
      seen[s] = mark;
      g[s] = v;
      from[s] = -1;
      push(v + h(p.i), s);
    }
    let best = Infinity;
    let end = -1;
    let port: Port | null = null;
    let via: { r: Route; j: number; out: number } | null = null;
    while (hf.length) {
      if (hf[0]! >= best) break;
      const s = pop();
      const i = s >> 2;
      const d = s & 3;
      const v = g[s]!;
      const q = goal.get(i);
      if (q) {
        const t = v + q.cost + busy(q) + (d === (q.d ^ 1) ? 0 : d === q.d ? 1e6 : BEND_COST);
        if (t < best) {
          best = t;
          end = s;
          port = q;
          via = null;
        }
      }
      const k = joins.get(i);
      if (k) {
        if (from[s]! >= 0 && d !== (k.out ^ 1)) {
          const t = v + 2 + (k.r.cells!.length - k.j) * 0.1 + (d === k.out ? 0 : BEND_COST);
          if (t < best) {
            best = t;
            end = s;
            via = k;
          }
        }
        continue;
      }
      const x = i % W;
      const y = (i - x) / W;
      for (let e = 0; e < 4; e++) {
        if (e === (d ^ 1)) continue;
        const n = at(x + DX[e]!, y + DY[e]!);
        if (n < 0 || wall[n]) continue;
        const across = e < 2;
        const c =
          v +
          1 +
          soft[n]! +
          (across ? hc[n]! : vc[n]!) +
          (e === d ? 0 : BEND_COST) +
          (across ? usedH[n]! * 16 + usedV[n]! * 4 : usedV[n]! * 16 + usedH[n]! * 4);
        const t = n * 4 + e;
        if (seen[t] !== mark || c < g[t]! - 1e-4) {
          seen[t] = mark;
          g[t] = c;
          from[t] = s;
          push(c + h(n), t);
        }
      }
    }
    if (end < 0) return null;
    const cells: number[] = [];
    for (let s = end; ; s = from[s]!) {
      cells.push(s);
      if (from[s]! < 0) break;
    }
    cells.reverse();
    const start = src
      .filter((p) => p.i === cells[0]! >> 2 && p.d === (cells[0]! & 3))
      .sort((p, q) => p.cost + busy(p) - q.cost - busy(q))[0]!;
    const use = (s: number, i: number) => {
      if ((s & 3) < 2) usedH[i]!++;
      else usedV[i]!++;
    };
    cells.forEach((s) => use(s, s >> 2));
    cells.slice(1).forEach((s, i) => {
      if ((s & 3) !== (cells[i]! & 3)) use(s, cells[i]! >> 2);
    });
    if (via) port = via.r.b!;
    taken.add(portKey(start));
    taken.add(portKey(port!));
    const all = via ? [...cells, ...via.r.cells!.slice(via.j + 1)] : cells;
    const last = cells[cells.length - 1]! >> 2;
    const raw: Point[] = [[start.x, start.y], ...all.map((s): Point => [cx(s >> 2), cy(s >> 2)]), [port!.x, port!.y]];
    const pts = raw.filter(
      (p, i) =>
        !i ||
        i === raw.length - 1 ||
        !((raw[i - 1]![0] === p[0] && p[0] === raw[i + 1]![0]) || (raw[i - 1]![1] === p[1] && p[1] === raw[i + 1]![1])),
    );
    return {
      pts,
      a: start,
      b: port!,
      cells: all,
      ...(via ? { root: via.r.root ?? via.r, fork: [cx(last), cy(last)] as Point } : {}),
    };
  };

  const res: (Route | null)[] = rel.map(() => null);
  const signOf: (LeadSign | null)[] = rel.map(() => null);
  const signNode = new Map<LeadSign, Node>();

  // A lead that is not on this map gets a named sign near its agents, one per lead; the arrows start there.
  const leadKey = (r: Relation) => (r.onMap ? `n:${r.lead.id}` : `s:${r.lead.id ?? r.lead.name}`);
  const groups = new Map<string, number[]>();
  rel.forEach((r, k) => {
    if (r.onMap) return;
    const q = leadKey(r);
    const list = groups.get(q);
    if (list) list.push(k);
    else groups.set(q, [k]);
  });
  for (const ks of groups.values()) {
    const lead = rel[ks[0]!]!.lead;
    const ns = ks.map((k) => nodes[rel[k]!.childId]!);
    const text = signText(lead);
    const w = Math.min(narrow ? 210 : 300, Math.round(text.length * 7.1 + 24));
    const h = 24;
    const cw = Math.ceil(w / CELL);
    const ch = 3;
    const sum = new Float64Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y++)
      for (let x = 0, q = 0; x < W; x++) {
        const i = y * W + x;
        q += wall[i] ? 10000 : soft[i]! + hc[i]! + vc[i]! + usedH[i]! * 9 + usedV[i]! * 9;
        sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1]! + q;
      }
    let best: { x: number; y: number } | null = null;
    let bs = Infinity;
    for (let y = 0; y + ch < H; y++)
      for (let x = 0; x + cw < W; x++) {
        const px = X0 + x * CELL;
        const py = Y0 + y * CELL;
        let s = 0;
        for (const n of ns)
          s += Math.max(0, px - n.x, n.x - px - w) * 1.1 + Math.max(0, Math.abs(py + h / 2 - n.y) - 30) + (py > n.y ? 14 : 0);
        if (s >= bs) continue;
        const q =
          sum[(y + ch + 1) * (W + 1) + x + cw + 1]! -
          sum[y * (W + 1) + x + cw + 1]! -
          sum[(y + ch + 1) * (W + 1) + x]! +
          sum[y * (W + 1) + x]!;
        if (s + q * 6 < bs) {
          bs = s + q * 6;
          best = { x: px, y: py + 2 };
        }
      }
    const spot = best ?? { x: ns[0]!.x + 30, y: ns[0]!.y - 60 };
    const sign: LeadSign = { ...spot, w, h, text, leadId: lead.id, childIds: ks.map((k) => rel[k]!.childId) };
    ks.forEach((k) => {
      signOf[k] = sign;
    });
    const node: Node = { x: spot.x + w / 2, y: spot.y + h / 2, w, h, sign: true };
    signNode.set(sign, node);
    block(node);
  }

  // Short ones first: they have the least room to go another way.
  const span = (p: Node, q: Node) => Math.abs(p.x - q.x) + Math.abs(p.y - q.y) * 1.3;
  rel
    .map((r, k) => ({ r, k, a: nodes[r.childId]!, b: r.onMap ? nodes[r.lead.id!]! : signNode.get(signOf[k]!)! }))
    .filter((q) => q.b)
    .sort((p, q) => span(p.a, p.b) - span(q.a, q.b) || p.k - q.k)
    .forEach(({ r, k, a, b: to }) => {
      const kin = rel.flatMap((q, j) => {
        const other = res[j];
        return other?.cells && leadKey(q) === leadKey(r) && q.lead.same === r.lead.same ? [other] : [];
      });
      // No way through: no line, rather than one drawn across other agents.
      res[k] = find(ports(a), ports(to), kin);
    });

  tidy(res.filter((r): r is Route => !!r));

  const signs = [...new Set(signOf.filter((s): s is LeadSign => !!s))];
  const box = signs.reduce(
    (acc, s) => ({
      x0: Math.min(acc.x0, s.x - 6),
      y0: Math.min(acc.y0, s.y - 6),
      x1: Math.max(acc.x1, s.x + s.w + 6),
      y1: Math.max(acc.y1, s.y + s.h + 6),
    }),
    layout.box,
  );
  const links = rel.flatMap((r, k) => {
    const route = res[k];
    return route ? [{ ...r, pts: [...route.pts].reverse(), fork: route.fork ?? null, sign: signOf[k]! }] : [];
  });
  return { links, signs, box };
}

/**
 * A grid puts a line up to 5px beside the middle of a tile: moves the last stretch to the middle, or
 * spreads several evenly around it.
 */
export function tidy(res: { pts: Point[]; a?: Port; b?: Port; root?: unknown; fork?: Point }[]): void {
  type Route = (typeof res)[number];
  const by = new Map<string, { r: Route; e: 0 | 1; p: Port }[]>();
  for (const r of res) {
    if (!r.a) continue;
    const ends: [Port, 0 | 1][] = r.root ? [[r.a, 0]] : [[r.a, 0], [r.b!, 1]];
    for (const [p, e] of ends) {
      if (p.d < 2) continue;
      const k = `${p.n.x}|${p.n.y}|${p.d}`;
      const list = by.get(k);
      if (list) list.push({ r, e, p });
      else by.set(k, [{ r, e, p }]);
    }
  }
  for (const list of by.values()) {
    list.sort((p, q) => p.p.x - q.p.x);
    const n = list[0]!.p.n;
    const gap = Math.min(CELL, (n.w - 12) / Math.max(1, list.length - 1));
    list.forEach((q, i) => {
      const d = n.x + (i - (list.length - 1) / 2) * gap - q.p.x;
      const P = q.r.pts;
      if (!d || Math.abs(d) > 7 || P.length < 4) return;
      const I: [number, number] = q.e ? [P.length - 1, P.length - 2] : [0, 1];
      if (P[I[0]]![0] !== P[I[1]]![0]) return;
      const x = P[I[0]]![0];
      for (const j of I) P[j] = [P[j]![0] + d, P[j]![1]];
      if (!q.e) return;
      // The lines that joined this one end where it does.
      for (const o of res) {
        if (o.root !== q.r) continue;
        const Z = o.pts;
        const m = Z.length;
        if (Z[m - 1]![0] !== Z[m - 2]![0]) continue;
        Z[m - 1] = [Z[m - 1]![0] + d, Z[m - 1]![1]];
        Z[m - 2] = [Z[m - 2]![0] + d, Z[m - 2]![1]];
        const f = o.fork!;
        if (f[0] === x && f[1] >= Math.min(Z[m - 1]![1], Z[m - 2]![1]) && f[1] <= Math.max(Z[m - 1]![1], Z[m - 2]![1]))
          o.fork = [f[0] + d, f[1]];
      }
    });
  }
}

/* ---- path data ---- */

/** An orthogonal path with rounded corners; the last corner leaves room for the head. */
export function orth(points: Point[], R: number): string {
  const pts = points.filter((p, i) => !i || Math.abs(p[0] - points[i - 1]![0]) > 0.5 || Math.abs(p[1] - points[i - 1]![1]) > 0.5);
  const len = (p: Point, q: Point) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  let d = `M${pts[0]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const c = pts[i + 1]!;
    const r = Math.min(R, len(a, b) / 2, len(b, c) / 2, i === pts.length - 2 ? Math.max(0, len(b, c) - 4.5) : R);
    const toward = (q: Point): Point => {
      const k = r / (len(q, b) || 1);
      return [b[0] + (q[0] - b[0]) * k, b[1] + (q[1] - b[1]) * k];
    };
    d += `L${toward(a)}Q${b} ${toward(c)}`;
  }
  return `${d}L${pts[pts.length - 1]}`;
}

/** The line itself: stops short of the end, where the head is drawn. */
export function lineD(pts: Point[]): string {
  const p = [...pts];
  const n = p.length;
  const a = p[n - 2]!;
  const b = p[n - 1]!;
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const c = Math.min(HEAD_LENGTH - 3, l - 0.5);
  p[n - 1] = [b[0] - ((b[0] - a[0]) / l) * c, b[1] - ((b[1] - a[1]) / l) * c];
  return orth(p, 9);
}

/** The gap a line cuts into what it crosses starts after its fork, or it would cut its own trunk. */
export function casing(link: { pts: Point[]; fork: Point | null }): string {
  const { pts, fork: f } = link;
  if (!f) return lineD(pts);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const on =
      Math.abs((b[0] - a[0]) * (f[1] - a[1]) - (b[1] - a[1]) * (f[0] - a[0])) < 0.5 &&
      f[0] >= Math.min(a[0], b[0]) - 0.5 &&
      f[0] <= Math.max(a[0], b[0]) + 0.5 &&
      f[1] >= Math.min(a[1], b[1]) - 0.5 &&
      f[1] <= Math.max(a[1], b[1]) + 0.5;
    if (!on) continue;
    const next = Math.hypot(b[0] - f[0], b[1] - f[1]) < 1 && pts[i + 1] ? pts[i + 1]! : b;
    const L = Math.hypot(next[0] - f[0], next[1] - f[1]) || 1;
    const k = Math.min(13, L / 2) / L;
    return lineD([[f[0] + (next[0] - f[0]) * k, f[1] + (next[1] - f[1]) * k], ...pts.slice(next === b ? i : i + 1)]);
  }
  return lineD(pts.slice(-2));
}
