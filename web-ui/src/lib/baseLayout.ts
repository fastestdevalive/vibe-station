/**
 * Shared per-base tab/split layout: schema and pure edits. The tree types stay in
 * `lib/tiling.ts`; the sync is `store/baseLayoutStore.ts`.
 *
 * Agent and terminal tabs are DERIVED from the sessions: the layout stores only their order, group and `hidden`, and
 * `reconcile` adds and drops them. Every edit is a `LayoutOp`, replayed over another client's layout after a conflict,
 * so an op must be pure (ids are made when it is created, never while it runs) and do nothing when its target is gone.
 */
import type { Session, SpaceMember } from "@/api/types";
import { sessionDir } from "@/lib/sessionDir";
import { compareTabOrder, isTabVisibleAgent, resolveSupersededChain } from "@/lib/sessionVisibility";
import {
  collectTileIds,
  evenSizes,
  findLeafId,
  findNode,
  insertPane,
  randomToken,
  removePane,
  type LayoutNode,
  type Side,
} from "@/lib/tiling";

export const BASE_LAYOUT_VERSION = 1;

/** Key of one layout row. `dir` is "" except for folder bases; always "" for space and vibe. */
export interface BaseRef {
  kind: "project" | "worktree" | "space" | "vibe";
  id: string;
  dir: string;
}

/** A checkout a file or diff is read from (a space mixes checkouts). */
export interface CheckoutRef {
  kind: "project" | "worktree" | "vibe";
  id: string;
}

/** One tab. Ids are deterministic except `new:<random>`. */
export type TabDescriptor =
  | { id: "dashboard"; kind: "dashboard" }
  | { id: `agent:${string}`; kind: "agent"; sessionId: string; hidden?: true }
  | { id: `terminal:${string}`; kind: "terminal"; sessionId: string; hidden?: true }
  | { id: `file:${string}`; kind: "file"; checkout: CheckoutRef; path: string; preview?: true }
  | { id: `diff:${string}`; kind: "diff"; checkout: CheckoutRef; path: string; from?: string; to?: string; preview?: true }
  | { id: `commit:${string}`; kind: "commit"; checkout: CheckoutRef; sha: string; preview?: true }
  | { id: `artifact:${string}`; kind: "artifact"; checkout: CheckoutRef; artifactId: string }
  /** An in-app browser page. `url` is where it last was (no query or fragment): it only seeds a window with no history. */
  | { id: `web:${string}`; kind: "browser"; checkout: CheckoutRef; url?: string; preview?: true }
  | { id: `vibe-draft:${string}:${string}`; kind: "vibe-draft"; vibeId: string; draftId: string }
  | { id: `new:${string}`; kind: "new-tab" }
  /** Live device screens: one, or a group of up to four side by side (`lib/devices/group.ts`). `fit` = each cell is
   *  scaled on its own instead of all at the same scale. */
  | { id: `device:${string}`; kind: "device"; deviceIds: string[]; fit?: true }
  /** Written by a newer client. Kept on write, never rendered. */
  | { id: string; kind: string; [k: string]: unknown };

/** One tab strip. */
export interface TabGroup {
  id: string;
  /** Ordered TabDescriptor ids. Hidden tabs keep their place. */
  tabs: string[];
  /** New terminals land in the one group with this role. */
  role?: "terminal";
  /** Hint for a window with no local state. */
  lastActive?: string;
}

/** The json stored per base by the daemon. */
export interface BaseLayoutV1 {
  version: 1;
  /** `LeafNode.tileId` is a TabGroup id. null = one default group. */
  root: LayoutNode | null;
  groups: Record<string, TabGroup>;
  tabs: Record<string, TabDescriptor>;
}

/** A pure edit, replayed over the server copy on conflict; a no-op when its target is gone. */
export type LayoutOp = (l: BaseLayoutV1) => BaseLayoutV1;

/** Worktree roots (`kind === "worktree" && !dir`) have no Dashboard tab. */
export const hasDashboard = (base: BaseRef): boolean => !(base.kind === "worktree" && !base.dir);

/** String key of a base (also the suffix of the per-window `vst:baseView:` key). */
export function baseKey(ref: BaseRef): string {
  return `${ref.kind}:${ref.id}:${ref.dir}`;
}

// --- Tabs ---

