/** Pure sidebar model: places, agent nesting, Recent order and the drag rules. */
import type { Folder, Session } from "@/api/types";

/** Where a session runs: its checkout plus sub-folder. Vibe chats are their own place. */
export function placeKey(s: Pick<Session, "worktreeId" | "projectId" | "vibeId" | "dir">): string {
  const base = s.vibeId ? `v:${s.vibeId}` : s.worktreeId ? `w:${s.worktreeId}` : `p:${s.projectId ?? ""}`;
  return `${base}|${s.dir ?? ""}`;
}

export interface NestedAgent {
  session: Session;
  depth: number;
  /** Per ancestor level: does its guide line continue below this row. */
  cont: boolean[];
  last: boolean;
}

/** `list` (already in display order) with subagents nested under a parent that is in the same list. */
export function nestAgents(list: Session[], parentOf: (s: Session) => string | null): NestedAgent[] {
  const ids = new Set(list.map((s) => s.id));
  const kids = new Map<string, Session[]>();
  for (const s of list) {
    const p = parentOf(s);
    if (p && p !== s.id && ids.has(p)) kids.set(p, [...(kids.get(p) ?? []), s]);
  }
  const out: NestedAgent[] = [];
  const seen = new Set<string>();
  const add = (session: Session, depth: number, cont: boolean[], last: boolean) => {
    if (seen.has(session.id)) return;
    seen.add(session.id);
    out.push({ session, depth, cont, last });
    const below = (kids.get(session.id) ?? []).filter((k) => !seen.has(k.id));
    const next = depth ? [...cont, !last] : [];
    below.forEach((k, i) => add(k, depth + 1, next, i === below.length - 1));
  };
  for (const s of list) {
    const p = parentOf(s);
    if (!p || !ids.has(p)) add(s, 0, [], true);
  }
  for (const s of list) add(s, 0, [], true); // a parent loop still shows every row
  return out;
}

/** Passing another agent in Recent needs to be newer by more than this. */
export const RECENT_HYSTERESIS_MS = 3 * 60_000;

/** Needs you (0), working (1), the rest (2); newest first, with `prevIds` held until clearly passed. */
export function recentOrder<T extends { id: string }>(
  list: T[],
  rank: (s: T) => number,
  at: (s: T) => number,
  prevIds: string[],
): T[] {
  const pos = new Map(prevIds.map((id, i) => [id, i]));
  const out = [...list].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    const pa = pos.get(a.id);
    const pb = pos.get(b.id);
    return pa !== undefined && pb !== undefined ? pa - pb : at(b) - at(a);
  });
  for (let i = 1; i < out.length; i++) {
    const cur = out[i]!;
    const k = out
      .slice(0, i)
      .findIndex((o) => rank(o) > rank(cur) || (rank(o) === rank(cur) && at(cur) - at(o) > RECENT_HYSTERESIS_MS));
    if (k < 0) continue;
    out.splice(i, 1);
    out.splice(k, 0, cur);
  }
  return out;
}

/** A base's reorderable rows (worktrees, drafts, folders) in drawn order. Ids are `d:<dir>` for folders. */
export function orderBaseRows<T extends { id: string; sortOrder?: number | null }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity) || (a.id < b.id ? -1 : 1));
}

/**
 * Permute existing `sortOrder` values among siblings (mirrors `permute_sort_orders` in `folders.rs`):
 * sorted ascending, missing values filled at `+1`, ties broken in-place without exceeding the next value.
 */
export function permuteSortOrders(current: (number | null | undefined)[]): number[] {
  const n = current.length;
  if (n === 0) return [];
  const present = current.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (present.length === 0) return Array.from({ length: n }, (_, i) => i);
  const sorted = [...present];
  while (sorted.length < n) sorted.push((sorted[sorted.length - 1] ?? 0) + 1);
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && sorted[j]! <= sorted[i]!) j++;
    if (j > i + 1) {
      const lo = sorted[i]!;
      const step = j < n && sorted[j]! > lo ? (sorted[j]! - lo) / (j - i) : 1;
      for (let k = 1; k < j - i; k++) sorted[i + k] = lo + k * step;
    }
    i = j;
  }
  return sorted;
}

