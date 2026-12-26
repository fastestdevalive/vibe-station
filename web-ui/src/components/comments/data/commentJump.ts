import type { CommentThread } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useCommentFocus } from "./commentFocus";
import { surfaceKind } from "./surfaceKinds";
import { listState, useCommentsListStore } from "./useCommentsListStore";

/**
 * A list that covers the tool closes, so what opens under it can be seen. The only place that does: comment jumps
 * call it, and the subscription below does for everything else the user opens.
 */
export function uncover(scopeId: string): void {
  if (listState(scopeId).covering) useCommentsListStore.getState().patch(scopeId, { open: false, covering: false });
}

useWorkspaceStore.subscribe((s, prev) => {
  if (s.contentOpenSeq === prev.contentOpenSeq) return;
  const context = s.activeWorktreeId ?? s.activeDirectContextId;
  if (context) uncover(context);
});

/** Open a thread's surface and ask it to select the thread. No-op for a kind that isn't registered. */
export function jumpToComment(t: CommentThread): void {
  const kind = surfaceKind(t.target.kind);
  if (!kind) return;
  uncover(t.scopeId);
  kind.open(t);
  useCommentFocus.getState().focus(t.id);
}
