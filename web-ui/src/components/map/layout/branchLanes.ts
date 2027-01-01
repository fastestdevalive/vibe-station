/**
 * Where the branches of a wide map go: above or below main, how far left, and in which lane, so that none
 * overlaps another. A pure search; drawing what it found is `branchLayout.ts`.
 */
import type { MapAgent, MapGroup, MapPlace } from "../model/types";
import { seatsOf, type SeatsResult } from "./seats";

export interface BranchParts {
  ags: MapAgent[];
  ticks: number[];
  tip: number;
  first: number;
  last: number;
  forkOff: number;
  head: number;
  st: SeatsResult;
  len: number;
}

interface LaneSpan {
  a: number;
  b: number;
  lane: number;
}

export interface PlacedBranch {
  p: MapPlace;
  size: BranchParts;
  startX: number;
  side: -1 | 1;
  lane: number;
  from?: number;
}

interface LanePlannerInput {
  /** Root branches, grouped by how far behind they are, nearest first. */
  behindGroups: [number, MapPlace[]][];
  parts: (p: MapPlace) => BranchParts;
  kidMap: ReadonlyMap<string, MapPlace[]>;
  subtreeDepth: (p: MapPlace) => number;
  /** The side each branch was on last time, which it keeps. */
  memory: { side: Record<string, -1 | 1> };
  direct: MapAgent[];
  PITCH: number;
  LANE: number;
  groups: MapGroup[];
  viewport: { w: number; h: number };
}

