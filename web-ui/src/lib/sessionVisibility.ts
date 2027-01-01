import type { Session } from "@/api/types";
import { sessionDir } from "@/lib/sessionDir";

/**
 * Pure helpers that define which agent sessions are "tab-visible" and how the
 * active agent is re-selected when the current one stops being valid (deleted,
 * superseded, hidden). Single source of truth shared by the URL-sync hooks and
 * the store actions (Decision 6) — TabsStrip imports the comparator/visibility
 * helpers so no component keeps a divergent copy of the rules.
 *
 * A session is a "tab-visible agent" iff:
 *   - `type === "agent"`, and
 *   - `supersededBy == null` (hidden from the tab strip on reset/supersede).
 *
 * Predecessors are previous agent sessions in the supersededBy chain (Decision 5).
 *
 * Deleted sessions are absent from the server list entirely; superseded ones
 * linger in the list but are hidden from tabs — visibility, not list
 * membership, is the axis this module operates on (Decision 1).
 */

/**
 * Reverse of `supersededBy`: successor id → the session it superseded (the
 * first one in list order if several point at the same successor).
 */
export function predecessorIndex(all: Session[]): Map<string, Session> {
  const out = new Map<string, Session>();
  for (const s of all) {
    if (s.supersededBy && !out.has(s.supersededBy)) out.set(s.supersededBy, s);
  }
  return out;
}

/**
 * THE reset-chain walk: `session` followed by its predecessors across
 * `supersededBy`, newest-first, cycle-guarded. Shared by `ancestorIds` and the
 * descendant walk in `worktreeStatus.ts`.
 */
export function predecessorChain(
  session: Session,
  predecessorOf: ReadonlyMap<string, Session>,
): Session[] {
  const chain = [session];
  const seen = new Set<string>([session.id]);
  for (let p = predecessorOf.get(session.id); p && !seen.has(p.id); p = predecessorOf.get(p.id)) {
    seen.add(p.id);
    chain.push(p);
  }
  return chain;
}

/**
 * Cycle-guarded backward walk from `session` across `supersededBy`, newest-first.
 * Returns a Set containing `session.id` and the ids of all its predecessors.
 */
export function ancestorIds(session: Session, all: Session[]): Set<string> {
  return new Set(predecessorChain(session, predecessorIndex(all)).map((s) => s.id));
}

/**
 * List predecessors of `headId` in the supersededBy chain, newest-first.
 * Excludes `headId` itself, ignores non-agent sessions, and guards against cycles.
 */
export function listPredecessors(headId: string, sessions: Session[]): Session[] {
  const head = sessions.find((s) => s.id === headId);
  if (!head) return [];
  const result: Session[] = [];
  const seen = new Set<string>([headId]);
  let cur = head;
  for (let i = 0; i < sessions.length; i++) {
    const pred = sessions.find((s) => s.supersededBy === cur.id && !seen.has(s.id));
    if (!pred) break;
    seen.add(pred.id);
    if (pred.type === "agent") {
      result.push(pred);
    }
    cur = pred;
  }
  return result;
}


/**
 * True iff `s` has been superseded by a newer session (e.g. via reset) and
 * that replacement session still exists.
 *
 * If the replacement was deleted/terminated, `s.supersededBy` points at a
 * missing id (orphan/dangling reference). In that case, `s` is no longer
 * superseded by an existing session and remains visible so it does not become
 * hidden everywhere and unreachable.
 */
export function isSupersededSession(s: Session, byId: ReadonlyMap<string, Session>): boolean {
  return s.supersededBy != null && byId.has(s.supersededBy);
}

/**
 * Drop sessions that are superseded by a replacement present in `sessions`.
 * Shared by the status rollups so a hidden superseded row never drives a
 * worktree dot / "Hide done". Resolves against the list it is GIVEN; a
 * dangling `supersededBy` keeps the session. Pure — does not mutate input.
 */
export function excludeSuperseded(sessions: Session[]): Session[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return sessions.filter((s) => !isSupersededSession(s, byId));
}

/** True iff `s` is an agent session that belongs in the tab strip. */
export function isTabVisibleAgent(s: Session): boolean {
  return s.type === "agent" && s.supersededBy == null;
}

/**
 * True iff `s` gets a tab in `projectId`'s project workspace: a live direct
 * (worktree-less) agent, or a draft opened from a tab ("+"). Drafts started
 * from other entry points live at `/draft/:id`, never in the strip. Derived
 * from the session list — the sidebar's source — so tabs can't drift from it.
 */
export function isProjectTabAgent(s: Session, projectId: string): boolean {
  return (
    s.projectId === projectId &&
    s.worktreeId === null &&
    isTabVisibleAgent(s) &&
    s.archivedAt == null &&
    (s.state !== "drafting" || s.draftConfig?.entryPoint === "tab")
  );
}

/** Ids of a project's tab sessions, in tab order. */
export function projectTabIds(projectId: string, sessions: Session[]): string[] {
  return sessions
    .filter((s) => isProjectTabAgent(s, projectId))
    .sort(compareTabOrder)
    .map((s) => s.id);
}

