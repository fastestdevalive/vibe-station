import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiInstance } from "@/api";
import type { CommentMessage } from "@/api/types";
import { useScopeThreads } from "../data/commentSelectors";
import { jumpToComment } from "../data/commentJump";
import { CommentRows } from "../surface";
import { composerBatch } from "../surface/composerBatch";
import { attachComments, commentErrorText } from "../data/threadActions";
import { useSessionCommentScope } from "../data/useSessionCommentScope";
import { useCommentScopeLoad } from "../data/useCommentsSync";

const versionOf = (m: CommentMessage) => `${m.id}@${m.updatedAt}`;

/**
 * What one composer needs of the scope's comments: the drafts its next send takes (`attachedIds`) and the rows
 * above the input with Attach and Detach.
 */
export function useComposerComments(api: ApiInstance, sessionId: string) {
  const scope = useSessionCommentScope(sessionId);
  useCommentScopeLoad(api, scope?.scopeKind ?? "worktree", scope?.scopeId);
  const scopeThreads = useScopeThreads(scope?.scopeId);
  // Drafts this composer has just sent, until the daemon's event moves them on. Once it has, the entry goes,
  // so one that comes back as a draft (a cancelled turn) shows again.
  const [sent, setSent] = useState<ReadonlySet<string>>(new Set());
  const threads = useMemo(
    () => (sent.size ? scopeThreads.filter((t) => !t.messages.some((m) => m.state === "draft" && sent.has(versionOf(m)))) : scopeThreads),
    [scopeThreads, sent],
  );
  useEffect(() => {
    if (!sent.size) return;
    const drafts = new Set(scopeThreads.flatMap((t) => t.messages.filter((m) => m.state === "draft").map(versionOf)));
    if ([...sent].some((v) => !drafts.has(v))) setSent(new Set([...sent].filter((v) => drafts.has(v))));
  }, [scopeThreads, sent]);
  const [error, setError] = useState<string | null>(null);
  const batch = useMemo(() => composerBatch(threads, sessionId), [threads, sessionId]);
  const attachedIds = useMemo(() => batch.attached.map((r) => r.thread.id), [batch]);

  const dropSent = useCallback(
    () => setSent((prev) => new Set([...prev, ...batch.attached.map((r) => versionOf(r.draft))])),
    [batch],
  );

  const attach = useCallback(
    (to: string | null) => {
      if (!scope) return;
      setError(null);
      attachComments(api, scope, to).catch((e: unknown) => setError(commentErrorText(e, "Couldn't attach the comments.")));
    },
    [api, scope],
  );

  const rows =
    scope && (batch.attached.length || batch.loose.length) ? (
      <CommentRows
        threads={threads}
        sessionId={sessionId}
        onOpen={(id) => {
          const t = threads.find((x) => x.id === id);
          if (t) jumpToComment(t);
        }}
        onAttach={() => attach(sessionId)}
        onDetach={() => attach(null)}
        pictureUrl={(id) => api.commentPictureUrl(scope.scopeId, scope.scopeKind, id)}
      />
    ) : undefined;

  return {
    attachedIds,
    dropSent,
    rows,
    error,
    clearError: useCallback(() => setError(null), []),
    setError,
  };
}
