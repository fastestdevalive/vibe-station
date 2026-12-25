import { create } from "zustand";
import {
  DEFAULT_WORKTREE_LAYOUT,
  effectiveToolTab,
  isFilesLeftPaneOpen,
  useWorkspaceStore,
  type ToolTab,
  type WorkspaceState,
} from "@/hooks/useStore";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import type { BaseRef } from "@/lib/baseLayout";

/**
 * What a context's tools pane shows, read straight from the store: the ONE rule shared by `ToolPanel` (which renders
 * it) and `Layout` (which runs the tools pane machine on it in the same render, see `toolsPaneMachine.ts`).
 */

interface ToolsBaseState {
  /** The base on screen (set by the layout); null = no splits to open into, so the pane keeps its own preview. */
  base: BaseRef | null;
  /** Folder bases: contexts switched to "whole checkout" instead of the folder (keyed by `contextId:dir`). */
  wholeByKey: Record<string, boolean>;
  setWhole: (key: string, whole: boolean) => void;
}

export const useToolsBaseStore = create<ToolsBaseState>()((set) => ({
  base: null,
  wholeByKey: {},
  setWhole: (key, whole) => set((s) => ({ wholeByKey: { ...s.wholeByKey, [key]: whole } })),
}));

/** LAYOUT calls this with the base on screen (null when none). */
export function setToolsBase(base: BaseRef | null): void {
  const cur = useToolsBaseStore.getState().base;
  if (cur?.kind === base?.kind && cur?.id === base?.id && cur?.dir === base?.dir) return;
  useToolsBaseStore.setState({ base });
}

const isPhone = () => typeof window !== "undefined" && !!window.matchMedia?.(MOBILE_QUERY).matches;

/** Desktop with a base on screen: the tools pane is only a list and content opens as tabs in splits. */
export function isSplitContent(): boolean {
  return useToolsBaseStore.getState().base != null && !isPhone();
}

/** The tools pane of the current context is showing. */
export function isToolPanelShown(s: WorkspaceState): boolean {
  const key = s.activeWorktreeId ?? s.activeDirectContextId;
  return (key ? s.layoutByWorktree[key] : undefined)?.toolPanelVisible ?? DEFAULT_WORKTREE_LAYOUT.toolPanelVisible;
}

/**
 * A file was opened: put the tools pane on Files. With splits the file is a tab of its own, so a closed pane stays
 * closed; phones and other layouts show the file in the pane, so it opens. Not for "show me the tree" actions.
 */
export function showFilesTool(): void {
  const s = useWorkspaceStore.getState();
  if (!isSplitContent() || isToolPanelShown(s)) s.setToolPanelTab("files");
}

/** The docked list (Files list / VCS commit list / Devices) is open. */
export function toolsListOpen(s: WorkspaceState, wt: string, tab: ToolTab): boolean {
  const t = effectiveToolTab(tab);
  if (t === "vcs") return s.vcsSidebarVisibleByWorktree[wt] ?? true;
  if (t === "devices") return true;
  return t === "files" && isFilesLeftPaneOpen(s.fileTreeVisible, s.filesLeftPaneMode[wt] ?? "tree");
}

/** The content column has something to show: an open file tab / peek (Files), an open commit (VCS) or the Browser frame. */
export function toolsHasContent(s: WorkspaceState, wt: string, tab: ToolTab): boolean {
  const t = effectiveToolTab(tab);
  // With splits, everything opens as tabs: the pane is only a list.
  if (isSplitContent() && (t === "vcs" || t === "files" || t === "devices")) return false;
  if (t === "vcs") return s.vcsSelectedCommitByWorktree[wt] != null;
  if (t === "files") return (s.openFileTabsByWorktree[wt]?.length ?? 0) > 0 || s.peekFile?.worktreeId === wt;
  if (t === "browser") return true;
  return true;
}
