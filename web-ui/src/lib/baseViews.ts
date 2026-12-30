/**
 * Agent views of a project, worktree or folder layout. The layout's own tree is shared by every agent of the place and
 * has one `g_area` leaf; `views` holds what can fill that leaf, one entry per agent or set of agents. `compose` puts
 * one view in the area and gives the layout to draw. Space and Vibe layouts have no `views`.
 */
import type { Session } from "@/api/types";
import type { BaseLayoutV1, BaseRef, TabDescriptor, TabGroup } from "@/lib/baseLayout";
import {
  cleanTree,
  dashboardTab,
  draftOf,
  ensureTerminalGroup,
  freshGroupId,
  groupOrder,
  isHidden,
  isVisible,
  leafIdFor,
  removeGroupLeaf,
  splitIdFor,
  terminalGroupId,
  treeOfGroup,
  visibleTabs,
} from "@/lib/baseLayoutCore";
import { compareTabOrder } from "@/lib/sessionVisibility";
import { collectTileIds, findLeafId, findNode, insertPane, type LayoutNode, type Side } from "@/lib/tiling";

export const AREA_GROUP = "g_area";
export const DASHBOARD_VIEW = "v:dashboard";
const DASHBOARD_GROUP = "g_dash";
/** The shared group made when there is none to put a file or page in. */
const SHARED_GROUP = "g_shared";

/** What one view shows in the agent area. */
export interface BaseView {
  root: LayoutNode;
  groups: Record<string, TabGroup>;
}

/** A layout to draw. `area` lists the groups inside the agent area; absent for space and vibe. Never stored. */
export type ComposedLayout = BaseLayoutV1 & { area?: string[] };

/** Tab kinds a view can hold (the dashboard has its own view). */
const VIEW_KINDS = new Set(["agent", "file", "diff", "commit"]);
export const isViewKind = (tab: TabDescriptor): boolean => VIEW_KINDS.has(tab.kind);

/** Do layouts of this base have agent views? */
export const hasViews = (base: BaseRef): boolean => base.kind === "project" || base.kind === "worktree";

/** With views, only a project root has a Dashboard. */
export const hasDashboardView = (base: BaseRef): boolean => base.kind === "project" && !base.dir;

/** Is this group in the agent area (of a composed layout), or the area itself? */
export const isAreaGroup = (l: ComposedLayout, groupId: string): boolean =>
  l.groups[groupId]?.role === "area" || l.area?.includes(groupId) === true;

/** The view a tab is in; null for a shared or unknown tab. */
export const viewOfTab = (l: BaseLayoutV1, tabId: string): string | null =>
  Object.keys(l.views ?? {}).find((id) => Object.values(l.views![id]!.groups).some((g) => g.tabs.includes(tabId))) ?? null;

// --- compose ---

/** Tab id of the place's main agent, else of its first agent in tab order. */
export function defaultAgentTabId(l: BaseLayoutV1, sessions: Session[]): string | null {
  const agents = sessions.filter((s) => s.type === "agent" && l.tabs[`agent:${s.id}`]).sort(compareTabOrder);
  const pick = agents.find((s) => s.isMain) ?? agents[0];
  return pick ? `agent:${pick.id}` : null;
}

/** The view to show: the one with `selectedTabId`, else the Dashboard, else the one with `fallbackTabId`, else the first. */
export function selectedViewId(
  l: BaseLayoutV1,
  selectedTabId: string | null | undefined,
  fallbackTabId?: string | null,
): string | null {
  const views = l.views ?? {};
  return (
    (selectedTabId ? viewOfTab(l, selectedTabId) : null) ??
    (views[DASHBOARD_VIEW] ? DASHBOARD_VIEW : null) ??
    (fallbackTabId ? viewOfTab(l, fallbackTabId) : null) ??
    Object.keys(views).sort()[0] ??
    null
  );
}

const replaceLeaf = (n: LayoutNode, groupId: string, by: LayoutNode): LayoutNode => {
  if (n.type === "leaf") return n.tileId === groupId ? by : n;
  return { ...n, children: n.children.map((c) => replaceLeaf(c, groupId, by)) };
};

/**
 * The layout to draw with one view in the agent area. `tabs` keeps every tab, also those of views not shown. With no
 * view at all the area stays as an empty group. A layout without views is returned as it is.
 */
