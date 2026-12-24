/** Sidebar and rail reordering, re-parenting: the drop rules, ⌥↑/↓ and "Move up/down" all go through here. */
import { useEffect, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { Project, Session, Worktree } from "@/api/types";
import { registerDropHandler, type DragSource, type DropTarget } from "@/components/dnd/types";
import { useServerStore } from "@/hooks/useServerStore";
import {
  clearOrderedListWrite,
  isOrderedScopeUnsupported,
  isScopeUnsupportedError,
  markOrderedListWrite,
  markOrderedScopeUnsupported,
  warnOrderedSyncFailure,
} from "@/hooks/useServerSync";
import { moveAgent, reorderAgent } from "@/hooks/useAgentActions";
import { computeNewSortOrder, useWorkspaceStore } from "@/hooks/useStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { mergeDisplayedOrder } from "@/lib/mergeDisplayedOrder";
import { sessionLabel } from "@/lib/sessionLabel";
import { canReorderAgent, isSelfOrBelow, moveId, orderBaseRows, permuteSortOrders, placeKey, planAgentDrop, visibleFolders } from "@/lib/sidebarTree";
import { showToast } from "@/lib/toast";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";

export interface SidebarDndData {
  api: ApiInstance;
  sessions: Session[];
  /** Every project (hidden included): stored ids matching one are kept. */
  projects: Project[];
  worktrees: Worktree[];
  /** Ids as displayed, per reorderable list. */
  pinnedIds: string[];
  topIds: string[];
  spaceIds: string[];
  /** A project's full worktree + worktree-draft order (no filters): the daemon renumbers from it. */
  projectItems: (projectId: string) => { id: string; sortOrder?: number; kind: "worktree" | "draft" }[];
  parentOf: (s: Session) => string | null;
}

type Zone = "before" | "after" | "inside";

/** The id a source has inside its list. */
function itemId(s: DragSource): string | null {
  switch (s.kind) {
    case "session":
      return s.sessionId;
    case "worktree":
      return s.worktreeId;
    case "project":
      return s.projectId;
    case "folder":
      return `d:${s.dir}`;
    case "rail-tile":
      return s.id;
    default:
      return null;
  }
}

const SIDEBAR_LIST = /^(sb|rail):/;

/** Persist a daemon-synced ordered list, keeping ids this client does not show. */
function putOrderedList(api: ApiInstance, scope: "projects" | "spaces" | "pinned-all", merged: string[]) {
  useWorkspaceStore.getState().setSortOrder(scope, merged);
  if (scope !== "pinned-all" && isOrderedScopeUnsupported(scope)) return;
  const write = api.setOrderedList(scope, merged).catch((err) => {
    if (!isScopeUnsupportedError(err)) warnOrderedSyncFailure(scope, err);
    else if (scope !== "pinned-all") markOrderedScopeUnsupported(scope);
  });
  markOrderedListWrite(write, scope);
  void write.finally(() => clearOrderedListWrite(write, scope));
}

/** Reorder one base's list: every worktree, worktree draft and folder row trades places together. */
function reorderBase(
  d: SidebarDndData,
  baseKind: "project" | "worktree",
  baseId: string,
  moved: string,
  over: string,
  zone: "before" | "after",
) {
  const folders = useFoldersStore.getState().byBase[folderListKey(baseKind, baseId)];
  const listed = visibleFolders(folders);
  const items = baseKind === "project" ? d.projectItems(baseId) : [];
  const rows = orderBaseRows<{ id: string; sortOrder: number | null; key: string }>([
    ...items.map((i) => ({ id: i.id, sortOrder: i.sortOrder ?? 0, key: `${i.kind === "worktree" ? "w" : "s"}:${i.id}` })),
    ...listed.map((f) => ({ id: `d:${f.dir}`, sortOrder: f.sortOrder, key: `d:${f.dir}` })),
  ]);
  const ids = rows.map((r) => r.id);
  const next = moveId(ids, moved, over, zone);
  if (next.every((id, i) => id === ids[i])) return;

  const values = listed.length ? permuteSortOrders(rows.map((r) => r.sortOrder)) : next.map((_, i) => i);
  const orderById = new Map(next.map((id, i) => [id, values[i]!]));

  const before = { worktrees: new Map<string, Worktree>(), sessions: new Map<string, number | undefined>() };
  for (const item of items) {
    const sortOrder = orderById.get(item.id)!;
    if (item.sortOrder === sortOrder) continue;
    const store = useServerStore.getState();
    if (item.kind === "worktree") {
      const w = d.worktrees.find((x) => x.id === item.id)!;
      before.worktrees.set(item.id, w);
      store.applyWorktreeUpdated({ ...w, sortOrder });
    } else {
      before.sessions.set(item.id, item.sortOrder);
      store.applySessionUpdated(item.id, { sortOrder });
    }
  }
  const setFolders = useFoldersStore.getState().setFolders;
  if (folders && listed.length) {
    setFolders(
      baseKind,
      baseId,
      folders.map((f) => {
        const sortOrder = orderById.get(`d:${f.dir}`);
        return sortOrder !== undefined ? { ...f, sortOrder } : f;
      }),
    );
  }
  const keys = next.map((id) => rows.find((r) => r.id === id)!.key);
  const write =
    baseKind === "worktree"
      ? d.api.putWorktreeBaseOrder(baseId, { keys })
      : listed.length
        ? d.api.putProjectBaseOrder(baseId, { keys })
        : d.api.setWorktreeOrder(baseId, next);
  void write.catch((err) => {
    const store = useServerStore.getState();
    before.worktrees.forEach((w) => store.applyWorktreeUpdated(w));
    before.sessions.forEach((sortOrder, id) => store.applySessionUpdated(id, { sortOrder }));
    if (folders) setFolders(baseKind, baseId, folders);
    showToast(apiErrorText(err, "Couldn't reorder."));
  });
}

/** Drop onto an agent row: re-parent and/or reorder. */
function dropAgent(d: SidebarDndData, a: Session, t: Session, zone: Zone) {
  const plan = planAgentDrop(a, t, zone, d.sessions, d.parentOf);
  if (!plan) return;
  const name = sessionLabel(a);
  const named = (id: string | null) => {
    const s = d.sessions.find((x) => x.id === id);
    return s ? sessionLabel(s) : "";
  };
  if (plan.ref) {
    const parent = plan.parentId === undefined ? d.parentOf(a) : plan.parentId;
    const siblings = d.sessions
      .filter((s) => s.type === "agent" && !s.supersededBy && s.id !== a.id && placeKey(s) === placeKey(a) && d.parentOf(s) === parent)
      .sort((x, y) => (x.sortOrder ?? 0) - (y.sortOrder ?? 0) || (x.id < y.id ? -1 : 1));
    // A target with another parent still positions the move: fall back to its own order.
    const all = siblings.some((s) => s.id === plan.ref!.id) ? siblings : [...siblings, t].sort((x, y) => (x.sortOrder ?? 0) - (y.sortOrder ?? 0));
    const at = all.findIndex((s) => s.id === plan.ref!.id) + (plan.ref.pos === "after" ? 1 : 0);
    void reorderAgent(d.api, a, computeNewSortOrder(all[at - 1]?.sortOrder, all[at]?.sortOrder)).catch(() => {});
  }
  if (plan.parentId === undefined) return;
  const was = d.parentOf(a);
  const store = useServerStore.getState();
  store.applySessionUpdated(a.id, { parentSessionId: plan.parentId ?? undefined });
  const call = plan.parentId
    ? d.api.patchSessionParent(a.id, { parentSessionId: plan.parentId })
    : d.api.delinkSession(a.id);
  void call.then(
    () =>
      showToast(
        plan.parentId
          ? `${name} now reports to ${named(plan.parentId)}${was ? ` (was ${named(was)})` : ""}. When it needs you, ${named(plan.parentId)} gets a notice. It stays where it is.`
          : `${name} no longer reports to ${named(was)}.`,
      ),
    (err) => {
      store.applySessionUpdated(a.id, { parentSessionId: a.parentSessionId });
      showToast(apiErrorText(err, `Couldn't change who ${name} reports to.`));
    },
  );
}

/** Apply one drop of a sidebar item onto a sidebar row. */
export function applySidebarDrop(d: SidebarDndData, source: DragSource, row: DragSource, zone: Zone): void {
  const moved = itemId(source);
  const over = itemId(row);
  const list = row.list ?? "";
  if (!moved || !over) return;

  if (list === "sb:agents" && source.kind === "session" && row.kind === "session") {
    const a = d.sessions.find((s) => s.id === moved);
    const t = d.sessions.find((s) => s.id === over);
    if (a && t) dropAgent(d, a, t, zone);
    return;
  }
  if (zone === "inside") return;

  if (list === "sb:pinned") {
    const next = moveId(d.pinnedIds, moved, over, zone);
    // Drop stored ids of deleted items; typed pin keys and ids not shown here keep their places.
    const known = new Set([...d.worktrees.map((w) => w.id), ...d.sessions.map((s) => s.id)]);
    const stored = (useWorkspaceStore.getState().sortOrders["pinned-all"] ?? []).filter(
      (id) => known.has(id) || /^(project|folder|vibe|space):/.test(id),
    );
    putOrderedList(d.api, "pinned-all", mergeDisplayedOrder(stored, next));
  } else if (list === "sb:projects" || list === "rail:project") {
    const next = moveId(d.topIds, moved, over, zone);
    const known = new Set([...d.projects.map((p) => p.id), ...d.sessions.map((s) => s.id)]);
    const stored = (useWorkspaceStore.getState().sortOrders.projects ?? []).filter((id) => known.has(id));
    putOrderedList(d.api, "projects", mergeDisplayedOrder(stored, next));
    const draft = d.sessions.find((s) => s.id === moved);
    if (!draft) return;
    const drafts = next.flatMap((id) => d.sessions.filter((s) => s.id === id));
    const at = drafts.indexOf(draft);
    void reorderAgent(d.api, draft, computeNewSortOrder(drafts[at - 1]?.sortOrder, drafts[at + 1]?.sortOrder)).catch(() => {});
  } else if (list === "sb:spaces" || list === "rail:space") {
    putOrderedList(d.api, "spaces", moveId(d.spaceIds, moved, over, zone));
  } else if (list.startsWith("sb:wt:")) {
    reorderBase(d, "project", list.slice("sb:wt:".length), moved, over, zone);
  } else if (list.startsWith("sb:folders:")) {
    reorderBase(d, "worktree", list.slice("sb:folders:".length), moved, over, zone);
  }
}

/** Both ends belong to the sidebar and may trade places. */
function sameGroup(source: DragSource, row: DragSource): boolean {
  if (source.kind === "space-member" || row.kind === "space-member") return false;
  const a = source.list ?? "";
  const b = row.list ?? "";
  if (!SIDEBAR_LIST.test(a) || !SIDEBAR_LIST.test(b)) return false;
  if (b === "sb:agents") return source.kind === "session";
  const same = (x: string) => x.replace("rail:project", "sb:projects").replace("rail:space", "sb:spaces");
  return same(a) === same(b);
}

export function useSidebarDnd(data: SidebarDndData) {
  const ref = useRef(data);
  ref.current = data;

  useEffect(() => {
    const row = (t: DropTarget) => (t.kind === "row" ? t : null);
    const agentPlan = (s: DragSource, t: DropTarget) => {
      const r = row(t);
      const d = ref.current;
      if (!r || r.row.kind !== "session" || s.kind !== "session" || r.row.list !== "sb:agents") return undefined;
      const overId = r.row.sessionId;
      const a = d.sessions.find((x) => x.id === s.sessionId);
      const target = d.sessions.find((x) => x.id === overId);
      return a && target ? { a, target, plan: planAgentDrop(a, target, r.zone, d.sessions, d.parentOf) } : null;
    };
    return registerDropHandler((s, t) => t.kind === "row" && sameGroup(s, t.row), {
      label: (s, t) => {
        if (t.kind === "row" && itemId(s) === itemId(t.row)) return "";
        const hit = agentPlan(s, t);
        if (hit === undefined) return "Move";
        if (!hit) return "";
        if (t.kind === "row" && t.zone === "inside") {
          if (!hit.plan) return `${sessionLabel(hit.a)} can't report to ${sessionLabel(hit.target)}`;
          return placeKey(hit.a) === placeKey(hit.target)
            ? `Make subagent of ${sessionLabel(hit.target)}`
            : `Report to ${sessionLabel(hit.target)}`;
        }
        if (t.kind === "row" && (!hit.plan || !canReorderAgent(hit.a, hit.target, t.zone))) return "";
        return "Move";
      },
      canDrop: (s, t) => {
        const hit = agentPlan(s, t);
        if (hit !== undefined) {
          return !!hit?.plan && t.kind === "row" && canReorderAgent(hit.a, hit.target, t.zone);
        }
        return t.kind === "row" && t.zone !== "inside" && itemId(s) !== itemId(t.row);
      },
      onDrop: (s, t) => {
        if (t.kind === "row") applySidebarDrop(ref.current, s, t.row, t.zone);
      },
      onRefusedDrop: (s, t) => {
        const hit = agentPlan(s, t);
        if (!hit || t.kind !== "row" || t.zone !== "inside" || hit.plan || hit.a.id === hit.target.id) return;
        const d = ref.current;
        const byId = new Map(d.sessions.map((x) => [x.id, x]));
        const up = (id: string) => {
          const x = byId.get(id);
          return x ? d.parentOf(x) : null;
        };
        if (isSelfOrBelow(hit.target.id, hit.a.id, up)) {
          showToast(`${sessionLabel(hit.a)} can't report to ${sessionLabel(hit.target)} — that would create a cycle.`);
        }
      },
    });
  }, []);

  /** The row next to `source` in its list, as rendered inside `root`. */
  const neighbour = (root: HTMLElement | null, source: DragSource, delta: -1 | 1): DragSource | null => {
    if (!root || !source.list) return null;
    const rows = [...root.querySelectorAll<HTMLElement>(`[data-sb-list="${CSS.escape(source.list)}"]`)]
      .filter((el) => !el.closest("[inert]"))
      .map((el) => JSON.parse(el.dataset.sbSource!) as DragSource);
    const at = rows.findIndex((r) => itemId(r) === itemId(source));
    return at < 0 ? null : (rows[at + delta] ?? null);
  };
  const move = (root: HTMLElement | null, source: DragSource, delta: -1 | 1) => {
    if (source.kind === "session" && source.list === "sb:agents") return moveAgent(ref.current.api, ref.current.sessions, source.sessionId, delta);
    const to = neighbour(root, source, delta);
    if (to) applySidebarDrop(ref.current, source, to, delta < 0 ? "before" : "after");
  };
  return { neighbour, move };
}
