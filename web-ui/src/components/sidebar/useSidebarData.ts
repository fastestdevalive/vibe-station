import { isDirectDraft } from "@/lib/projectDraft";
import type { ApiInstance } from "@/api";
import { baseOfSession, pathForBase, subagentDraftPath } from "@/lib/baseRoutes";
import { useMemo } from "react";
import type { Project, Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { isSupersededSession } from "@/lib/sessionVisibility";
import { buildWorktreeActivityMap } from "@/lib/sessionActivity";
import type { PinnedItem } from "./PinnedSection";
import { subagentDraftParent, useSubagentDrafts } from "./useSubagentDrafts";

/**
 * Merge a stored drag order with the current live id list: known ids are
 * placed per the stored order, stale ids no longer present are dropped, and
 * ids not yet in the stored order (new session/worktree/pin) go LAST in the
 * live list's order by default, or FIRST with `unlistedFirst` (the `pinned-all`
 * rule: `liveIds` is newest-pinned first, so a new pin lands on top whether or
 * not the daemon prepended it). Never reorders by mutating the live objects —
 * callers re-sort their `.map()` input by this id list only, keeping every
 * item keyed by its own stable id (no index-keying, no remounts).
 *
 * Used by the pinned list (`unlistedFirst`) and the workspaces list (default).
 * Formerly exported from `useStore.ts` as `applySortOrder`.
 */
export function applyLocalSortOrder(
  order: string[] | undefined,
  liveIds: string[],
  opts?: { unlistedFirst?: boolean },
): string[] {
  if (!order || order.length === 0) return liveIds;
  const liveSet = new Set(liveIds);
  const known = order.filter((id) => liveSet.has(id));
  const knownSet = new Set(known);
  const rest = liveIds.filter((id) => !knownSet.has(id));
  return opts?.unlistedFirst ? [...rest, ...known] : [...known, ...rest];
}

export type TopLevelSidebarItem =
  | { kind: "project"; data: Project; id: string }
  | { kind: "global_draft"; data: Session; id: string };

/** A "tab" draft's sidebar row links into the project workspace tab, not the full-page composer. */
export function draftRowHref(sess: Session): string {
  const parentId = subagentDraftParent(sess);
  if (parentId) return subagentDraftPath(parentId);
  return sess.draftConfig?.entryPoint === "tab" && sess.projectId ? sessionPath(sess) : `/draft/${sess.id}`;
}

/** Route of a session in its own base (keeps `?dir=` for folder agents). */
export function sessionPath(sess: Session): string {
  const base = baseOfSession(sess);
  return base ? pathForBase(base, sess.id) : `/session/${sess.id}`;
}

/** Whether `href` is the route on screen; `pathname` never carries the query. */
export function isOnPath(pathname: string, href: string): boolean {
  return pathname === href.split("?")[0];
}

/** Where a non-Vibe agent runs: `project / worktree · /dir`, empty parts left out. */
export function checkoutPlace(dir: string | undefined, project: string, worktree: string): string {
  return [[project, worktree].filter(Boolean).join(" / "), dir ? `/${dir}` : ""].filter(Boolean).join(" · ");
}

/** The by-project / by-worktree maps and display orders the sidebar derives from the central store. */
export function useSidebarData(api: ApiInstance) {
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sortOrders = useWorkspaceStore((s) => s.sortOrders);
  /** worktreeId -> newest activity over its non-archived sessions (sidebar row time). */
  const wtActivity = useMemo(() => buildWorktreeActivityMap(sessions), [sessions]);
  /** Non-hidden worktrees, grouped by project — the only ones rendered in the
   *  normal per-project list. Hidden worktrees surface only via `hiddenWorktreeMap`
   *  below (the project's "Archived" dialog). */
  const worktreeMap = useMemo(() => {
    const m: Record<string, Worktree[]> = {};
    for (const w of worktrees) {
      if (w.hiddenAt != null) continue;
      (m[w.projectId] ??= []).push(w);
    }
    return m;
  }, [worktrees]);
  /** Hidden worktrees, grouped by project — feeds the "Archived" dialog
   *  and the count shown in the project overflow menu. */
  const hiddenWorktreeMap = useMemo(() => {
    const m: Record<string, Worktree[]> = {};
    for (const w of worktrees) {
      if (w.hiddenAt == null) continue;
      (m[w.projectId] ??= []).push(w);
    }
    return m;
  }, [worktrees]);
  const sessionMap = useMemo(() => {
    const m: Record<string, Session[]> = {};
    for (const s of sessions) {
      // Skip direct sessions (worktreeId === null) — they go in directSessionMap
      if (s.worktreeId != null) {
        (m[s.worktreeId] ??= []).push(s);
      }
    }
    return m;
  }, [sessions]);
  const subagentDrafts = useSubagentDrafts(api);
  /** `sessionMap` with the "New subagent" drafts: what the worktree rows list. */
  const agentsByWorktree = useMemo(() => {
    const m = { ...sessionMap };
    for (const d of subagentDrafts) if (d.worktreeId) m[d.worktreeId] = [...(m[d.worktreeId] ?? []), d];
    return m;
  }, [sessionMap, subagentDrafts]);
  /** Lookup map for session existence by id (used e.g. for checking supersededBy validity). */
  const sessionById = useMemo(
    () => new Map<string, Session>(sessions.map((s) => [s.id, s])),
    [sessions],
  );
  const worktreeById = useMemo(() => new Map(worktrees.map((w) => [w.id, w])), [worktrees]);
  /**
   * Direct *agent* sessions grouped by projectId.
   *
   * Agents only — the sidebar lists agents, never terminals. The terminal dock
   * auto-creates a shell for the project scope (TabsStrip), which lands in
   * project.directSessions; without this filter it surfaces as a bogus
   * top-level "Terminal 1" row. The worktree path already filters terminals
   * out (see worktreeIsInactive / worktreeRolledUpStatus).
   */
  const directSessionMap = useMemo(() => {
    const m: Record<string, Session[]> = {};
    for (const s of sessions) {
      // Skip drafts (state === "drafting") — they render as their own Tier 1
      // draft rows appended after this list, not as regular direct rows.
      // Skip superseded sessions (supersededBy != null) — reachable via 'Previous sessions'.
      if (
        s.worktreeId === null &&
        s.projectId &&
        s.type === "agent" &&
        s.state !== "drafting" &&
        !isSupersededSession(s, sessionById)
      ) {
        (m[s.projectId] ??= []).push(s);
      }
    }
    // By `sortOrder` then id, the same key the worktree tree uses: pinning must
    // never move an item inside its project (a pin never changes an item's
    // position inside its project); the Pinned section is where pins surface.
    for (const id of Object.keys(m)) {
      m[id]!.sort((a, b) => {
        const d = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
        if (d !== 0) return d;
        return a.id < b.id ? -1 : 1;
      });
    }
    return m;
  }, [sessions, sessionById]);
  /** Project lookup for the project-name subheader on pinned rows. */
  const projectById = useMemo(() => {
    const m: Record<string, Project> = {};
    for (const p of projects) m[p.id] = p;
    return m;
  }, [projects]);
  /** Ids of hidden projects — their rows + all their worktrees are filtered out
   *  of the sidebar everywhere (projects list AND pinned section). */
  const hiddenProjectIds = useMemo(
    () => new Set(projects.filter((p) => p.hidden).map((p) => p.id)),
    [projects],
  );
  /** Visible (non-hidden) projects — the only ones rendered in the tree. */
  const visibleProjects = useMemo(
    () => projects.filter((p) => !p.hidden),
    [projects],
  );
  /**
   * Pinned worktrees in display order: ISO timestamp DESC (newest pinned first).
   * Filter out anything no longer present on the server (defense-in-depth — the
   * server-side delete naturally removes pinned worktrees, but a stale id from
   * an in-flight event shouldn't crash render) and any worktree of a hidden project.
   */
  const pinnedWorktrees = useMemo(
    () =>
      worktrees
        .filter((w) => w.pinnedAt != null && w.hiddenAt == null && !hiddenProjectIds.has(w.projectId))
        .slice()
        .sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "")),
    [worktrees, hiddenProjectIds],
  );
  /** Pinned agent sessions (direct, worktree or Vibe chat), newest pin first. */
  const pinnedSessions = useMemo(
    () =>
      sessions
        // Agents only — same reasoning as directSessionMap above.
        .filter(
          (s) =>
            s.type === "agent" &&
            s.pinnedAt != null &&
            (s.vibeId ? true : s.projectId != null && !hiddenProjectIds.has(s.projectId)) &&
            !isSupersededSession(s, sessionById),
        )
        .slice()
        .sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "")),
    [sessions, hiddenProjectIds, sessionById],
  );

  /** Pinned worktrees and agents in one drag order. A pin not yet in the saved order goes FIRST (newest
   *  `pinnedAt` first); once dragged, the saved order wins. `sortOrders["pinned-all"]` is daemon-synced. */
  const orderedPinnedItems = useMemo<PinnedItem[]>(() => {
    const items: PinnedItem[] = [
      ...pinnedWorktrees.map((w) => ({ id: w.id, kind: "worktree" as const, data: w })),
      ...pinnedSessions.map((s) => ({ id: s.id, kind: "session" as const, data: s })),
    ];
    items.sort((a, b) => (b.data.pinnedAt ?? "").localeCompare(a.data.pinnedAt ?? ""));
    const order = applyLocalSortOrder(sortOrders["pinned-all"], items.map((x) => x.id), { unlistedFirst: true });
    const byId = new Map(items.map((x) => [x.id, x]));
    return order.map((id) => byId.get(id)!).filter(Boolean);
  }, [pinnedWorktrees, pinnedSessions, sortOrders]);

  /** Projects reorder scope — daemon-synced through the `projects` ordered
   *  list (`useServerSync.ts`; local-only against an old daemon): no
   *  `Project.sortOrder` field exists. A unified top-level scope that mixes projects and global drafts
   *  (`TopLevelSidebarItem`), ordered by `sortOrders["projects"]`. New global
   *  drafts not yet persisted in that order float to the top (ordered by their
   *  server `sortOrder`) so a freshly created draft is immediately visible. */
  const orderedTopLevelItems = useMemo<TopLevelSidebarItem[]>(() => {
    const globalDrafts = sessions
      .filter((s) => s.projectId === null && s.state === "drafting")
      .slice()
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    const items: TopLevelSidebarItem[] = [
      ...visibleProjects.map((p) => ({ kind: "project" as const, data: p, id: p.id })),
      ...globalDrafts.map((s) => ({ kind: "global_draft" as const, data: s, id: s.id })),
    ];
    const stored = sortOrders["projects"] ?? [];
    const knownIds = stored.filter((id) => items.some((x) => x.id === id));
    const knownSet = new Set(knownIds);
    const knownItems = knownIds
      .map((id) => items.find((x) => x.id === id)!)
      .filter(Boolean);
    const newDrafts = items.filter(
      (x) => x.kind === "global_draft" && !knownSet.has(x.id),
    );
    const rest = items.filter((x) => !knownSet.has(x.id) && x.kind !== "global_draft");
    return [...newDrafts, ...knownItems, ...rest];
  }, [visibleProjects, sessions, sortOrders]);

  /** Draft sessions (state === "drafting") under a given project, partitioned
   *  into direct drafts (entryPoint === "direct" without a worktree, OR a worktree-less "tab"
   *  draft — item 4's project-workspace draft tabs — merged into the direct
   *  session list) and worktree drafts (any other entry point, merged into
   *  the worktree list). A worktree-scope "tab" draft (has a `worktreeId`)
   *  stays excluded, same as before — it's the worktree TabsStrip's own tab,
   *  not a sidebar row. Both direct/worktree buckets render as Tier 1 draft
   *  rows inside their merged sortable scope, so a draft can be dragged among
   *  its non-draft siblings. */
  const draftsByProject = useMemo(() => {
    const m: Record<string, { direct: Session[]; worktree: Session[] }> = {};
    for (const s of sessions) {
      if (s.state !== "drafting" || !s.projectId) continue;
      const entryPoint = s.draftConfig?.entryPoint;
      if (entryPoint === "tab") {
        if (s.worktreeId != null) continue; // worktree-scope tab draft — not a sidebar row
        (m[s.projectId] ??= { direct: [], worktree: [] }).direct.push(s);
        continue;
      }
      const bucket = isDirectDraft(s) ? "direct" : "worktree";
      (m[s.projectId] ??= { direct: [], worktree: [] })[bucket].push(s);
    }
    for (const d of subagentDrafts) {
      if (d.projectId && !d.worktreeId) (m[d.projectId] ??= { direct: [], worktree: [] }).direct.push(d);
    }
    return m;
  }, [sessions, subagentDrafts]);

  return {
    projects,
    worktrees,
    sessions,
    sortOrders,
    wtActivity,
    worktreeMap,
    hiddenWorktreeMap,
    sessionMap,
    agentsByWorktree,
    subagentDrafts,
    sessionById,
    worktreeById,
    directSessionMap,
    projectById,
    visibleProjects,
    orderedPinnedItems,
    orderedTopLevelItems,
    draftsByProject,
  };
}