export function compose(
  l: BaseLayoutV1,
  selectedTabId: string | null | undefined,
  fallbackTabId?: string | null,
): ComposedLayout {
  if (!l.views) return l;
  const { views, ...rest } = l;
  const id = selectedViewId(l, selectedTabId, fallbackTabId);
  if (id === null) return { ...rest, area: [AREA_GROUP] };
  const view = views[id]!;
  const { [AREA_GROUP]: area, ...shared } = l.groups;
  const root = replaceLeaf(l.root!, AREA_GROUP, view.root);
  const groups = { ...shared, ...view.groups };
  // The area group itself is not drawn: what it keeps (hidden shells) moves to the first group.
  if (area?.tabs.length) {
    const first = collectTileIds(root)[0]!;
    groups[first] = { ...groups[first]!, tabs: [...groups[first]!.tabs, ...area.tabs] };
  }
  return { ...rest, root, groups, area: collectTileIds(view.root) };
}

// --- In-place edits of a draft ---

/** Is this group in a view that agents and files can join (not a shared group, not the Dashboard's)? */
export function isJoinable(l: BaseLayoutV1, groupId: string): boolean {
  const tree = treeOfGroup(l, groupId);
  return tree !== null && tree !== l && tree !== l.views?.[DASHBOARD_VIEW];
}

/** A group beside the agent area, in the shared tree. */
export function splitBesideArea(l: BaseLayoutV1, side: Side, group: TabGroup): void {
  l.groups[group.id] = group;
  l.root = insertPane(l.root, findLeafId(l.root, AREA_GROUP), side, group.id, {
    leaf: leafIdFor(group.id),
    split: splitIdFor(group.id),
  });
}

/** The first shared group for files and pages, made right of the area when there is none. */
export function ensureSharedGroup(l: BaseLayoutV1): TabGroup {
  const have = groupOrder(l).find((g) => l.groups[g] && !l.groups[g]!.role);
  if (have) return l.groups[have]!;
  const group: TabGroup = { id: freshGroupId(l, SHARED_GROUP), tabs: [] };
  splitBesideArea(l, "right", group);
  return group;
}

function addView(l: BaseLayoutV1, viewId: string, groupId: string, tabId: string): void {
  const id = freshGroupId(l, groupId);
  l.views![viewId] = {
    root: { id: leafIdFor(id), type: "leaf", tileId: id },
    groups: { [id]: { id, tabs: [tabId] } },
  };
}

/** A view of its own for an agent. */
function addAgentView(l: BaseLayoutV1, tabId: string): void {
  const sessionId = tabId.replace(/^agent:/, "");
  let viewId = `v:${sessionId}`;
  while (l.views![viewId]) viewId += "_";
  addView(l, viewId, `g_v_${sessionId}`, tabId);
}

/** Give a tab that is in no group its place. */
function settle(l: BaseLayoutV1, tabId: string): void {
  const tab = l.tabs[tabId]!;
  const terminal = tab.kind === "terminal";
  if (tab.kind === "agent") addAgentView(l, tabId);
  else if (isVisible(tab)) (terminal ? ensureTerminalGroup(l) : ensureSharedGroup(l)).tabs.push(tabId);
  else l.groups[(terminal && terminalGroupId(l)) || AREA_GROUP]!.tabs.push(tabId);
}

// --- normalize ---

/** Exactly one area group, with one leaf in the shared tree; every other shared leaf has a group. */
function placeArea(l: BaseLayoutV1): void {
  for (const g of Object.values(l.groups)) if (g.role === "area") delete g.role;
  l.groups[AREA_GROUP] = { tabs: [], ...l.groups[AREA_GROUP], id: AREA_GROUP, role: "area" };
  l.root = cleanTree(l.root, l.groups);
  const order = groupOrder(l);
  if (!order.includes(AREA_GROUP)) {
    const beside = order.find((g) => l.groups[g]!.role !== "terminal");
    let split = splitIdFor(AREA_GROUP);
    while (findNode(l.root, split)) split += "_";
    l.root = insertPane(l.root, beside ? findLeafId(l.root, beside) : null, beside ? "left" : "top", AREA_GROUP, {
      leaf: leafIdFor(AREA_GROUP),
      split,
    });
    order.push(AREA_GROUP);
  }
  for (const id of Object.keys(l.groups)) if (!order.includes(id)) delete l.groups[id];
}