/** Folders shown as rows: listed by the daemon, not archived, not the root. */
export function visibleFolders(list: Folder[] | undefined): Folder[] {
  return (list ?? [])
    .filter((f) => f.dir !== "" && !f.hiddenAt)
    .sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity) || (a.dir < b.dir ? -1 : 1));
}

/** `ids` with `moved` put just before or after `over`; unchanged when either is missing. */
export function moveId(ids: string[], moved: string, over: string, zone: "before" | "after"): string[] {
  if (moved === over || !ids.includes(moved) || !ids.includes(over)) return ids;
  const rest = ids.filter((id) => id !== moved);
  rest.splice(rest.indexOf(over) + (zone === "after" ? 1 : 0), 0, moved);
  return rest;
}

/** True when `id` is `ancestor` or reports to it through any chain. */
export function isSelfOrBelow(id: string, ancestor: string, parentOf: (id: string) => string | null): boolean {
  const seen = new Set<string>();
  for (let cur: string | null = id; cur && !seen.has(cur); cur = parentOf(cur)) {
    if (cur === ancestor) return true;
    seen.add(cur);
  }
  return false;
}

export interface AgentDrop {
  /** New parent: an id, null to stop reporting, undefined to leave the link alone. */
  parentId: string | null | undefined;
  /** Sibling to sit before or after; absent when only the parent changes. */
  ref?: { id: string; pos: "before" | "after" };
}

/** True when an agent can be a parent or child in a re-parenting drop. */
export function isReparentEligible(s: Session): boolean {
  return s.type === "agent" && !s.archivedAt && !s.supersededBy && s.state !== "drafting";
}

/**
 * Worktree and folder lists always pin `isMain` first (`agentOrder`), so refuse reordering `main`
 * or dropping `before` `main` there. Direct root agents use `bySortOrder` and may reorder freely.
 */
export function canReorderAgent(a: Session, target: Session, zone: "before" | "after" | "inside"): boolean {
  if (zone === "inside") return true;
  if (!(a.worktreeId || a.dir)) return true;
  if (a.isMain) return false;
  if (zone === "before" && target.isMain) return false;
  return true;
}

/**
 * Agent onto agent. The middle re-parents (any place); above/below reorders inside one place and takes that
 * row's parent. A link to an agent elsewhere is only changed by an explicit middle drop. Null = refused.
 */
export function planAgentDrop(
  a: Session,
  t: Session,
  zone: "before" | "after" | "inside",
  sessions: Session[],
  parentOf: (s: Session) => string | null,
): AgentDrop | null {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const up = (id: string) => {
    const s = byId.get(id);
    return s ? parentOf(s) : null;
  };
  if (a.id === t.id || isSelfOrBelow(t.id, a.id, up)) return null;
  const current = parentOf(a);
  if (zone === "inside") {
    if (!isReparentEligible(a) || !isReparentEligible(t)) return null;
    return current === t.id ? null : { parentId: t.id };
  }
  if (placeKey(a) !== placeKey(t)) return null;

  const localParent = (s: Session) => {
    const p = byId.get(parentOf(s) ?? "");
    return p && placeKey(p) === placeKey(s) ? p.id : null;
  };
  const kid = sessions.find((s) => s.id !== a.id && parentOf(s) === t.id && placeKey(s) === placeKey(t));
  const parent = zone === "after" && kid ? t.id : localParent(t);
  const ref: AgentDrop["ref"] = zone === "after" && kid ? { id: kid.id, pos: "before" } : { id: t.id, pos: zone };
  const local = localParent(a);
  if (current && !local && parent && parent !== current) return null;
  const parentId = parent ? (parent === current ? undefined : parent) : local ? null : undefined;
  if (parentId !== undefined) {
    if (!isReparentEligible(a)) return null;
    if (parentId !== null) {
      const p = byId.get(parentId);
      if (!p || !isReparentEligible(p)) return null;
    }
  }
  return { parentId, ref };
}