export type SessionTab = Extract<TabDescriptor, { kind: "agent" | "terminal"; sessionId: string }>;
export type VibeDraftTab = { id: `vibe-draft:${string}:${string}`; kind: "vibe-draft"; vibeId: string; draftId: string };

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

export type BrowserTab = Extract<TabDescriptor, { kind: "browser"; checkout: CheckoutRef }>;

export function isBrowserTab(tab: TabDescriptor | null | undefined): tab is BrowserTab {
  return !!tab && tab.kind === "browser" && "checkout" in tab;
}

export function isVibeDraftTab(tab: TabDescriptor | null | undefined): tab is VibeDraftTab {
  return (
    !!tab &&
    tab.kind === "vibe-draft" &&
    "vibeId" in tab &&
    typeof tab.vibeId === "string" &&
    "draftId" in tab &&
    typeof tab.draftId === "string"
  );
}

const isHidden = (tab: TabDescriptor): boolean => "hidden" in tab && tab.hidden === true;
const isPreview = (tab: TabDescriptor): boolean => "preview" in tab && tab.preview === true;
/** In the strip: a kind this build can draw, and not hidden. */
const isVisible = (tab: TabDescriptor | undefined): tab is TabDescriptor =>
  !!tab && KNOWN_KINDS.has(tab.kind) && !isHidden(tab);

const checkoutKey = (c: CheckoutRef) => `${c.kind}:${c.id}`;

export const agentTab = (sessionId: string): SessionTab => ({ id: `agent:${sessionId}`, kind: "agent", sessionId });
export const terminalTab = (sessionId: string): SessionTab => ({ id: `terminal:${sessionId}`, kind: "terminal", sessionId });
export const fileTab = (checkout: CheckoutRef, path: string, opts?: { preview?: boolean }): TabDescriptor => ({
  id: `file:${checkoutKey(checkout)}:${path}`,
  kind: "file",
  checkout,
  path,
  ...(opts?.preview ? { preview: true } : {}),
});
export const diffTab = (
  checkout: CheckoutRef,
  path: string,
  opts?: { from?: string; to?: string; preview?: boolean },
): TabDescriptor => ({
  id: `diff:${checkoutKey(checkout)}:${path}${opts?.from || opts?.to ? `@${opts.from ?? ""}..${opts.to ?? ""}` : ""}`,
  kind: "diff",
  checkout,
  path,
  ...(opts?.from ? { from: opts.from } : {}),
  ...(opts?.to ? { to: opts.to } : {}),
  ...(opts?.preview ? { preview: true } : {}),
});
export const commitTab = (checkout: CheckoutRef, sha: string, opts?: { preview?: boolean }): TabDescriptor => ({
  id: `commit:${checkoutKey(checkout)}:${sha}`,
  kind: "commit",
  checkout,
  sha,
  ...(opts?.preview ? { preview: true } : {}),
});
export const artifactTab = (checkout: CheckoutRef, artifactId: string): TabDescriptor => ({
  id: `artifact:${checkoutKey(checkout)}:${artifactId}`,
  kind: "artifact",
  checkout,
  artifactId,
});
export const vibeDraftTab = (vibeId: string, draftId: string): VibeDraftTab => ({
  id: `vibe-draft:${vibeId}:${draftId}`,
  kind: "vibe-draft",
  vibeId,
  draftId,
});
export type DeviceTab = Extract<TabDescriptor, { kind: "device"; deviceIds: string[] }>;
export const deviceTab = (deviceId: string): DeviceTab => ({
  id: `device:${deviceId}`,
  kind: "device",
  deviceIds: [deviceId],
});
export const isDeviceTab = (tab: TabDescriptor | null | undefined): tab is DeviceTab =>
  !!tab && tab.kind === "device" && "deviceIds" in tab && Array.isArray(tab.deviceIds);
