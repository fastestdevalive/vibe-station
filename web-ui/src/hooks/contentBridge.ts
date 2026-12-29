/**
 * Keeps the checkout's open files (`useStore`, the daemon's `openFiles`) and the base's split tabs in step (Q1):
 *
 *  - store -> layout: every file open (tree, search, links, Quick Open, LSP jumps) also opens a tab in a split.
 *  - layout -> store: `activeFilePath` follows the focused file tab (Outline / References); pinned file tabs are
 *    reported as open, and closed ones as closed (not in a space: its tabs are not the checkout's).
 *
 * Inactive on phones and while no base is on screen.
 */
import { isArtifactTabPath } from "@/lib/artifactTabPath";
import { baseKey, diffTab, fileTab, type BaseLayoutV1, type CheckoutRef, type TabDescriptor } from "@/lib/baseLayout";
import { openContent } from "@/lib/openContent";
import { isSplitContent, useToolsBaseStore } from "@/lib/toolsPaneView";
import { useServerStore } from "@/hooks/useServerStore";
import { setPreviewSlot, useWorkspaceStore, type WorkspaceState, contextKey, isVibeContext } from "@/hooks/useStore";
import { viewOfTab } from "@/lib/baseViews";
import { getBaseView, getFocusedTab, getFullBaseView, useBaseLayoutStore } from "@/store/baseLayoutStore";

let pinNext = false;
let suppressStoreOpen = false;
/** The next file open is a permanent tab (ctrl-click, `vst open`), not the reusable preview one. */
export function pinNextOpen(): void {
  pinNext = true;
}

/** Run `fn` without letting `contentBridge`'s store subscription open a duplicate/diff tab. */
export function withoutStoreFileOpen(fn: () => void): void {
  const prev = suppressStoreOpen;
  suppressStoreOpen = true;
  try {
    fn();
  } finally {
    suppressStoreOpen = prev;
  }
}

export function checkoutOf(contextId: string): CheckoutRef {
  if (isVibeContext(contextId)) {
    return { kind: "vibe", id: contextId };
  }
  const isWorktree = useServerStore.getState().worktrees.some((w) => w.id === contextId);
  return { kind: isWorktree ? "worktree" : "project", id: contextId };
}

type FileLikeTab = Extract<TabDescriptor, { kind: "file" | "diff" }>;
const isFileLike = (t: TabDescriptor | null | undefined): t is FileLikeTab =>
  !!t && (t.kind === "file" || t.kind === "diff") && "path" in t && "checkout" in t;

/** Pinned file tabs of a view, by tab id. */
function pinnedFiles(view: BaseLayoutV1): Map<string, FileLikeTab> {
  const out = new Map<string, FileLikeTab>();
  for (const t of Object.values(view.tabs)) {
    if (isFileLike(t) && t.kind === "file" && !t.preview) out.set(t.id, t);
  }
  return out;
}

/**
 * Splits: a preview open overwrites only the entry of a file shown as a preview tab here, the tab the layout is about
 * to replace. A file pinned in any loaded layout keeps its entry, and so does a preview an agent's view holds: files
 * open in shared splits.
 */
function previewSlot(contextId: string, tabs: string[], activeIdx: number): number {
  const base = useToolsBaseStore.getState().base;
  if (!base || !isSplitContent()) return activeIdx >= 0 && activeIdx < tabs.length ? activeIdx : -1;
  const previews = new Set<string>();
  const pinned = new Set<string>();
  const here = baseKey(base);
  for (const { ref } of Object.values(useBaseLayoutStore.getState().entries)) {
    const layout = getFullBaseView(ref);
    if (!layout) continue;
    for (const t of Object.values(layout.tabs)) {
      if (!isFileLike(t) || t.checkout.id !== contextId) continue;
      if (!t.preview || viewOfTab(layout, t.id) !== null) pinned.add(t.path);
      else if (baseKey(ref) === here) previews.add(t.path);
    }
  }
  const free = (path: string | undefined) => path !== undefined && previews.has(path) && !pinned.has(path);
  return free(tabs[activeIdx]) ? activeIdx : tabs.findIndex(free);
}

