/**
 * Where a dragged or newly opened tab goes in a layout as drawn. In a project, worktree or folder it depends on the
 * agent area (`lib/baseViews.ts`): agents stay in it, files can go in it, everything else goes around it.
 */
import {
  groupOfTab,
  moveTab,
  splitArea,
  splitGroup,
  visibleTabs,
  type LayoutOp,
  type TabDescriptor,
} from "@/lib/baseLayout";
import { AREA_GROUP, isAreaGroup, isViewKind, type ComposedLayout } from "@/lib/baseViews";
import { areaNode, canSplit, canSplitArea, touchesEdge } from "@/lib/fitTree";
import type { Side } from "@/lib/tiling";

export interface Room {
  w: number;
  h: number;
}

export type TabTarget = { groupId: string; side: Side | "center" } | { groupId: string; index: number };

/** `op` takes the id of the group it may make (`split`: it makes one). null = nothing to change. */
export type TabPlan =
  | { ok: false; label: string }
  /** `around`: the new split goes beside the whole agent area. */
  | { ok: true; label: string; split: boolean; around?: boolean; op: ((newId: string) => LayoutOp) | null };

export const STAYS = "Stays for every agent";
/** The tab's own spot: a drop there changes nothing (`op` is null), but the spot is marked like any other target. */
export const HERE = "Already here";
const NO_ROOM = "No room to split";

const refuse = (label: string): TabPlan => ({ ok: false, label });
const here: TabPlan = { ok: true, label: HERE, split: false, op: null };

/** Is this a group that agents and files can join: one of an agent's view, not the Dashboard's or the empty area? */
export function joinsView(view: ComposedLayout, groupId: string): boolean {
  return (
    isAreaGroup(view, groupId) && groupId !== AREA_GROUP && !visibleTabs(view, groupId).some((t) => t.kind === "dashboard")
  );
}

/** May `tab` be moved into the strip of `groupId`? */
export function canMoveInto(view: ComposedLayout, tab: TabDescriptor, groupId: string): boolean {
  if (!view.area) return true;
  if (tab.kind === "agent") return joinsView(view, groupId);
  return isAreaGroup(view, groupId) ? joinsView(view, groupId) && isViewKind(tab) : true;
}

/** Split off a tab at one side of a group, for a menu or an open. null = no room. */
export function splitBeside(
  view: ComposedLayout,
  groupId: string,
  side: Side,
  tab: TabDescriptor,
  room: Room,
): ((newId: string) => LayoutOp) | null {
  const from = groupOfTab(view, tab.id);
  const around =
    isAreaGroup(view, groupId) && tab.kind !== "agent" && !(from && isAreaGroup(view, from) && isViewKind(tab));
  if (around) return canSplitArea(view.root, view.area!, side, room.w, room.h) ? (id) => splitArea(side, tab, id) : null;
  return canSplit(view.root, groupId, side, room.w, room.h) ? (id) => splitGroup(groupId, side, tab, id) : null;
}

/** What dropping `tab` at `target` does and says. `agent` names the agent whose view is on screen. */
export function planTabDrop(
  view: ComposedLayout,
  tab: TabDescriptor,
  target: TabTarget,
  room: Room,
  agent: string,
): TabPlan {
  const { groupId } = target;
  const from = groupOfTab(view, tab.id);
  const inArea = isAreaGroup(view, groupId);
  const goes = `Goes with ${agent}`;

  if (tab.kind === "agent" && view.area && !joinsView(view, groupId)) {
    return refuse(inArea ? "The Dashboard stays alone here" : "Agents only go in the agent area");
  }

  const alone = from === groupId && visibleTabs(view, groupId).length <= 1;
  // An agent on its own is here whichever edge the pointer is at.
  if (tab.kind === "agent" && alone) return here;

  if ("index" in target || target.side === "center") {
    if (!canMoveInto(view, tab, groupId)) {
      return refuse(joinsView(view, groupId) ? "Only agents and files go with an agent" : "Drop it at an edge");
    }
    if (from === groupId) {
      if (!("index" in target)) return here;
      const at = visibleTabs(view, groupId).findIndex((t) => t.id === tab.id);
      // The strip's end target can point past the last tab.
      const index = Math.min(target.index, visibleTabs(view, groupId).length);
      if (index === at || index === at + 1) return here;
    }
    const before = "index" in target ? (visibleTabs(view, groupId)[target.index]?.id ?? null) : null;
    const scoped = view.area && isViewKind(tab) && tab.kind !== "agent" && from !== groupId;
    const label = !scoped ? "Move here" : inArea ? goes : STAYS;
    return { ok: true, label, split: false, op: () => moveTab(tab.id, groupId, before) };
  }

  const { side } = target;
  if (inArea && tab.kind !== "agent") {
    const inner = joinsView(view, groupId) && !touchesEdge(areaNode(view.root, view.area!), groupId, side);
    if (inner && isViewKind(tab)) {
      if (alone) return here;
      if (!canSplit(view.root, groupId, side, room.w, room.h)) return refuse(NO_ROOM);
      return { ok: true, label: goes, split: true, op: (id) => splitGroup(groupId, side, tab, id, { intoView: true }) };
    }
    if (!canSplitArea(view.root, view.area!, side, room.w, room.h)) return refuse(NO_ROOM);
    return { ok: true, label: STAYS, split: true, around: true, op: (id) => splitArea(side, tab, id) };
  }
  if (alone) return here;
  if (!canSplit(view.root, groupId, side, room.w, room.h)) return refuse(NO_ROOM);
  const label = view.area && isViewKind(tab) && tab.kind !== "agent" ? STAYS : `Split ${side}`;
  return { ok: true, label, split: true, op: (id) => splitGroup(groupId, side, tab, id) };
}
