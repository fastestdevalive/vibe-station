/*
 * A PR was merged and the map saw it happen. In order: the branch turns merged; it flows back into main with a
 * pulse along it; the merge commit lands with the PR's number and the other branches' "behind" flashes; the
 * branch goes quiet; then it leaves and its agents move to "Merged and done".
 */
import { useMemo, useState } from "react";
import type { Session, Worktree } from "@/api/types";
import { worktreePrStatus } from "@/lib/statusColor";
import { BEND } from "../layout/geometry";
import type { MapLayout } from "../model/types";
import { orth, type Point } from "../routing/arrows";
import { isOpenPr } from "./sceneChanges";

/** Times in ms from the start. */
export const MERGE_TIMES = { join: 480, joined: 1220, pulse: 1080, land: 1880, quiet: 2650, leave: 2800, end: 3250 };

export interface Branch {
  x: number;
  y: number;
  h: number;
  tip: number;
}

/** The way back: from the branch's last commit to beside main, along it, and into main's newest commit. */
export function joinPath(layout: MapLayout, g: Branch, tip: { x: number; y: number }): Point[] {
  const yy = g.y + g.h;
  const x0 = g.x + Math.max(BEND, g.tip);
  const s = g.h < 0 ? -1 : 1;
  if (layout.vertical) {
    const c = tip.x + 17;
    return [[x0, yy], [x0, yy - 22 * s], [c, yy - 22 * s], [c, tip.y + 16], [tip.x, tip.y]];
  }
  const lo = Math.min(yy, tip.y);
  const hi = Math.max(yy, tip.y);
  // How much a way down at `x` would cross.
  const hit = (x: number) =>
    Object.values(layout.nodes).filter((n) => Math.abs(n.x - x) < 30 && n.y > lo + 4 && n.y < hi - 4).length * 10 +
    layout.obstacles.filter((o) => x > o.x - 5 && x < o.x + o.w + 5 && o.y + o.h > lo && o.y < hi).length;
  let c = x0 + 22;
  let best = Infinity;
  for (let d = 20; d <= 48; d += 4) {
    const q = hit(x0 + d) + d * 0.02;
    if (q < best) {
      best = q;
      c = x0 + d;
    }
  }
  const y = tip.y + 26 * s;
  const dir = tip.x >= c ? -1 : 1;
  return [[x0, yy], [c, yy], [c, y], [tip.x + dir * 26, y], [tip.x, tip.y]];
}

/** Rounded like a branch, and it flows into main instead of hitting it. */
export function joinD(pts: Point[], vertical: boolean): string {
  const p = pts.slice(0, -1);
  const a = p[p.length - 1]!;
  const z = pts[pts.length - 1]!;
  return orth(p, BEND) + (vertical ? `Q${a[0]} ${z[1] + 3} ${z[0]} ${z[1]}` : `Q${(a[0] + z[0]) / 2} ${a[1]} ${z[0]} ${z[1]}`);
}

/** A merge seen while this map was open. */
export interface Merge {
  id: string;
  projectId: string;
  number?: number;
}

interface Held {
  key: string;
  /** Each worktree's PR state at the last look. */
  states: Record<string, string>;
  /** Branches still drawn as open, until their merge has played. */
  holding: ReadonlySet<string>;
  /** Of those, the ones whose commit has landed on main. */
  landed: ReadonlySet<string>;
  merges: Merge[];
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Sees a PR turn merged before the map is drawn without its branch, and holds the branch until `release`.
 * `play`: whether there is a story to tell (the map is drawn, and motion is wanted).
 */
export function useMergeHold(input: { mapKey: string; worktrees: Worktree[]; sessions: Session[]; play: boolean; leaving: boolean }) {
  const { mapKey, worktrees, sessions, play, leaving } = input;
  const states = useMemo(() => {
    const out: Record<string, { state: string; number?: number; projectId: string }> = {};
    for (const w of worktrees) {
      const pr = worktreePrStatus(sessions.filter((s) => s.worktreeId === w.id), w.branch);
      if (pr) out[w.id] = { state: pr.state, number: pr.number, projectId: w.projectId };
    }
    return out;
  }, [worktrees, sessions]);
  const [held, setHeld] = useState<Held>({ key: mapKey, states: {}, holding: NONE, landed: NONE, merges: [] });

  const fresh = held.key !== mapKey;
  const changed = fresh || Object.entries(states).some(([id, s]) => held.states[id] !== s.state);
  // Leaving the map skips to the end.
  if (changed || (leaving && held.holding.size > 0)) {
    const seen = fresh ? [] : Object.entries(states).filter(([id, s]) => s.state === "merged" && isOpenPr(held.states[id]));
    const holding = new Set(fresh || leaving ? [] : held.holding);
    if (play && !leaving) for (const [id] of seen) holding.add(id);
    setHeld({
      key: mapKey,
      // A status that is gone for a moment is not forgotten.
      states: { ...(fresh ? {} : held.states), ...Object.fromEntries(Object.entries(states).map(([id, s]) => [id, s.state])) },
      holding,
      landed: fresh ? NONE : held.landed,
      merges: [...(fresh ? [] : held.merges), ...seen.map(([id, s]) => ({ id, projectId: s.projectId, number: s.number }))],
    });
  }

  const merged = useMemo(() => new Set(held.merges.map((m) => m.id)), [held.merges]);
  const release = useMemo(
    () => (id: string) =>
      setHeld((h) => {
        if (!h.holding.has(id)) return h;
        const holding = new Set(h.holding);
        holding.delete(id);
        return { ...h, holding };
      }),
    [],
  );
  const land = useMemo(
    () => (id: string) => setHeld((h) => (h.landed.has(id) ? h : { ...h, landed: new Set(h.landed).add(id) })),
    [],
  );
  return { holding: held.holding, landed: held.landed, merged, merges: held.merges, release, land };
}
