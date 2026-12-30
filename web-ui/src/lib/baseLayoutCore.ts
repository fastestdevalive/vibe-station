/** Helpers shared by `baseLayout.ts` and `baseViews.ts`: reading a layout, and in-place edits of a draft copy of one. */
import type { BaseLayoutV1, SessionTab, TabDescriptor, TabGroup } from "@/lib/baseLayout";
import { collectTileIds, findLeafId, findNode, removePane, type LayoutNode } from "@/lib/tiling";

const KNOWN_KINDS = new Set([
  "dashboard",
  "agent",
  "terminal",
  "file",
  "diff",
  "commit",
  "artifact",
  "vibe-draft",
  "new-tab",
  "browser",
  "device",
]);

export function isSessionTab(tab: TabDescriptor | null | undefined): tab is SessionTab {
  return !!tab && (tab.kind === "agent" || tab.kind === "terminal") && "sessionId" in tab && typeof tab.sessionId === "string";
}

export const isHidden = (tab: TabDescriptor): boolean => "hidden" in tab && tab.hidden === true;
/** In the strip: a kind this build can draw, and not hidden. */
export const isVisible = (tab: TabDescriptor | undefined): tab is TabDescriptor =>
  !!tab && KNOWN_KINDS.has(tab.kind) && !isHidden(tab);

/** Group ids, left to right then top to bottom of the tree. */
export const groupOrder = (l: { root: LayoutNode | null }): string[] => collectTileIds(l.root);

/** Tabs a group's strip shows, in order. */
export function visibleTabs(l: BaseLayoutV1, groupId: string): TabDescriptor[] {
  return (l.groups[groupId]?.tabs ?? []).map((id) => l.tabs[id]).filter(isVisible);
}

/** Tabs a group keeps off its strip. */
export function hiddenTabs(l: BaseLayoutV1, groupId: string): TabDescriptor[] {
  return (l.groups[groupId]?.tabs ?? []).flatMap((id) => {
    const tab = l.tabs[id];
    return tab && KNOWN_KINDS.has(tab.kind) && isHidden(tab) ? [tab] : [];
  });
}

export function terminalGroupId(l: BaseLayoutV1): string | null {
  return groupOrder(l).find((g) => l.groups[g]?.role === "terminal") ?? null;
}

// --- Drafts ---

export const DASHBOARD: TabDescriptor = { id: "dashboard", kind: "dashboard" };

/** The dashboard tab, keeping unknown fields of a stored one. */
export function dashboardTab(stored: TabDescriptor | undefined): TabDescriptor {
  const tab = { ...DASHBOARD, ...stored, id: "dashboard", kind: "dashboard" } as TabDescriptor & { hidden?: true };
  delete tab.hidden;
  return tab;
}

export const leafIdFor = (groupId: string) => `leaf-${groupId}`;
export const splitIdFor = (groupId: string) => `split-${groupId}`;

/** A tree and its groups: the shared one of a layout, or one view. */
export interface GroupTree {
  root: LayoutNode | null;
  groups: Record<string, TabGroup>;
}

/** The shared tree, then each view's. */
export const treesOf = (l: BaseLayoutV1): GroupTree[] => [l, ...Object.values(l.views ?? {})];

/** The tree holding a group, or null. */
export const treeOfGroup = (l: BaseLayoutV1, groupId: string): GroupTree | null =>
  treesOf(l).find((t) => t.groups[groupId]) ?? null;

export const treeOfTab = (l: BaseLayoutV1, tabId: string): GroupTree | null =>
  treesOf(l).find((t) => Object.values(t.groups).some((g) => g.tabs.includes(tabId))) ?? null;

/** Copy of a layout with every group, shared or in a view, replaced by `change(group)`. */
export function mapGroups(l: BaseLayoutV1, change: (g: TabGroup) => TabGroup): BaseLayoutV1 {
  const all = (groups: Record<string, TabGroup>) =>
    Object.fromEntries(Object.entries(groups).map(([id, g]) => [id, change(g)]));
  const out: BaseLayoutV1 = { ...l, groups: all(l.groups) };
  if (l.views) {
    out.views = Object.fromEntries(Object.entries(l.views).map(([id, v]) => [id, { ...v, groups: all(v.groups) }]));
  }
  return out;
}

/** Copy that edits may change in place: groups and maps are fresh, tabs and tree nodes are shared. */
export function draftOf(l: BaseLayoutV1): BaseLayoutV1 {
  return { ...mapGroups(l, (g) => ({ ...g, tabs: [...g.tabs] })), tabs: { ...l.tabs } };
}

export function removeGroupLeaf(root: LayoutNode | null, groupId: string): LayoutNode | null {
  const leaf = findLeafId(root, groupId);
  return leaf ? removePane(root, leaf) : root;
}

/** Drop leaves of unknown groups and second leaves of the same group. */
export function cleanTree(root: LayoutNode | null, groups: Record<string, TabGroup>): LayoutNode | null {
  let out = root;
  const seen = new Set<string>();
  const extra: string[] = [];
  const visit = (n: LayoutNode) => {
    if (n.type === "split") n.children.forEach(visit);
    else if (!groups[n.tileId] || seen.has(n.tileId)) extra.push(n.id);
    else seen.add(n.tileId);
  };
  if (root) visit(root);
  for (const id of extra) out = removePane(out, id);
  return out;
}

/** `base`, with `_` appended until no group or tree node uses it. */
export function freshGroupId(l: BaseLayoutV1, base: string): string {
  const trees = treesOf(l);
  let id = base;
  while (trees.some((t) => t.groups[id] || findNode(t.root, splitIdFor(id)) || findNode(t.root, leafIdFor(id)))) id += "_";
  return id;
}

/** Fixed id of the group that exists without anyone having made it, so every window derives the same tree. */
const TERMINAL_GROUP = "g_terminal";
const TERMINAL_SHARE = 0.3;

/** The terminal group of a draft, made as the last child of a root column (70/30) when missing. */
export function ensureTerminalGroup(l: BaseLayoutV1): TabGroup {
  const have = terminalGroupId(l);
  if (have) return l.groups[have]!;
  const id = freshGroupId(l, TERMINAL_GROUP);
  const group: TabGroup = { id, tabs: [], role: "terminal" };
  l.groups[id] = group;
  const leaf: LayoutNode = { id: leafIdFor(id), type: "leaf", tileId: id };
  const root = l.root;
  if (!root) l.root = leaf;
  else if (root.type === "split" && root.axis === "column") {
    l.root = {
      ...root,
      children: [...root.children, leaf],
      sizes: [...root.sizes.map((s) => s * (1 - TERMINAL_SHARE)), TERMINAL_SHARE],
    };
  } else {
    l.root = {
      id: splitIdFor(id),
      type: "split",
      axis: "column",
      children: [root, leaf],
      sizes: [1 - TERMINAL_SHARE, TERMINAL_SHARE],
    };
  }
  return group;
}
