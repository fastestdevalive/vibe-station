import { effectiveToolTab, isFilesLeftPaneOpen, type ToolTab, type WorkspaceState } from "@/hooks/useStore";

/**
 * What a context's tools pane shows, read straight from the store: the ONE rule shared by `ToolPanel` (which renders
 * it) and `Layout` (which runs the tools pane machine on it in the same render, see `toolsPaneMachine.ts`).
 */

/** The docked list (Files list / VCS commit list) is open. */
export function toolsListOpen(s: WorkspaceState, wt: string, tab: ToolTab): boolean {
  const t = effectiveToolTab(tab);
  if (t === "vcs") return s.vcsSidebarVisibleByWorktree[wt] ?? true;
  return t === "files" && isFilesLeftPaneOpen(s.fileTreeVisible, s.filesLeftPaneMode[wt] ?? "tree");
}

/** The content column has something to show: an open file tab / peek (Files) or an open commit (VCS). */
export function toolsHasContent(s: WorkspaceState, wt: string, tab: ToolTab): boolean {
  const t = effectiveToolTab(tab);
  if (t === "vcs") return s.vcsSelectedCommitByWorktree[wt] != null;
  if (t === "files") return (s.openFileTabsByWorktree[wt]?.length ?? 0) > 0 || s.peekFile?.worktreeId === wt;
  return true;
}
