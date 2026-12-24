/**
 * The actions on one agent ("⋮" under the Agent caption), shared by every agent menu (top bar, sidebar row,
 * tab). The hook only describes and runs them; the menu that shows them owns any dialog or submenu
 * (`terminate` → `TerminateAgentDialog`, `report`/`report-vibe`/`space` → a second menu level).
 */
import { useMemo } from "react";
import type { ApiInstance } from "@/api";
import type { Session, Space } from "@/api/types";
import { computeNewSortOrder, useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { useSpacesStore } from "@/store/spacesStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { openNewSubagent } from "@/lib/baseRoutes";
import { parseBasePath } from "@/lib/baseRoutes";
import { sessionLabel } from "@/lib/sessionLabel";
import { canRemoveMember, ruleCovers } from "@/lib/spaceMembership";
import { placeKey } from "@/lib/sidebarTree";
import { ancestorIds, compareTabOrder, isTabVisibleAgent, resolveSupersededChain } from "@/lib/sessionVisibility";
import { showToast } from "@/lib/toast";

export type AgentActionSubmenu = "report" | "report-vibe" | "space";

export interface AgentAction {
  key: string;
  label: string;
  /** Muted text at the row's right end. */
  hint?: string;
  disabled?: boolean;
  danger?: boolean;
  dividerBefore?: boolean;
  /** Opens a second menu level instead of running. */
  submenu?: AgentActionSubmenu;
  /** `terminate` asks first: the menu renders `TerminateAgentDialog`. */
  confirm?: "terminate";
  run?: () => void;
}

export interface AgentActions {
  actions: AgentAction[];
  /** Agents this one may report to (same checkout, never itself or its own subtree). */
  reportTargets: Session[];
  /** Vibe chats this one may report to. */
  vibeTargets: Session[];
  reportTo: (parentId: string) => void;
  /** Direct subagents, for the terminate dialog's copy. */
  subagentCount: number;
}

function fail(fallback: string) {
  return (err: unknown) => showToast(apiErrorText(err, fallback));
}

function sameCheckout(a: Session, b: Session): boolean {
  return a.worktreeId === b.worktreeId && a.projectId === b.projectId;
}

/** Live (non-superseded) direct subagents of `session`, including ones still pointing at a predecessor. */
export function liveSubagents(session: Session, all: Session[]): Session[] {
  const ids = ancestorIds(session, all);
  return all.filter((s) => s.id !== session.id && !!s.parentSessionId && ids.has(s.parentSessionId) && !s.supersededBy);
}

/** True when `id` is `session` or somewhere below it (reporting to it would make a loop). */
function inSubtree(id: string, session: Session, all: Session[], seen = new Set<string>()): boolean {
  if (id === session.id) return true;
  seen.add(session.id);
  return liveSubagents(session, all).some((c) => !seen.has(c.id) && inSubtree(id, c, all, seen));
}

/**
 * The `sortOrder` that moves an agent one step among those of the same place and parent (the link never
 * changes), or null when the step would do nothing. The one rule behind "Move up/down" and ⌥↑/↓.
 */
export function planAgentMove(sessions: Session[], id: string, delta: -1 | 1): number | null {
  const a = sessions.find((s) => s.id === id);
  if (!a) return null;
  // A checkout or folder list draws its main agent first, so it neither moves nor gets passed.
  const pinnedFirst = !!(a.worktreeId || a.dir);
  if (pinnedFirst && a.isMain) return null;
  const parentOf = (s: Session) => (s.parentSessionId ? resolveSupersededChain(s.parentSessionId, sessions) : null);
  const siblings = sessions
    .filter((s) => isTabVisibleAgent(s) && !s.archivedAt && placeKey(s) === placeKey(a) && parentOf(s) === parentOf(a))
    .sort((x, y) => (pinnedFirst && !!x.isMain !== !!y.isMain ? (x.isMain ? -1 : 1) : compareTabOrder(x, y)));
  const at = siblings.findIndex((s) => s.id === id);
  const rest = siblings.filter((s) => s.id !== id);
  const to = at + delta;
  if (at < 0 || to < 0 || to > rest.length) return null;
  if (pinnedFirst && delta < 0 && rest[to]?.isMain) return null;
  // The main agent's number says nothing about where it is drawn, so it is no lower bound.
  const before = pinnedFirst && rest[to - 1]?.isMain ? undefined : rest[to - 1];
  return computeNewSortOrder(before?.sortOrder, rest[to]?.sortOrder);
}

/** Show the new order at once; put the old one back (and reject) when the daemon refuses. */
export function reorderAgent(api: ApiInstance, session: Session, sortOrder: number): Promise<unknown> {
  const before = session.sortOrder;
  const patch = (v: number | undefined) => useServerStore.getState().applySessionUpdated(session.id, { sortOrder: v });
  patch(sortOrder);
  return api.reorderSession(session.id, sortOrder).catch((err) => {
    patch(before);
    throw err;
  });
}

export function moveAgent(api: ApiInstance, sessions: Session[], id: string, delta: -1 | 1): void {
  const session = sessions.find((s) => s.id === id);
  const sortOrder = planAgentMove(sessions, id, delta);
  if (!session || sortOrder === null) return;
  void reorderAgent(api, session, sortOrder).catch(fail("Couldn't move the agent."));
}

/** Membership rows of the space on screen: an explicit member, or the rule that pulled the agent in. */
function spaceRows(session: Session, space: Space, api: ApiInstance, baseName: (id: string) => string): AgentAction[] {
  const direct = space.members.find((m) => m.kind === "session" && m.sessionId === session.id && canRemoveMember(m, space.members, session));
  if (direct) {
    return [
      {
        key: "space-remove",
        label: `Remove from ${space.name}`,
        run: () => void api.removeSpaceMember(space.id, direct.id).catch(fail("Couldn't remove it from the space.")),
      },
    ];
  }
  const rule = space.members.find((m) => ruleCovers(m, session));
  if (!rule) return [];
  const name = rule.kind === "folder" ? rule.dir || baseName(rule.baseId ?? "") : `worktree ${baseName(rule.baseId ?? "")}`;
  return [{ key: "space-rule", label: `Joined with ${name}`, hint: "remove that to remove it", disabled: true }];
}

/** Pin/unpin an agent: the one label and call every agent menu uses. */
export function agentPinAction(api: ApiInstance, session: Session): { label: string; run: () => void } {
  const pinned = session.pinnedAt != null;
  return {
    label: pinned ? "Unpin" : "Pin to top",
    run: () =>
      void api
        .pinSession(session.id, !pinned)
        .then(() => showToast(pinned ? "Unpinned." : "Pinned to the top of the sidebar."))
        .catch(fail(pinned ? "Couldn't unpin the agent." : "Couldn't pin the agent.")),
  };
}

export function useAgentActions(
  api: ApiInstance,
  session: Session | null,
  /** How this surface opens another agent (same-place switch or navigation). */
  onOpen: (target: Session) => void,
): AgentActions {
  const live = useWorkspaceStore((s) => (session ? s.sessionStates[session.id] : undefined));
  const sessions = useServerStore((s) => s.sessions);
  const worktrees = useServerStore((s) => s.worktrees);
  const projects = useServerStore((s) => s.projects);
  const spaces = useSpacesStore((s) => s.spaces);

  return useMemo<AgentActions>(() => {
    const none = { actions: [], reportTargets: [], vibeTargets: [], reportTo: () => {}, subagentCount: 0 };
    if (!session || session.type !== "agent") return none;

    const parentId = session.parentSessionId ? resolveSupersededChain(session.parentSessionId, sessions) : null;
    const parent = parentId ? sessions.find((s) => s.id === parentId) : undefined;
    const candidates = sessions.filter(
      (t) => isTabVisibleAgent(t) && !t.supersededBy && !t.archivedAt && t.id !== parentId && !inSubtree(t.id, session, sessions),
    );
    const reportTargets = candidates.filter((t) => !t.vibeId && sameCheckout(t, session));
    const vibeTargets = candidates.filter((t) => !!t.vibeId);

    const reportTo = (id: string) =>
      void api.patchSessionParent(session.id, { parentSessionId: id }).catch(fail("Couldn't change who it reports to."));

    const actions: AgentAction[] = [
      {
        key: "new-subagent",
        label: "New subagent…",
        run: () => openNewSubagent(session.id),
      },
    ];
    if (reportTargets.length > 0) {
      actions.push({ key: "report", label: parent ? "Report to another agent…" : "Report to…", submenu: "report" });
    }
    if (vibeTargets.length > 0) {
      actions.push({ key: "report-vibe", label: "Report to a Vibe chat…", submenu: "report-vibe" });
    }

    // Offered when the agent shares its place and parent with another; each direction only when it moves.
    const up = planAgentMove(sessions, session.id, -1) !== null;
    const down = planAgentMove(sessions, session.id, 1) !== null;
    if (up || down) {
      const move = (delta: -1 | 1) => moveAgent(api, sessions, session.id, delta);
      actions.push(
        { key: "move-up", label: "Move up", hint: "⌥↑", disabled: !up, run: () => move(-1) },
        { key: "move-down", label: "Move down", hint: "⌥↓", disabled: !down, run: () => move(1) },
      );
    }

    if (parent) {
      actions.push(
        {
          key: "open-parent",
          label: `Open ${sessionLabel(parent)}`,
          run: () => onOpen(parent),
        },
        {
          key: "stop-reporting",
          label: "Stop reporting",
          run: () => void api.delinkSession(session.id).catch(fail("Couldn't stop reporting.")),
        },
      );
    }

    actions.push({ key: "add-to-space", label: "Add to space…", submenu: "space" });
    const base = typeof window === "undefined" ? null : parseBasePath(window.location.pathname);
    const space = base?.kind === "space" ? spaces.find((s) => s.id === base.id) : undefined;
    if (space) {
      const baseName = (id: string) =>
        worktrees.find((w) => w.id === id)?.name ?? projects.find((p) => p.id === id)?.name ?? "a place";
      actions.push(...spaceRows(session, space, api, baseName));
    }

    actions.push({ key: "pin", ...agentPinAction(api, session) });

    const name = sessionLabel(session);
    const done = (live ?? session.state) === "done";
    actions.push({
      key: "done",
      label: done ? "Mark as not done" : "Mark as done",
      run: () =>
        void (done
          ? api.undoneSession(session.id).then(() => showToast(`${name} resumed: it's live again.`))
          : api
              .markSessionDone(session.id)
              .then(() =>
                showToast(
                  `${name} marked done and stopped. Mark it not done, or send it a message, to resume it.${
                    // Vibe chats are not under Projects, so that hint doesn't apply.
                    session.vibeId ? "" : " Projects ⋯ › Hide done hides done agents."
                  }`,
                ),
              )
        ).catch(fail(done ? "Couldn't resume the agent." : "Couldn't mark the agent done.")),
    });
    actions.push({ key: "terminate", label: "Terminate agent…", danger: true, dividerBefore: true, confirm: "terminate" });

    return { actions, reportTargets, vibeTargets, reportTo, subagentCount: liveSubagents(session, sessions).length };
  }, [api, session, live, onOpen, sessions, worktrees, projects, spaces]);
}