/**
 * Deterministic tab-order comparator — `sortOrder ?? 0`, then `id`. Must match
 * TabsStrip's `orderedSessions` sort so neighbor selection agrees with the
 * rendered strip. TabsStrip imports this so the two can never diverge.
 */
export function compareTabOrder(a: Session, b: Session): number {
  const ao = a.sortOrder ?? 0;
  const bo = b.sortOrder ?? 0;
  if (ao !== bo) return ao - bo;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Follow the `supersededBy` chain from `id` to its final replacement, stopping
 * at the last session that EXISTS in `sessions`. If `id` is not superseded, not
 * found, or its replacement points at a missing id, returns the current (last
 * existing) id instead of the missing one.
 */
export function resolveSupersededChain(id: string, sessions: Session[]): string {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const seen = new Set<string>();
  let cur = id;
  while (seen.size <= sessions.length) {
    const s = byId.get(cur);
    if (!s || !s.supersededBy) return cur;
    if (!byId.has(s.supersededBy)) return cur;
    if (seen.has(cur)) return cur; // cycle guard — never infinite-loop
    seen.add(cur);
    cur = s.supersededBy;
  }
  return cur;
}

/**
 * Pick the worktree's active agent session, in priority order:
 *   1. `explicitId`, if it is a tab-visible agent in `sessions`
 *   2. `lastId`, if it is a tab-visible, non-exited agent in `sessions`
 *   3. the main (non-archived) tab-visible agent
 *   4. the first tab-visible, non-archived agent by `compareTabOrder`
 *   5. the first tab-visible agent by `compareTabOrder`
 *   6. null (no valid agent)
 *
 * `sessions` is expected to be pre-filtered to the worktree; only tab-visible
 * agents are ever considered.
 */
export function pickWorktreeAgent(
  sessions: Session[],
  opts: { explicitId?: string | null; lastId?: string | null },
): string | null {
  const visible = sessions.filter(isTabVisibleAgent);
  if (visible.length === 0) return null;

  if (opts.explicitId != null && visible.some((s) => s.id === opts.explicitId)) {
    return opts.explicitId;
  }
  if (
    opts.lastId != null &&
    visible.some((s) => s.id === opts.lastId && s.state !== "exited")
  ) {
    return opts.lastId;
  }
  const nonArchived = visible.filter((s) => s.archivedAt == null);
  const main = nonArchived.find((s) => s.isMain);
  if (main) return main.id;
  if (nonArchived.length > 0) return [...nonArchived].sort(compareTabOrder)[0]!.id;
  return [...visible].sort(compareTabOrder)[0]!.id;
}

/** The started agents of a worktree's root folder, in tab order. */
const rootAgents = (sessions: Session[] | undefined): Session[] =>
  (sessions ?? [])
    .filter((s) => isTabVisibleAgent(s) && s.archivedAt == null && s.state !== "drafting" && !sessionDir(s))
    .sort(compareTabOrder);

/** A worktree's main agent, else the first one in its root folder. */
export function mainAgentOf(sessions: Session[] | undefined): Session | undefined {
  const agents = rootAgents(sessions);
  return agents.find((s) => s.isMain) ?? agents[0];
}

/**
 * The agent a worktree opens on: the one last shown there (`lastId`, followed to its replacement), else
 * `mainAgentOf`. One that exited gives way only to a main agent that has not (after a reboot both have).
 * Defined whenever `mainAgentOf` is.
 */
export function openingAgentOf(sessions: Session[] | undefined, lastId: string | undefined): Session | undefined {
  const head = lastId && resolveSupersededChain(lastId, sessions ?? []);
  const last = rootAgents(sessions).find((s) => s.id === head);
  const main = mainAgentOf(sessions);
  return last && (last.state !== "exited" || main?.state === "exited") ? last : main;
}

/**
 * Pick the first tab-visible direct agent whose id is in `openTabIds`.
 * Returns null when none match.
 */
export function pickFirstDirectAgent(openTabIds: string[], sessions: Session[]): string | null {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const candidates = openTabIds
    .map((id) => byId.get(id))
    .filter((s): s is Session => !!s && isTabVisibleAgent(s))
    .sort(compareTabOrder);
  return candidates[0]?.id ?? null;
}

/**
 * Pick the direct agent to select after `closed` is removed, from the tabs
 * that were open BEFORE the removal (`openTabIds`). `sessions` may already be
 * post-deletion (the closed row absent). Preference: the visible tab-visible
 * agent immediately before `closed` in `compareTabOrder`, else the first
 * remaining visible tab-visible agent, else null.
 */
export function pickNextDirectAgent(
  openTabIds: string[],
  closed: Session,
  sessions: Session[],
): string | null {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const remaining = openTabIds
    .filter((id) => id !== closed.id)
    .map((id) => byId.get(id))
    .filter((s): s is Session => !!s && isTabVisibleAgent(s))
    .sort(compareTabOrder);
  if (remaining.length === 0) return null;

  const closedSortOrder = closed.sortOrder ?? 0;
  const before = remaining.filter((s) => {
    const so = s.sortOrder ?? 0;
    if (so !== closedSortOrder) return so < closedSortOrder;
    return s.id < closed.id;
  });
  return (before[before.length - 1] ?? remaining[0])!.id;
}
