/** Every change to a space the UI makes, with its toast. The stores are updated by the daemon's events. */
import type { ApiInstance } from "@/api";
import type { NewSpaceMember, Space, SpaceMember } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";
import { openAppDialog } from "@/lib/appDialogs";
import { openBase } from "@/lib/baseRoutes";
import { addTab, terminalTab, type BaseRef, type TabDescriptor } from "@/lib/baseLayout";
import { coveringMember } from "@/lib/spaceMembership";
import { showToast } from "@/lib/toast";
import { _watchBase, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useSpacesStore } from "@/store/spacesStore";
import { getSessions, getSpaceById, memberName, plural, providingMember, ruleAgentIds } from "./spaceData";

export const spaceRef = (id: string): BaseRef => ({ kind: "space", id, dir: "" });

const failed = (what: string) => () => showToast(`Couldn't ${what}. Check the connection and try again.`);

/** Add one member (agent, whole worktree or whole folder) and say what happened. */
export async function addToSpace(api: ApiInstance, spaceId: string, member: NewSpaceMember): Promise<void> {
  const space = getSpaceById(spaceId);
  if (!space) return;
  const x = memberName(member);
  const held = coveringMember(space, member, getSessions());
  if (held) {
    const by = held.kind !== "session" && memberName(held) !== x ? `, because ${memberName(held)} is` : "";
    showToast(`${x} is already in ${space.name}${by}.`);
    return;
  }
  try {
    const res = await api.addSpaceMember(spaceId, member);
    if (res.already) {
      showToast(`${x} is already in ${space.name}.`);
      return;
    }
    const gone = space.members.filter((m) => res.absorbed.includes(m.id)).map(memberName);
    const folded = gone.length
      ? ` It covers ${gone.join(", ")}, which ${gone.length > 1 ? "were members" : "was a member"}: now one entry.`
      : "";
    if (member.kind === "session") {
      showToast(`Added ${x} to ${space.name}. It keeps running where it is.`);
      return;
    }
    const what = member.kind === "worktree" ? "worktree" : "folder";
    const ids = ruleAgentIds(member);
    const later = `any started there${member.kind === "folder" ? " or in its subfolders" : ""} later`;
    showToast(
      `Added ${what} ${x} to ${space.name}: ${ids.length ? `its ${plural(ids.length, "agent")}, and ` : ""}${later}.${folded}`,
      ids.length
        ? { action: { label: ids.length === 1 ? "Only this agent" : `Only these ${ids.length}`, run: () => void onlyThese(api, spaceId, res.member.id, x, ids) } }
        : undefined,
    );
  } catch {
    showToast(`Couldn't add ${x} to ${space.name}.`);
  }
}

/** Swap a rule member for today's agents, one by one. */
async function onlyThese(api: ApiInstance, spaceId: string, ruleId: string, x: string, ids: string[]): Promise<void> {
  try {
    await api.removeSpaceMember(spaceId, ruleId);
    for (const sessionId of ids) await api.addSpaceMember(spaceId, { kind: "session", sessionId });
    const name = getSpaceById(spaceId)?.name ?? "The space";
    showToast(`${name} now has ${x}'s ${plural(ids.length, "agent")} one by one; new agents there won't join.`);
  } catch {
    failed("change the space")();
  }
}

/** "Just its N agents": add them one by one, without the rule. */
export async function addAgentsToSpace(api: ApiInstance, spaceId: string, ids: string[], from: string): Promise<void> {
  const space = getSpaceById(spaceId);
  if (!space) return;
  if (!ids.length) {
    showToast(`${from} has no agents to add.`);
    return;
  }
  try {
    let added = 0;
    for (const sessionId of ids) {
      if (!(await api.addSpaceMember(spaceId, { kind: "session", sessionId })).already) added += 1;
    }
    showToast(
      added
        ? `Added ${plural(added, "agent")} from ${from} to ${space.name}. New agents there won't join.`
        : `Those agents are already in ${space.name}.`,
    );
  } catch {
    failed("add the agents")();
  }
}

