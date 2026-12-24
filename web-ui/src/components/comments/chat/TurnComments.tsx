import { useState } from "react";
import type { ApiInstance } from "@/api";
import type { SentComments } from "@/api/types";
import { jumpToComment } from "../data/commentJump";
import { useScopeThreads } from "../data/commentSelectors";
import { SentCommentsCard } from "../surface";
import { commentErrorText } from "../data/threadActions";
import { useSessionCommentScope } from "../data/useSessionCommentScope";
import { useCommentScopeLoad } from "../data/useCommentsSync";

/** The comments a sent turn carried, with each pin's state now. */
export function TurnComments({
  api,
  sessionId,
  turnId,
  comments,
}: {
  api: ApiInstance;
  sessionId: string;
  turnId?: string;
  comments: SentComments;
}) {
  const scope = useSessionCommentScope(sessionId);
  useCommentScopeLoad(api, scope?.scopeKind ?? "worktree", scope?.scopeId);
  const threads = useScopeThreads(scope?.scopeId);
  const [note, setNote] = useState<string | null>(null);
  const restore = () => {
    if (!turnId) return;
    api.restoreTurnComments(sessionId, turnId).then(
      (r) => setNote(`${r.restored} restored`),
      (e: unknown) => setNote(commentErrorText(e, "Couldn't restore the comments.")),
    );
  };
  return (
    <>
      <SentCommentsCard
        comments={comments}
        threads={threads}
        onOpen={(id) => {
          const t = threads.find((x) => x.id === id);
          if (t) jumpToComment(t);
        }}
        {...(turnId ? { onRestore: restore } : {})}
        pictureUrl={(id) => (scope ? api.commentPictureUrl(scope.scopeId, scope.scopeKind, id) : "")}
      />
      {note ? (
        <span className="comment-footer__note" role="status">
          {note}
        </span>
      ) : null}
    </>
  );
}