/** Rename groups and tree nodes of the views that the shared tree or an earlier view already uses. */
function separateIds(l: BaseLayoutV1): void {
  const groupIds = new Set(Object.keys(l.groups));
  const nodeIds = new Set<string>();
  const free = (id: string, used: Set<string>): string => {
    let out = id;
    while (used.has(out)) out += "_";
    used.add(out);
    return out;
  };
  const note = (n: LayoutNode) => {
    nodeIds.add(n.id);
    if (n.type === "split") n.children.forEach(note);
  };
  note(l.root!);
  for (const viewId of Object.keys(l.views!).sort()) {
    const view = l.views![viewId]!;
    const names = new Map(Object.keys(view.groups).map((id) => [id, free(id, groupIds)]));
    const rename = (n: LayoutNode): LayoutNode => {
      const id = free(n.id, nodeIds);
      return n.type === "leaf" ? { ...n, id, tileId: names.get(n.tileId)! } : { ...n, id, children: n.children.map(rename) };
    };
    view.root = rename(view.root);
    view.groups = Object.fromEntries(
      Object.entries(view.groups).map(([id, g]) => [names.get(id)!, { ...g, id: names.get(id)! }]),
    );
  }
}

/** Keep in each view only what may be there, once; drop views and groups left empty. Returns the tabs let go. */
function cleanViews(l: BaseLayoutV1, placed: Set<string>): string[] {
  const loose: string[] = [];
  for (const viewId of Object.keys(l.views!).sort()) {
    const view = l.views![viewId]!;
    const allowed = (tab: TabDescriptor) =>
      viewId === DASHBOARD_VIEW ? tab.kind === "dashboard" : isViewKind(tab);
    let root = cleanTree(view.root, view.groups);
    const kept: string[] = [];
    for (const id of collectTileIds(root)) {
      const g = view.groups[id]!;
      delete g.role;
      g.tabs = g.tabs.filter((t) => {
        const tab = l.tabs[t];
        if (!tab || placed.has(t)) return false;
        if (!allowed(tab)) {
          loose.push(t);
          return false;
        }
        placed.add(t);
        kept.push(t);
        return true;
      });
      if (g.tabs.length === 0) root = removeGroupLeaf(root, id);
    }
    if (!root || !kept.some((t) => ["agent", "dashboard"].includes(l.tabs[t]!.kind))) {
      for (const t of kept) placed.delete(t);
      loose.push(...kept);
      delete l.views![viewId];
      continue;
    }
    view.root = root;
    const order = collectTileIds(root);
    view.groups = Object.fromEntries(Object.entries(view.groups).filter(([id]) => order.includes(id)));
  }
  return loose;
}

/** `normalize` for a layout with views. Idempotent. */
export function normalizeViews(layout: BaseLayoutV1, withDashboard: boolean): BaseLayoutV1 {
  const l = draftOf(layout);
  for (const [id, tab] of Object.entries(l.tabs)) {
    if (tab.kind !== "agent" || !isHidden(tab)) continue;
    const shown = { ...tab } as TabDescriptor & { hidden?: true };
    delete shown.hidden;
    l.tabs[id] = shown;
  }
  if (withDashboard) l.tabs.dashboard = dashboardTab(l.tabs.dashboard);
  else delete l.tabs.dashboard;

  placeArea(l);
  // Views first: a tab an older build also put in a shared group stays in its view.
  const placed = new Set<string>();
  const loose = cleanViews(l, placed);
  separateIds(l);
  if (withDashboard && !placed.has("dashboard")) {
    addView(l, DASHBOARD_VIEW, DASHBOARD_GROUP, "dashboard");
    placed.add("dashboard");
  }

  let terminalSeen = false;
  for (const id of groupOrder(l)) {
    const g = l.groups[id]!;
    if (g.role === "terminal") {
      if (terminalSeen) delete g.role;
      terminalSeen = true;
    }
    g.tabs = g.tabs.filter((t) => {
      const tab = l.tabs[t];
      if (!tab || placed.has(t) || tab.kind === "agent") return false;
      if (id === AREA_GROUP && isVisible(tab)) {
        loose.push(t);
        return false;
      }
      placed.add(t);
      return true;
    });
  }
  for (const id of [...loose, ...Object.keys(l.tabs)]) {
    if (placed.has(id)) continue;
    placed.add(id);
    settle(l, id);
  }

  // A shared group with nothing to show closes; what it hides moves to its neighbour. The area never closes.
  for (const id of groupOrder(l)) {
    if (id === AREA_GROUP || visibleTabs(l, id).length > 0) continue;
    const now = groupOrder(l);
    const at = now.indexOf(id);
    l.groups[now[at - 1] ?? now[at + 1]!]!.tabs.push(...l.groups[id]!.tabs);
    l.root = removeGroupLeaf(l.root, id);
    delete l.groups[id];
  }
  return l;
}

