import type { CommentThread } from "@/api/types";

/**
 * Only the view a comment was written in takes an outside request: a diff comment its diff scope, any other text
 * comment the plain file. Rendered-report text belongs to its frame (`FrameComments`).
 */
export function inMatchingView(t: Pick<CommentThread, "target" | "key">, path: string, viewScope: string): boolean {
  if (t.target.kind !== "text" || t.target.surface === "html" || t.key !== path) return false;
  return viewScope === (t.target.surface === "diff" ? t.target.diff?.scope : "none");
}