/** What the layout keeps of a page address: no query or fragment (they can carry secrets). */
export const savedBrowserUrl = (url: string): string => url.split(/[?#]/)[0]!;

export const browserTab = (checkout: CheckoutRef, opts?: { url?: string; preview?: boolean }): BrowserTab => ({
  id: `web:${randomToken()}`,
  kind: "browser",
  checkout,
  ...(opts?.url ? { url: savedBrowserUrl(opts.url) } : {}),
  ...(opts?.preview ? { preview: true } : {}),
});

/** A page preview tab is replaced only by another page, a file-like one only by another file-like one. */
const previewFamily = (tab: TabDescriptor): "page" | "content" => (tab.kind === "browser" ? "page" : "content");

/** A blank "New tab" page (random id, like a page tab). */
export const newTabPage = (): TabDescriptor => ({ id: `new:${randomToken()}`, kind: "new-tab" });

export const newGroupId = (): string => `g_${randomToken()}`;

// --- Reading a layout ---

/** Group ids, left to right then top to bottom of the tree. */
export const groupOrder = (l: BaseLayoutV1): string[] => collectTileIds(l.root);

/** Tabs a group's strip shows, in order. */
export function visibleTabs(l: BaseLayoutV1, groupId: string): TabDescriptor[] {
  return (l.groups[groupId]?.tabs ?? []).map((id) => l.tabs[id]).filter(isVisible);
}

/** Tabs behind a group's "+N". */
export function hiddenTabs(l: BaseLayoutV1, groupId: string): TabDescriptor[] {
  return (l.groups[groupId]?.tabs ?? []).flatMap((id) => {
    const tab = l.tabs[id];
    return tab && KNOWN_KINDS.has(tab.kind) && isHidden(tab) ? [tab] : [];
  });
}

export function groupOfTab(l: BaseLayoutV1, tabId: string): string | null {
  return Object.keys(l.groups).find((g) => l.groups[g]!.tabs.includes(tabId)) ?? null;
}

export function terminalGroupId(l: BaseLayoutV1): string | null {
  return groupOrder(l).find((g) => l.groups[g]?.role === "terminal") ?? null;
}

/** Where agents and content land by default: the first group that is not the terminal one. */
export function firstContentGroupId(l: BaseLayoutV1): string {
  const order = groupOrder(l);
  return order.find((g) => l.groups[g]?.role !== "terminal") ?? order[0]!;
}

const PLACED_CONTENT = new Set(["file", "diff", "commit", "artifact", "browser", "device"]);

/** The rightmost group `accept` takes: the last child of a row, the first child of a column. */
function rightmostGroup(node: LayoutNode, accept: (groupId: string) => boolean): string | null {
  if (node.type === "leaf") return accept(node.tileId) ? node.tileId : null;
  const children = node.axis === "row" ? [...node.children].reverse() : node.children;
  for (const child of children) {
    const found = rightmostGroup(child, accept);
    if (found) return found;
  }
  return null;
}

/**
 * Where a newly opened file, diff, commit or artifact goes: into `groupId`, or (`split`) a new split right of it.
 * Terminal splits never count. In order: a split already holding such a tab (the focused one, else the rightmost);
 * with two or more splits the rightmost; else a split to the right of the only one.
 */
export function contentPlacement(l: BaseLayoutV1, focusedGroupId: string): { groupId: string; split: boolean } {
  const open = (g: string) => l.groups[g] != null && l.groups[g]!.role !== "terminal";
  const holds = (g: string) => open(g) && visibleTabs(l, g).some((t) => PLACED_CONTENT.has(t.kind));
  if (holds(focusedGroupId)) return { groupId: focusedGroupId, split: false };
  const holding = l.root ? rightmostGroup(l.root, holds) : null;
  if (holding) return { groupId: holding, split: false };
  if (groupOrder(l).filter(open).length < 2) return { groupId: firstContentGroupId(l), split: true };
  return { groupId: rightmostGroup(l.root!, open)!, split: false };
}

/** Where a new page goes: a split already holding a page (the focused one, else the rightmost), else as content does. */
export function browserPlacement(l: BaseLayoutV1, focusedGroupId: string): { groupId: string; split: boolean } {
  const holds = (g: string) => l.groups[g]?.role !== "terminal" && visibleTabs(l, g).some(isBrowserTab);
  const holding = holds(focusedGroupId) ? focusedGroupId : l.root ? rightmostGroup(l.root, holds) : null;
  return holding ? { groupId: holding, split: false } : contentPlacement(l, focusedGroupId);
}

/**
 * The tab a group shows for a window that last had `activeId` active there. When that tab was hidden or closed:
 * the visible tab before it, else the shared `lastActive` hint, else the first one.
 */
export function resolveActiveTab(l: BaseLayoutV1, groupId: string, activeId: string | undefined): TabDescriptor | null {
  const group = l.groups[groupId];
  if (!group) return null;
  const at = activeId ? group.tabs.indexOf(activeId) : -1;
  for (let i = at; i >= 0; i--) {
    const tab = l.tabs[group.tabs[i]!];
    if (isVisible(tab)) return tab;
  }
  const visible = visibleTabs(l, groupId);
  return visible.find((t) => t.id === group.lastActive) ?? visible[0] ?? null;
}

// --- Parsing ---

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isTree(v: unknown): v is LayoutNode {
  if (!isRecord(v) || typeof v.id !== "string") return false;
  if (v.type === "leaf") return typeof v.tileId === "string";
  return (
    v.type === "split" &&
    (v.axis === "row" || v.axis === "column") &&
    Array.isArray(v.children) &&
    v.children.length > 0 &&
    v.children.every(isTree) &&
    Array.isArray(v.sizes) &&
    v.sizes.length === v.children.length &&
    v.sizes.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
  );
}

/**
 * Read the daemon's json. Broken parts are dropped, unknown fields and tab kinds kept. `readOnly` = written by a newer
 * client: draw the default and never write over it.
 */
export function parseBaseLayout(json: unknown): { layout: BaseLayoutV1 | null; readOnly: boolean } {
  if (!isRecord(json)) return { layout: null, readOnly: false };
  if (typeof json.version === "number" && json.version > BASE_LAYOUT_VERSION) return { layout: null, readOnly: true };
  if (!isRecord(json.groups) || !isRecord(json.tabs)) return { layout: null, readOnly: false };
  const tabs = Object.fromEntries(
    Object.entries(json.tabs).filter(([id, t]) => isRecord(t) && t.id === id && typeof t.kind === "string"),
  ) as Record<string, TabDescriptor>;
  const groups = Object.fromEntries(
    Object.entries(json.groups).flatMap(([id, g]) =>
      isRecord(g) && Array.isArray(g.tabs)
        ? [[id, { ...g, id, tabs: g.tabs.filter((t): t is string => typeof t === "string") }]]
        : [],
    ),
  ) as Record<string, TabGroup>;
  return {
    layout: { ...json, version: 1, root: isTree(json.root) ? json.root : null, groups, tabs },
    readOnly: false,
  };
}

// --- normalize ---

/** Fixed ids of the groups that exist without anyone having made them, so every window derives the same tree. */
const MAIN_GROUP = "g_main";
const TERMINAL_GROUP = "g_terminal";
const TERMINAL_SHARE = 0.3;
const DASHBOARD: TabDescriptor = { id: "dashboard", kind: "dashboard" };

const leafIdFor = (groupId: string) => `leaf-${groupId}`;
const splitIdFor = (groupId: string) => `split-${groupId}`;

/** Copy that the edits below may change in place: groups and maps are fresh, tabs and tree nodes are shared. */
function draftOf(l: BaseLayoutV1): BaseLayoutV1 {
  return {
    ...l,
    groups: Object.fromEntries(Object.entries(l.groups).map(([id, g]) => [id, { ...g, tabs: [...g.tabs] }])),
    tabs: { ...l.tabs },
  };
}

function removeGroupLeaf(root: LayoutNode | null, groupId: string): LayoutNode | null {
  const leaf = findLeafId(root, groupId);
  return leaf ? removePane(root, leaf) : root;
}

/** Drop leaves of unknown groups and second leaves of the same group. */
function cleanTree(root: LayoutNode | null, groups: Record<string, TabGroup>): LayoutNode | null {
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

/** Make any layout obey the schema's rules. Idempotent. */
export function normalize(layout: BaseLayoutV1, withDashboard = true): BaseLayoutV1 {
  const l = draftOf(layout);
  l.root = cleanTree(l.root, l.groups);
  if (!l.root) {
    const id = Object.keys(l.groups)[0] ?? MAIN_GROUP;
    l.groups[id] ??= { id, tabs: [] };
    l.root = { id: leafIdFor(id), type: "leaf", tileId: id };
  }
  const order = groupOrder(l);

  // One terminal group; every tab known, and in exactly one group.
  let terminalSeen = false;
  const placed = new Set<string>(["dashboard"]);
  for (const id of order) {
    const g = l.groups[id]!;
    if (g.role === "terminal") {
      if (terminalSeen) delete g.role;
      terminalSeen = true;
    }
    g.tabs = g.tabs.filter((t) => {
      if (!l.tabs[t] || placed.has(t)) return false;
      placed.add(t);
      return true;
    });
  }
  for (const id of Object.keys(l.groups)) if (!order.includes(id)) delete l.groups[id];
  const first = l.groups[firstContentGroupId(l)]!;
  for (const id of Object.keys(l.tabs)) if (!placed.has(id)) first.tabs.push(id);
  if (withDashboard) {
    l.tabs.dashboard = { ...DASHBOARD, ...l.tabs.dashboard, id: "dashboard", kind: "dashboard" };
    delete (l.tabs.dashboard as { hidden?: true }).hidden;
    first.tabs.unshift("dashboard");
  } else {
    delete l.tabs.dashboard;
  }

  // A group with nothing to show closes; what it hides moves to its neighbour. Never collapse a non-terminal group
  // into the terminal group, so at least one content group always remains.
  for (const id of order) {
    if (visibleTabs(l, id).length > 0) continue;
    const now = groupOrder(l);
    const at = now.indexOf(id);
    const heir = l.groups[now[at - 1] ?? now[at + 1]!];
    if (!heir || (l.groups[id]!.role !== "terminal" && heir.role === "terminal")) continue;
    heir.tabs.push(...l.groups[id]!.tabs);
    l.root = removeGroupLeaf(l.root, id);
    delete l.groups[id];
  }
  return l;
}

/** The terminal group of a draft, made as the last child of a root column (70/30) when missing. */
function ensureTerminalGroup(l: BaseLayoutV1): TabGroup {
  const have = terminalGroupId(l);
  if (have) return l.groups[have]!;
  let id = TERMINAL_GROUP;
  while (l.groups[id] || findNode(l.root, splitIdFor(id)) || findNode(l.root, leafIdFor(id))) id += "_";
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

// --- reconcile ---

/** An agent that gets a tab somewhere: current, not archived, and not a draft that lives at `/draft/:id`. */
const hasTab = (s: Session): boolean =>
  isTabVisibleAgent(s) && s.archivedAt == null && (s.state !== "drafting" || s.draftConfig?.entryPoint === "tab");

/** Does this session get a tab in `base` by itself? Explicit space terminals do not: only the layout knows them. */
function belongs(s: Session, base: BaseRef, memberIds: ReadonlySet<string>): boolean {
  if (s.type === "agent" && !hasTab(s)) return false;
  if (s.type === "terminal" && s.supersededBy != null) return false;
  switch (base.kind) {
    case "space":
      return s.type === "agent" && memberIds.has(s.id);
    case "vibe":
      return s.vibeId === base.id;
    case "worktree":
      return !s.vibeId && s.worktreeId === base.id && sessionDir(s) === base.dir;
    case "project":
      return !s.vibeId && s.projectId === base.id && s.worktreeId === null && sessionDir(s) === base.dir;
  }
}

/**
 * A draft whose tab is already on screen in a project or worktree base stays there while its checkout matches,
 * whatever its folder field says (it is being typed); the folder only decides where a draft with no tab yet goes.
 */
export function keepsDraft(s: Session, base: BaseRef): boolean {
  if (s.type !== "agent" || s.state !== "drafting" || s.vibeId || !hasTab(s)) return false;
  if (base.kind === "worktree") return s.worktreeId === base.id;
  return base.kind === "project" && s.projectId === base.id && !s.worktreeId;
}

/**
 * The layout to draw: the stored one (null = none yet) with its agent and terminal tabs brought in line with the
 * sessions. Never written by itself; it rides along with the next user edit.
 */
export function reconcile(
  layout: BaseLayoutV1 | null,
  base: BaseRef,
  sessions: Session[],
  spaceMembers: SpaceMember[] = [],
  /** Agent tab ids drawn last time, stored or not. */
  onScreen?: ReadonlySet<string>,
): BaseLayoutV1 {
  const withDashboard = hasDashboard(base);
  const l = normalize(layout ?? { version: 1, root: null, groups: {}, tabs: {} }, withDashboard);
  const memberIds = new Set(
    spaceMembers.flatMap((m) => (m.sessionId ? [resolveSupersededChain(m.sessionId, sessions)] : [])),
  );
  const held = (s: Session) =>
    keepsDraft(s, base) && (!!l.tabs[`agent:${s.id}`] || onScreen?.has(`agent:${s.id}`) === true);
  const mine = new Map(sessions.filter((s) => belongs(s, base, memberIds) || held(s)).map((s) => [s.id, s]));
  const spaceTerminals =
    base.kind === "space" ? new Set(sessions.filter((s) => s.type === "terminal").map((s) => s.id)) : null;

  // Follow a reset to the replacement in place, then drop session tabs with nothing behind them.
  for (const g of Object.values(l.groups)) {
    g.tabs = g.tabs.flatMap((id) => {
      const tab = l.tabs[id];
      if (!isSessionTab(tab)) return [id];
      const sessionId = resolveSupersededChain(tab.sessionId, sessions);
      const keep =
        mine.get(sessionId)?.type === tab.kind || (tab.kind === "terminal" && spaceTerminals?.has(sessionId) === true);
      if (keep && sessionId === tab.sessionId) return [id];
      delete l.tabs[id];
      const nextId: SessionTab["id"] = `${tab.kind}:${sessionId}`;
      if (!keep || l.tabs[nextId]) return [];
      l.tabs[nextId] = { ...tab, id: nextId, sessionId } as SessionTab;
      return [nextId];
    });
  }

  const missing = [...mine.values()].filter((s) => !l.tabs[`${s.type}:${s.id}`]).sort(compareTabOrder);
  // A shell nobody asked this layout to show starts hidden, so opening a place never opens a terminal by itself.
  // Whoever opens one on purpose says so with `addTab` (see `revealTerminal`).
  for (const s of missing) {
    const tab: TabDescriptor = s.type === "agent" ? agentTab(s.id) : { ...terminalTab(s.id), hidden: true };
    const content = firstContentGroupId(l);
    const group = l.groups[(s.type === "terminal" && terminalGroupId(l)) || content]!;
    l.tabs[tab.id] = tab;
    group.tabs.push(tab.id);
  }
  return normalize(l, withDashboard);
}

// --- Ops ---

const op = (edit: (draft: BaseLayoutV1) => void): LayoutOp => (l) => {
  const withDashboard = Boolean(l.tabs.dashboard);
  const d = draftOf(l);
  edit(d);
  return normalize(d, withDashboard);
};

function detachTab(l: BaseLayoutV1, tabId: string): void {
  for (const g of Object.values(l.groups)) {
    const i = g.tabs.indexOf(tabId);
    if (i >= 0) g.tabs.splice(i, 1);
  }
}

/** `before` gone or null = at the end. */
function insertTab(group: TabGroup, tabId: string, before?: string | null): void {
  const at = before ? group.tabs.indexOf(before) : -1;
  group.tabs.splice(at < 0 ? group.tabs.length : at, 0, tabId);
}

function setFlag(l: BaseLayoutV1, tabId: string, flag: "hidden" | "preview", on: boolean): void {
  const { [flag]: _old, ...rest } = l.tabs[tabId]! as TabDescriptor & { hidden?: true; preview?: true };
  l.tabs[tabId] = (on ? { ...rest, [flag]: true } : rest) as TabDescriptor;
}

/** Positions are given as "before this tab", not as an index: that survives a replay over someone else's edit. */
export interface TabPlace {
  groupId?: string | null;
  before?: string | null;
}

/**
 * Open a tab. Already open: unhide it where it is, and pin it unless `tab` is a preview. A new preview replaces the
 * group's current preview tab of its family (pages, or files and the like). A terminal goes to the terminal group unless `place.groupId` exists.
 */
export function addTab(tab: TabDescriptor, place: TabPlace = {}): LayoutOp {
  return op((l) => {
    if (l.tabs[tab.id]) {
      if (!isPreview(tab)) setFlag(l, tab.id, "preview", false);
      showTab(l, tab.id);
      return;
    }
    const wanted = place.groupId ? l.groups[place.groupId] : undefined;
    const group = wanted ?? (tab.kind === "terminal" ? ensureTerminalGroup(l) : l.groups[firstContentGroupId(l)]!);
    l.tabs[tab.id] = tab;
    const replaces = (t: TabDescriptor | undefined) => !!t && isPreview(t) && previewFamily(t) === previewFamily(tab);
    const old = isPreview(tab) ? group.tabs.find((id) => replaces(l.tabs[id])) : undefined;
    if (old) {
      group.tabs[group.tabs.indexOf(old)] = tab.id;
      delete l.tabs[old];
    } else insertTab(group, tab.id, place.before);
  });
}

function showTab(l: BaseLayoutV1, tabId: string): void {
  const tab = l.tabs[tabId]!;
  if (!isHidden(tab)) return;
  setFlag(l, tabId, "hidden", false);
  if (tab.kind !== "terminal") return;
  const group = ensureTerminalGroup(l);
  if (group.tabs.includes(tabId)) return;
  detachTab(l, tabId);
  group.tabs.push(tabId);
}

/** Take a tab out for good. An agent or terminal of the base comes back through `reconcile`: use `hideTab` there. */
export const closeTab = (tabId: string): LayoutOp =>
  op((l) => {
    if (tabId === "dashboard" || !l.tabs[tabId]) return;
    detachTab(l, tabId);
    delete l.tabs[tabId];
  });

/** Remember where a page tab is, for a window that has no history of it. */
export const setBrowserUrl = (tabId: string, url: string): LayoutOp =>
  op((l) => {
    const tab = l.tabs[tabId];
    if (isBrowserTab(tab)) l.tabs[tabId] = { ...tab, url: savedBrowserUrl(url) };
  });

/** "×" on an agent or terminal tab: it keeps running and moves behind "+N". */
export const hideTab = (tabId: string): LayoutOp =>
  op((l) => {
    if (isSessionTab(l.tabs[tabId])) setFlag(l, tabId, "hidden", true);
  });

/** A terminal goes back to the terminal group (made again when it closed). */
export const unhideTab = (tabId: string): LayoutOp =>
  op((l) => {
    if (l.tabs[tabId]) showTab(l, tabId);
  });

/** "Keep open": a preview tab stops being replaced by the next one. */
export const pinTab = (tabId: string): LayoutOp =>
  op((l) => {
    if (l.tabs[tabId]) setFlag(l, tabId, "preview", false);
  });

/** Turn a tab into another in place (a new-tab page into what was picked). When `tab` is already open, just close `tabId`. */
export const replaceTab = (tabId: string, tab: TabDescriptor): LayoutOp =>
  op((l) => {
    const group = l.groups[groupOfTab(l, tabId) ?? ""];
    if (!group || tabId === "dashboard" || tabId === tab.id) return;
    if (l.tabs[tab.id]) {
      showTab(l, tab.id);
      detachTab(l, tabId);
    } else {
      l.tabs[tab.id] = tab;
      group.tabs[group.tabs.indexOf(tabId)] = tab.id;
    }
    delete l.tabs[tabId];
  });

/** Reorder within a group or move to another one. */
export const moveTab = (tabId: string, groupId: string, before: string | null = null): LayoutOp =>
  op((l) => {
    const group = l.groups[groupId];
    if (!group || !l.tabs[tabId] || tabId === "dashboard" || before === tabId) return;
    detachTab(l, tabId);
    insertTab(group, tabId, before);
  });

/**
 * Put `tab` (an open one moves, a new one is added) in a new group beside `targetGroupId`. Make `newId` with
 * `newGroupId()` once, outside the op, so the caller can focus the group and a replay gives the same one.
 */
export const splitGroup = (targetGroupId: string, side: Side, tab: TabDescriptor, newId: string): LayoutOp =>
  op((l) => {
    const leaf = findLeafId(l.root, targetGroupId);
    if (!leaf || l.groups[newId] || tab.id === "dashboard") return;
    detachTab(l, tab.id);
    l.tabs[tab.id] ??= tab;
    setFlag(l, tab.id, "hidden", false);
    l.groups[newId] = { id: newId, tabs: [tab.id] };
    l.root = insertPane(l.root, leaf, side, newId, { leaf: leafIdFor(newId), split: splitIdFor(newId) });
  });

/** Fractions of one split, sent once when the sash is released. */
export const setSplitSizes = (splitId: string, sizes: number[]): LayoutOp =>
  op((l) => {
    const node = findNode(l.root, splitId);
    if (node?.type !== "split" || node.children.length !== sizes.length || !sizes.every((n) => n > 0)) return;
    const sum = sizes.reduce((a, b) => a + b, 0);
    const swap = (n: LayoutNode): LayoutNode => {
      if (n.type === "leaf") return n;
      return n.id === splitId ? { ...n, sizes: sizes.map((s) => s / sum) } : { ...n, children: n.children.map(swap) };
    };
    l.root = swap(l.root!);
  });

/** Double-click on a sash. */
export const evenSplit = (splitId: string): LayoutOp => op((l) => void (l.root = evenSizes(l.root, splitId)));