// --- Migration ---

/**
 * Split a layout without views in two. The agents on screen (each group's active one) become one view with the tree
 * they had; files, pages and terminals keep theirs around the area, which takes the place of the first agent. Other
 * agents are left out of every group: `normalizeViews`, which must run next, gives each its own view.
 */
export function migrateToViews(layout: BaseLayoutV1): BaseLayoutV1 {
  const l = draftOf(layout);
  const { [AREA_GROUP]: taken, ...others } = l.groups;
  if (taken && l.root) {
    // The area's id is needed below: an ordinary group that has it gets another.
    const id = freshGroupId(l, "g_main");
    delete taken.role;
    l.groups = { ...others, [id]: { ...taken, id } };
    l.root = replaceLeaf(l.root, AREA_GROUP, { id: leafIdFor(id), type: "leaf", tileId: id });
  }
  const area: TabGroup = { id: AREA_GROUP, role: "area", tabs: [] };
  const shared: Record<string, TabGroup> = { [AREA_GROUP]: area };
  const inView: Record<string, TabGroup> = {};
  let sharedRoot = l.root;
  let viewRoot = l.root;

  const activeAgent = new Map<string, string>();
  for (const id of groupOrder(l)) {
    const agents = visibleTabs(l, id).filter((t) => t.kind === "agent");
    const agent = agents.find((t) => t.id === l.groups[id]!.lastActive) ?? agents[0];
    if (agent) activeAgent.set(id, agent.id);
  }
  const areaAt = [...activeAgent.keys()].find((id) => l.groups[id]!.role !== "terminal") ?? [...activeAgent.keys()][0];

  for (const id of groupOrder(l)) {
    const { role, lastActive, ...group } = l.groups[id]!;
    const agent = activeAgent.get(id);
    const rest = group.tabs.filter((t) => l.tabs[t] && !["agent", "dashboard"].includes(l.tabs[t]!.kind));
    const stays = rest.some((t) => isVisible(l.tabs[t]));
    if (agent) inView[id] = { ...group, tabs: [agent], lastActive: agent };
    else viewRoot = removeGroupLeaf(viewRoot, id);

    let sharedId = id;
    if (agent) {
      sharedId = `g_s_${id}`;
      while (l.groups[sharedId]) sharedId += "_";
    }
    if (stays) {
      const hint = lastActive && rest.includes(lastActive) ? { lastActive } : {};
      shared[sharedId] = { ...group, id: sharedId, tabs: rest, ...(role ? { role } : {}), ...hint };
    } else area.tabs.push(...rest);

    if (!agent) {
      if (!stays) sharedRoot = removeGroupLeaf(sharedRoot, id);
    } else if (id === areaAt) {
      sharedRoot = replaceLeaf(sharedRoot!, id, { id: leafIdFor(AREA_GROUP), type: "leaf", tileId: AREA_GROUP });
      if (stays) {
        sharedRoot = insertPane(sharedRoot, leafIdFor(AREA_GROUP), role === "terminal" ? "bottom" : "right", sharedId, {
          leaf: leafIdFor(sharedId),
          split: splitIdFor(sharedId),
        });
      }
    } else if (stays) {
      sharedRoot = replaceLeaf(sharedRoot!, id, { id: leafIdFor(sharedId), type: "leaf", tileId: sharedId });
    } else sharedRoot = removeGroupLeaf(sharedRoot, id);
  }

  const first = areaAt && activeAgent.get(areaAt)!.replace(/^agent:/, "v:");
  return {
    ...l,
    root: sharedRoot,
    groups: shared,
    views: first && viewRoot ? { [first]: { root: viewRoot, groups: inView } } : {},
  };
}
