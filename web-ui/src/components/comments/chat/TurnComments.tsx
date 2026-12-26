import type { ApiInstance } from "@/api";
import type { SentComments } from "@/api/types";
import { jumpToComment } from "../data/commentJump";
import { useScopeThreads } from "../data/commentSelectors";
import { SentCommentsCard } from "../surface";
import { useSessionCommentScope } from "../data/useSessionCommentScope";
import { useCommentScopeLoad } from "../data/useCommentsSync";

/** The comments a sent turn carried, with each pin's state now. */
export function TurnComments({
  api,
  sessionId,
  comments,
}: {
  api: ApiInstance;
  sessionId: string;
  comments: SentComments;
}) {
  const scope = useSessionCommentScope(sessionId);
  useCommentScopeLoad(api, scope?.scopeKind ?? "worktree", scope?.scopeId);
  const threads = useScopeThreads(scope?.scopeId);
  return (
    <SentCommentsCard
      comments={comments}
      threads={threads}
      onOpen={(id) => {
        const t = threads.find((x) => x.id === id);
        if (t) jumpToComment(t);
      }}
      pictureUrl={(id) => (scope ? api.commentPictureUrl(scope.scopeId, scope.scopeKind, id) : "")}
    />
  );
}
