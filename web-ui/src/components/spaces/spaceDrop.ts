/** Everything that can be dropped onto a space (or a "new space" spot), and dragging a member out or along. */
import type { ApiInstance } from "@/api";
import type { NewSpaceMember, SpaceMember } from "@/api/types";
import { registerDropHandler, type DragSource, type DropModifiers, type DropTarget } from "@/components/dnd/types";
import { openAppDialog } from "@/lib/appDialogs";
import { openBase } from "@/lib/baseRoutes";
import { coveringMember, spaceDropFor } from "@/lib/spaceMembership";
import { showToast } from "@/lib/toast";
import { addAgentsToSpace, addToSpace, createSpace, removeFromSpace, showTabInSpace, spaceRef } from "./spaceActions";
import {
  agentName,
  getSessions,
  getSpaceById,
  memberName,
  placeName,
  plural,
  providingMember,
  ruleAgentIds,
  worktreeName,
} from "./spaceData";

/** The space a drop target stands for: an id, null for "new space", undefined when it is neither. */
export function targetSpaceId(target: DropTarget): string | null | undefined {
  if (target.kind === "space") return target.spaceId;
  if (target.kind === "new-space") return null;
  if (target.kind === "row" && target.row.kind === "rail-tile" && target.row.tile === "space") return target.row.id;
  return undefined;
}

const memberOf = (spaceId: string, memberId: string): SpaceMember | undefined =>
  getSpaceById(spaceId)?.members.find((m) => m.id === memberId);

/** A dragged space member behaves like the agent, worktree or folder it stands for. */
function asSource(source: DragSource): DragSource {
  if (source.kind !== "space-member") return source;
  const m = memberOf(source.spaceId, source.memberId);
  return m?.kind === "session" && m.sessionId ? { kind: "session", sessionId: m.sessionId } : source;
}

export interface SpaceDropPlan {
  label: string;
  ok: boolean;
  run: (api: ApiInstance) => void;
}

/** `list` prefix of the dashboard's member rows. */
export const DASHBOARD_LIST = "space-dash:";

const refuse = (label: string): SpaceDropPlan => ({ label, ok: false, run: () => {} });

async function createFrom(api: ApiInstance, name: string, fill: (spaceId: string) => void): Promise<void> {
  try {
    const space = await createSpace(api, { name });
    fill(space.id);
    openBase(spaceRef(space.id));
    openAppDialog({ kind: "space-name", spaceId: space.id });
  } catch {
    showToast("Couldn't create the space.");
  }
}

/** What dropping `raw` on space `spaceId` (null = a new one) says and does. */
export function planSpaceDrop(raw: DragSource, spaceId: string | null, mods: DropModifiers): SpaceDropPlan {
  const space = spaceId ? getSpaceById(spaceId) : undefined;
  if (spaceId && !space) return refuse("This space is gone.");
  const source = asSource(raw);
  const to = space?.name ?? "a new space";
  const sessions = getSessions();
  const drop = spaceDropFor(source, sessions, mods);

  if (drop.kind === "refused") {
    if (drop.reason === "project") {
      return refuse("A whole project can't join a space: drag its worktrees, folders or agents instead.");
    }
    if (source.kind === "tab") return refuse("This tab belongs to its place; it can't join a space.");
    return refuse("This can't join a space.");
  }

  if (drop.kind === "layout") {
    if (source.kind !== "tab") return refuse("This can't join a space.");
    const tab = source.tab;
    const terminal = tab.kind === "terminal" ? sessions.find((s) => s.id === tab.sessionId) : undefined;
    const name = terminal ? "this terminal" : "path" in tab && typeof tab.path === "string" ? tab.path.split("/").pop()! : "this tab";
    const label = terminal
      ? `Show ${name} in ${to}. It keeps running in ${placeName(terminal.worktreeId ? "worktree" : "project", terminal.worktreeId ?? terminal.projectId ?? undefined, terminal.dir ?? "")}.`
      : `Open ${name} in ${to}'s tabs`;
    return {
      label,
      ok: true,
      run: (api) => {
        if (spaceId) showTabInSpace(spaceId, tab);
        else void createFrom(api, name, (id) => showTabInSpace(id, tab));
      },
    };
  }

  // ⌥ on a worktree or folder: today's agents only, without the rule.
  const justNow = mods.alt && (source.kind === "worktree" || source.kind === "folder");
  if (justNow) {
    const ids = drop.members.flatMap((m) => m.sessionId ?? []);
    const from = source.kind === "worktree" ? worktreeName(source.worktreeId) : placeName(source.baseKind, source.baseId, source.dir);
    if (!ids.length) return refuse(`${from} has no agents yet`);
    return {
      label: `Add ${from}'s ${plural(ids.length, "agent")} to ${to}, not new ones`,
      ok: true,
      run: (api) => {
        if (spaceId) void addAgentsToSpace(api, spaceId, ids, from);
        else openAppDialog({ kind: "space-name", members: drop.members });
      },
    };
  }

  const member = drop.members[0];
  if (!member) return refuse("This can't join a space.");
  const x = memberName(member);
  const held = space ? coveringMember(space, member, sessions) : null;
  if (held) {
    const by = held.kind !== "session" && memberName(held) !== x ? ` (${memberName(held)} is)` : "";
    return refuse(`${x} is already in ${to}${by}.`);
  }
  return {
    label: dropLabel(source, member, x, to),
    ok: true,
    run: (api) => {
      if (spaceId) void addToSpace(api, spaceId, member);
      else openAppDialog({ kind: "space-name", members: [member] });
    },
  };
}