/** Remove a direct member row; a rule-joined agent has none and says why instead. */
export async function removeFromSpace(api: ApiInstance, spaceId: string, member: SpaceMember): Promise<void> {
  const space = getSpaceById(spaceId);
  if (!space) return;
  let row = member;
  if (member.id.startsWith("rule:")) {
    const rule = providingMember(space, member.sessionId ?? "");
    if (rule && rule.kind !== "session") {
      showToast(`${memberName(member)} joined with ${rule.kind} ${memberName(rule)}: remove that to remove it.`);
      return;
    }
    if (!rule) return;
    row = rule;
  }
  const x = memberName(row);
  const brought = row.kind === "session" ? 0 : ruleAgentIds(row).length;
  const undo = {
    action: {
      label: "Undo",
      run: () => {
        const { kind, sessionId, baseKind, baseId, dir } = row;
        void api.addSpaceMember(spaceId, { kind, sessionId, baseKind, baseId, dir }).catch(failed("undo"));
      },
    },
  };
  try {
    await api.removeSpaceMember(spaceId, row.id);
    showToast(
      row.kind === "session"
        ? `Removed ${x} from ${space.name}. It keeps running in its place.`
        : `Removed ${x} from ${space.name} and the ${plural(brought, "agent")} it brought in. They keep running in their places.`,
      undo,
    );
  } catch {
    failed(`remove ${x}`)();
  }
}

export async function deleteSpace(api: ApiInstance, space: Pick<Space, "id" | "name">): Promise<void> {
  try {
    await api.deleteSpace(space.id);
    useSpacesStore.getState().removeSpace(space.id);
    showToast(`Deleted ${space.name}. Its agents and terminals keep running in their places.`);
  } catch {
    failed(`delete ${space.name}`)();
  }
}

/** Create a space, put it in the store at once (so its route renders) and return it. */
export async function createSpace(api: ApiInstance, body: Parameters<ApiInstance["createSpace"]>[0]): Promise<Space> {
  const space = await api.createSpace(body);
  useSpacesStore.getState().upsertSpace(space);
  return space;
}

/** A copy with the space's own member rows (rule-joined agents follow their rules). */
export async function duplicateSpace(api: ApiInstance, space: Space): Promise<void> {
  try {
    await createSpace(api, {
      name: `${space.name} copy`,
      icon: space.icon,
      members: space.members
        .filter((m) => !m.viaRule && !m.id.startsWith("rule:"))
        .map(({ kind, sessionId, baseKind, baseId, dir }) => ({ kind, sessionId, baseKind, baseId, dir })),
    });
  } catch (err) {
    showToast(apiErrorText(err, "Couldn't duplicate the space."));
  }
}

export const nextSpaceName = (): string => `Space ${useSpacesStore.getState().spaces.length + 1}`;

/** Spaces `+` › "Empty, then pick agents…". */
export async function createEmptySpace(api: ApiInstance): Promise<void> {
  try {
    const space = await createSpace(api, { name: nextSpaceName() });
    openBase(spaceRef(space.id));
    openAppDialog({ kind: "add-agents", spaceId: space.id });
  } catch {
    failed("create the space")();
  }
}

/** A terminal/file/diff tab shown in a space's layout; it keeps its place and is not a member. */
export function showTabInSpace(spaceId: string, tab: TabDescriptor, groupId?: string): void {
  const ref = spaceRef(spaceId);
  const release = _watchBase(ref);
  const sessionId = "sessionId" in tab && typeof tab.sessionId === "string" ? tab.sessionId : null;
  const copy = tab.kind === "terminal" && sessionId ? terminalTab(sessionId) : tab;
  useBaseLayoutStore.getState().applyOp(ref, addTab(copy, { groupId }));
  release();
}
