import { useEffect } from "react";
import type { CommentThread } from "@/api/types";
import { DEFAULT_WORKTREE_LAYOUT, effectiveToolTab, useWorkspaceStore } from "@/hooks/useStore";
import { isToolPanelShown } from "@/lib/toolsPaneView";
import { useDevicesStore } from "@/store/devicesStore";
import { listState, useCommentsListStore, useScopeList } from "../data/useCommentsListStore";
import { groupKeyOf, UNFINISHED_KEY } from "./model";

/** A tab's count button: it opens the comment list at this tab's group, and pressed again closes it. */
export function useListToggle(scopeId: string, threads: readonly CommentThread[], unfinished: readonly unknown[]) {
  const { open, groupRequest } = useScopeList(scopeId);
  const first = threads.find((t) => !t.resolvedAt) ?? threads[0];
  const groupKey = first && !(unfinished.length && first.resolvedAt) ? groupKeyOf(first) : UNFINISHED_KEY;
  const listOpen = open && groupRequest?.groupKey === groupKey;
  const setListOpen = (next: boolean) => {
    const store = useCommentsListStore.getState();
    if (!next) return store.patch(scopeId, { open: false });
    if (document.fullscreenElement) void document.exitFullscreen?.();
    if (useDevicesStore.getState().surfaceId) useDevicesStore.getState().setSurface(null);
    const ws = useWorkspaceStore.getState();
    const layout = ws.layoutByWorktree[scopeId] ?? DEFAULT_WORKTREE_LAYOUT;
    ws.revealToolsPane(scopeId, effectiveToolTab(layout.toolPanelTab));
    // Only resolved ones here: show them.
    if (threads.length && !unfinished.length && threads.every((t) => t.resolvedAt)) store.patch(scopeId, { showResolved: true });
    store.openAtGroup(scopeId, groupKey);
  };
  // A closed pane shows no list, whatever the list remembers.
  const shown = useWorkspaceStore(isToolPanelShown);
  return { listOpen: listOpen && shown, setListOpen };
}

/** While a new-comment box is open its text isn't listed under "Not finished". */
export function useWritingMark(scopeId: string | null | undefined, writingId: string | null | undefined): void {
  useEffect(() => {
    if (!scopeId || !writingId) return;
    useCommentsListStore.getState().patch(scopeId, { writingId });
    return () => {
      if (listState(scopeId).writingId === writingId) useCommentsListStore.getState().patch(scopeId, { writingId: null });
    };
  }, [scopeId, writingId]);
}
