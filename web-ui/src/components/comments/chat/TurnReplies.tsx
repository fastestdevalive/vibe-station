import type { ApiInstance } from "@/api";
import { jumpToComment } from "../data/commentJump";
import { useScopeThreads } from "../data/commentSelectors";
import { AgentRepliesCard } from "../surface";
import { threadActions } from "../data/threadActions";
import { useSessionCommentScope } from "../data/useSessionCommentScope";
import { useCommentScopeLoad } from "../data/useCommentsSync";

/** The comments the agent answered in one turn, read from the threads. Renders nothing when there are none. */
export function TurnReplies({ api, sessionId, turnId }: { api: ApiInstance; sessionId: string; turnId: string }) {
  const scope = useSessionCommentScope(sessionId);
  useCommentScopeLoad(api, scope?.scopeKind ?? "worktree", scope?.scopeId);
  const threads = useScopeThreads(scope?.scopeId);
  return (
    <AgentRepliesCard
      threads={threads}
      sessionId={sessionId}
      turnId={turnId}
      onOpen={(id) => {
        const t = threads.find((x) => x.id === id);
        if (t) jumpToComment(t);
      }}
      onReply={(id, text) => threadActions(api, () => {}).putDraft(id, text)}
      pictureUrl={(id) => (scope ? api.commentPictureUrl(scope.scopeId, scope.scopeKind, id) : "")}
    />
  );
}