/** The open intent (if any) behind a store change: which context's file, and whether it is new to the list. */
export function openIntent(s: WorkspaceState, prev: WorkspaceState): { contextId: string; path: string } | null {
  if (s.lastFileByWorktree === prev.lastFileByWorktree || !s.activeFilePath) return null;
  const path = s.activeFilePath;
  const current = contextKey(s);
  const keys = Object.keys(s.lastFileByWorktree).filter((k) => s.lastFileByWorktree[k] === path);
  const contextId =
    keys.find((k) => prev.lastFileByWorktree[k] !== path) ?? (current && keys.includes(current) ? current : keys[0]);
  if (!contextId) return null;
  // Closing a tab also moves `lastFile` (to the neighbour): not an open.
  const len = (st: WorkspaceState) => st.openFileTabsByWorktree[contextId]?.length ?? 0;
  if (len(s) < len(prev)) return null;
  return { contextId, path };
}

export function installContentBridge(): () => void {
  let syncing = false;
  let seenKey = "";
  let seenPinned = new Map<string, FileLikeTab>();
  let seenFocus = "";

  const fromLayout = () => {
    const base = useToolsBaseStore.getState().base;
    if (!base || !isSplitContent()) return;
    const view = getBaseView(base);
    if (!view) return;
    const key = baseKey(base);
    const pinned = pinnedFiles(view);
    const focus = getFocusedTab(base);
    const focusKey = `${key}|${focus?.id ?? ""}`;
    const sameBase = key === seenKey;
    const before = seenPinned;
    const focusChanged = focusKey !== seenFocus;
    seenKey = key;
    seenPinned = pinned;
    seenFocus = focusKey;

    syncing = true;
    try {
      if (sameBase) {
        for (const [id, tab] of pinned) {
          if (before.has(id) || tab.kind !== "file") continue;
          const st = useWorkspaceStore.getState();
          const external = st.peekFile?.external && st.peekFile.path === tab.path;
          if (external || (st.openFileTabsByWorktree[tab.checkout.id] ?? []).includes(tab.path)) continue;
          st.openFileTabNew(tab.checkout.id, tab.path, { activate: false, scope: tab.checkout.kind });
        }
        if (base.kind !== "space") {
          for (const [id, tab] of before) {
            if (view.tabs[id]) continue;
            const st = useWorkspaceStore.getState();
            const idx = (st.openFileTabsByWorktree[tab.checkout.id] ?? []).indexOf(tab.path);
            if (idx >= 0) st.closeFileTab(tab.checkout.id, idx);
          }
        }
      }
      if (focusChanged && isFileLike(focus)) {
        const st = useWorkspaceStore.getState();
        if (st.activeFilePath !== focus.path) {
          const idx = (st.openFileTabsByWorktree[focus.checkout.id] ?? []).indexOf(focus.path);
          useWorkspaceStore.setState({
            activeFilePath: focus.path,
            ...(idx >= 0
              ? { activeFileTabIdxByWorktree: { ...st.activeFileTabIdxByWorktree, [focus.checkout.id]: idx } }
              : {}),
          });
        }
      }
    } finally {
      syncing = false;
    }
  };

  setPreviewSlot(previewSlot);
  const unStore = useWorkspaceStore.subscribe((s, prev) => {
    if (syncing || suppressStoreOpen || !isSplitContent()) return;
    if (s.peekFile && s.peekFile !== prev.peekFile) {
      openContent(fileTab(checkoutOf(s.peekFile.worktreeId), s.peekFile.path, { preview: true }), { pin: false });
      return;
    }
    const intent = openIntent(s, prev);
    if (!intent) return;
    const pin = pinNext;
    pinNext = false;
    const diffScope = s.diffScopeByWorktree[intent.contextId];
    const checkout = checkoutOf(intent.contextId);
    const tab =
      (diffScope === "local" || diffScope === "branch") && !isArtifactTabPath(intent.path)
        ? diffTab(checkout, intent.path, { from: diffScope, preview: !pin })
        : fileTab(checkout, intent.path, { preview: !pin });
    openContent(tab, { pin });
  });
  const unLayout = useBaseLayoutStore.subscribe(() => {
    if (!syncing) fromLayout();
  });
  const unBase = useToolsBaseStore.subscribe(() => fromLayout());
  return () => {
    setPreviewSlot(null);
    unStore();
    unLayout();
    unBase();
  };
}
