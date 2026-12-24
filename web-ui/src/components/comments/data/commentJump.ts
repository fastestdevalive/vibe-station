import type { CommentThread } from "@/api/types";
import { useCommentFocus } from "./commentFocus";
import { surfaceKind } from "./surfaceKinds";

/** Open a thread's surface and ask it to select the thread. No-op for a kind that isn't registered. */
export function jumpToComment(t: CommentThread): void {
  const kind = surfaceKind(t.target.kind);
  if (!kind) return;
  kind.open(t);
  useCommentFocus.getState().focus(t.id);
}