function dropLabel(source: DragSource, member: NewSpaceMember, x: string, to: string): string {
  if (member.kind === "session") {
    const wt = getSessions().find((s) => s.id === member.sessionId)?.worktreeId;
    const n = wt ? ruleAgentIds({ kind: "worktree", baseKind: "worktree", baseId: wt }).length : 0;
    return `Add ${x} to ${to}${n > 1 ? `\n⇧ whole worktree: ${plural(n, "agent")}, and new ones` : ""}`;
  }
  const n = ruleAgentIds(member).length;
  // ⇧ on an agent: the whole worktree it runs in.
  if (source.kind !== "worktree" && source.kind !== "folder") {
    return `Add worktree ${x} to ${to}: ${plural(n, "agent")}, and new ones`;
  }
  return (
    `Add ${member.kind} ${x} to ${to}: ${n ? plural(n, "agent") : "no agents yet"}, and new ones` +
    (member.kind === "folder" ? " (subfolders too)" : "") +
    (n ? `\n⌥ just these ${plural(n, "agent")}` : "")
  );
}

/** Move the member behind `memberId` before or after the one behind `overId`. Null when nothing changes. */
export function reorderedIds(spaceId: string, memberId: string, overId: string, zone: "before" | "after" | "inside"): string[] | null {
  const space = getSpaceById(spaceId);
  if (!space) return null;
  const rowOf = (id: string) => {
    const m = space.members.find((x) => x.id === id);
    return m && (m.id.startsWith("rule:") ? providingMember(space, m.sessionId ?? "") : m);
  };
  const moved = rowOf(memberId);
  const over = rowOf(overId);
  if (!moved || !over || moved.id === over.id) return null;
  const before = space.members.filter((m) => !m.id.startsWith("rule:")).sort((a, b) => a.position - b.position).map((m) => m.id);
  const ids = before.filter((id) => id !== moved.id);
  ids.splice(ids.indexOf(over.id) + (zone === "before" ? 0 : 1), 0, moved.id);
  return ids.join() === before.join() ? null : ids;
}

const isMemberReorder = (s: DragSource, t: DropTarget) =>
  s.kind === "space-member" && t.kind === "row" && t.row.kind === "space-member" && t.row.spaceId === s.spaceId;

/** Register all space drop rules; returns the unregister. */
export function registerSpaceDrops(api: ApiInstance): () => void {
  const offs = [
    registerDropHandler(
      // Reordering the rail's space tiles is the sidebar's.
      (s, t) => targetSpaceId(t) !== undefined && !(s.kind === "rail-tile" && s.tile === "space"),
      {
        label: (s, t, mods) => planSpaceDrop(s, targetSpaceId(t)!, mods).label,
        canDrop: (s, t, mods) => planSpaceDrop(s, targetSpaceId(t)!, mods).ok,
        onDrop: (s, t, mods) => planSpaceDrop(s, targetSpaceId(t)!, mods).run(api),
      },
    ),
    registerDropHandler(
      // A sidebar member row dragged onto the main area. The dashboard's own rows sit inside it, so they only reorder.
      (s, t) =>
        s.kind === "space-member" &&
        !s.list?.startsWith(DASHBOARD_LIST) &&
        (t.kind === "main-area" || t.kind === "pane" || t.kind === "strip"),
      {
        label: (s) => {
          if (s.kind !== "space-member") return "";
          const space = getSpaceById(s.spaceId);
          const m = memberOf(s.spaceId, s.memberId);
          if (!space || !m) return "";
          if (m.id.startsWith("rule:")) {
            const rule = providingMember(space, m.sessionId ?? "");
            return `Joined with ${rule ? memberName(rule) : "its worktree"}: remove that to remove it`;
          }
          return `Remove ${m.kind === "session" ? agentName(m.sessionId ?? "") : memberName(m)} from ${space.name}`;
        },
        canDrop: (s) => s.kind === "space-member" && !!memberOf(s.spaceId, s.memberId) && !s.memberId.startsWith("rule:"),
        onDrop: (s) => {
          if (s.kind !== "space-member") return;
          const m = memberOf(s.spaceId, s.memberId);
          if (m) void removeFromSpace(api, s.spaceId, m);
        },
      },
    ),
    registerDropHandler(isMemberReorder, {
      label: () => "",
      canDrop: (s, t) =>
        t.kind === "row" &&
        t.zone !== "inside" &&
        s.kind === "space-member" &&
        t.row.kind === "space-member" &&
        reorderedIds(s.spaceId, s.memberId, t.row.memberId, t.zone) !== null,
      onDrop: (s, t) => {
        if (s.kind !== "space-member" || t.kind !== "row" || t.row.kind !== "space-member") return;
        const ids = reorderedIds(s.spaceId, s.memberId, t.row.memberId, t.zone);
        if (ids) void api.reorderSpaceMembers(s.spaceId, { ids }).catch(() => showToast("Couldn't reorder the space."));
      },
    }),
  ];
  return () => offs.forEach((off) => off());
}
