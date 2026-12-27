import type { CommentThread } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useCommentFocus } from "./commentFocus";
import { surfaceKind } from "./surfaceKinds";
import { listState, useCommentsListStore } from "./useCommentsListStore";

/**
 * A list that covers the tool closes, so what opens under it can be seen. The only place that does: comment jumps
 * call it, and the subscription below does for everything else that is opened.
 */
export function uncover(scopeId: string): void {
  if (listState(scopeId).covering) useCommentsListStore.getState().patch(scopeId, { open: false, covering: false });
}

/** Close a covering list when something is opened under it. Returns the cleanup. */
export function installCommentCover(): () => void {
  return useWorkspaceStore.subscribe((s, prev) => {
    if (s.lastContentOpen && s.lastContentOpen !== prev.lastContentOpen) uncover(s.lastContentOpen.contextId);
  });
}

/** Open a thread's surface and ask it to select the thread. No-op for a kind that isn't registered. */
export function jumpToComment(t: CommentThread): void {
  const kind = surfaceKind(t.target.kind);
  if (!kind) return;
  uncover(t.scopeId);
  kind.open(t);
  useCommentFocus.getState().focus(t.id);
}