/** A layout for at most `max` lanes a side (more only where a stack needs it), and the zoom it fits at. */
export function lanePlanner({ behindGroups, parts, kidMap, subtreeDepth, memory, direct, PITCH, LANE, groups, viewport }: LanePlannerInput) {
  const need = (taken: Record<-1 | 1, LaneSpan[]>, side: -1 | 1, a: number, b: number): number => {
    let top = 0;
    for (const o of taken[side]) if (o.lane > top && o.a < b + 16 && o.b > a - 16) top = o.lane;
    return top;
  };

  /** Where each branch of a group (and what is stacked on it) starts, from the group's `x`, and how long it is. */
  const footprint = (ps: MapPlace[]): { dx: number; len: number }[] => {
    const out: { dx: number; len: number }[] = [];
    const seen = new Set<string>();
    const walk = (p: MapPlace, dx: number) => {
      seen.add(p.id);
      const size = parts(p);
      out.push({ dx, len: size.len });
      for (const k of kidMap.get(p.id) ?? []) if (!seen.has(k.id)) walk(k, dx + size.forkOff);
    };
    ps.forEach((p, i) => walk(p, -Math.floor(i / 2) * 40));
    return out;
  };

  /**
   * The next place worth trying, going left from `x` in steps of 12: a group fits where the one to its right did
   * not only if some branch of it started or stopped overlapping one already placed. Every step between two such
   * points gives the same answer, so they are skipped.
   */
  const nextTry = (
    x: number,
    own: { dx: number; len: number }[],
    lanes: Record<-1 | 1, LaneSpan[]>,
    limit: number,
  ): number => {
    let steps = Infinity;
    for (const side of [-1, 1] as const) {
      for (const o of lanes[side]) {
        for (const m of own) {
          // Ends overlapping at `x <= end`, starts at `x < start`.
          const end = o.a - 16 - m.len - m.dx;
          const start = o.b + 16 - m.dx;
          if (end < x) steps = Math.min(steps, Math.max(1, Math.ceil((x - end) / 12)));
          if (start <= x) steps = Math.min(steps, Math.floor((x - start) / 12) + 1);
        }
      }
    }
    // Nothing left to change: go straight to where the search gives up.
    const give = Math.ceil((x - limit) / 12);
    return x - 12 * Math.max(1, Math.min(steps, give));
  };

  const placeSubtree = (
    p: MapPlace,
    startX: number,
    side: -1 | 1,
    from: number | undefined,
    taken: Record<-1 | 1, LaneSpan[]>,
    visited: Set<string>,
  ): { top: number; all: PlacedBranch[] } => {
    visited.add(p.id);
    const size = parts(p);
    const ln = need(taken, side, startX, startX + size.len) + 1;
    taken[side].push({ a: startX, b: startX + size.len, lane: ln });

    let top = ln;
    const all: PlacedBranch[] = [{ p, size, startX, side, lane: ln, from }];
    for (const k of kidMap.get(p.id) ?? []) {
      if (visited.has(k.id)) continue;
      const kx = startX + size.forkOff;
      const sub = placeSubtree(k, kx, side, ln, taken, visited);
      top = Math.max(top, sub.top);
      all.push(...sub.all);
    }
    return { top, all };
  };

  const plan = (max: number) => {
    const lanes: Record<-1 | 1, LaneSpan[]> = { "-1": [], "1": [] };
    const todo: PlacedBranch[] = [];
    const groupStarts: [number, number, number][] = [];
    const sides: Record<string, -1 | 1> = {};
    let x = behindGroups.length > 0 && behindGroups[0]![0] === 0 ? 0 : -90;
    let side: -1 | 1 = 1;
    let prev = 0;

    behindGroups.forEach(([b, ps], gi) => {
      if (gi > 0) x -= 58 + Math.min(40, Math.log2(b - prev + 1) * 6);
      const own = footprint(ps);
      // Left of everything placed a group can only be in its own way, and going further changes nothing.
      const limit = Math.min(
        x,
        Math.min(...lanes[-1].map((o) => o.a), ...lanes[1].map((o) => o.a)) - 16 - Math.max(...own.map((m) => m.dx + m.len)),
      );
      for (; ; x = nextTry(x, own, lanes, limit)) {
        const taken: Record<-1 | 1, LaneSpan[]> = { "-1": [...lanes[-1]], "1": [...lanes[1]] };
        const got: PlacedBranch[] = [];
        const groupSides: Record<string, -1 | 1> = {};
        let ok = true;
        let sd: -1 | 1 = side;

        ps.forEach((p, i) => {
          // One that does not fit settles it; only the last try, taken as it is, needs them all.
          if (!ok && x > limit) return;
          const startX = x - Math.floor(i / 2) * 40;
          const depth = subtreeDepth(p);
          const lim = max + depth;

          const tryS = (side: -1 | 1) => {
            const copy: Record<-1 | 1, LaneSpan[]> = { "-1": [...taken[-1]], "1": [...taken[1]] };
            const res = placeSubtree(p, startX, side, undefined, copy, new Set());
            return { ...res, lanesCopy: copy };
          };

          const u = tryS(-1);
          const d = tryS(1);
          const was = memory.side[p.id];
          const wChoice = was ? (was < 0 ? u : d) : null;
          const chosen = wChoice
            ? wChoice
            : i % 2 === 1 && !was && ps.length < 3
              ? got[got.length - 1]!.side < 0
                ? d
                : u
              : u.top === d.top
                ? sd > 0
                  ? u
                  : d
                : u.top < d.top
                  ? u
                  : d;

          if (chosen.top > lim) ok = false;
          sd = groupSides[p.id] = chosen.all[0]!.side;
          taken[-1] = chosen.lanesCopy[-1];
          taken[1] = chosen.lanesCopy[1];
          got.push(...chosen.all);
        });

        if (ok || x <= limit) {
          lanes[-1] = taken[-1];
          lanes[1] = taken[1];
          todo.push(...got);
          side = sd;
          Object.assign(sides, groupSides);
          const lastX = x - Math.floor((ps.length - 1) / 2) * 40;
          groupStarts.push([x, b, lastX]);
          x = lastX;
          break;
        }
      }
      prev = b;
    });

    const up = Math.max(0, ...lanes[-1].map((o) => o.lane));
    const dn = Math.max(0, ...lanes[1].map((o) => o.lane));
    const left = Math.min(0, ...todo.map((t) => t.startX));
    const directSeats = seatsOf(direct, 96, PITCH, false);
    const w = 160 - left + Math.max(directSeats.right + 80, ...todo.map((t) => t.startX + t.size.len));
    const h = (up + dn) * LANE + 120 + groups.length * 90;
    return { max, todo, groupStarts, sides, left, z: Math.min(viewport.w / w, Math.max(0.01, viewport.h - 60) / h) };
  };

  return plan;
}
