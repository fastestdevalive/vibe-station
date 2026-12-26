import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiInstance } from "@/api";
import type { CommentMessage } from "@/api/types";
import { useScopeThreads } from "../data/commentSelectors";
import { ticksRunning } from "../data/tickQueue";
import { useCommentStore } from "../data/useCommentStore";
import { jumpToComment } from "../data/commentJump";
import { useWorkspaceStore, DEFAULT_WORKTREE_LAYOUT, effectiveToolTab } from "@/hooks/useStore";
import { isToolPanelShown } from "@/lib/toolsPaneView";
import { RICH_SEND_MAX_COMMENTS } from "../data/limits";
import { listState, useCommentsListStore } from "../data/useCommentsListStore";
import { useCommentCount } from "../data/commentSelectors";
import { CommentRows } from "../surface";
import { LIMIT_TEXT } from "../surface/useCommentSend";
import { composerBatch } from "../surface/composerBatch";
import { attachComments, commentErrorText, commentsMovedOn } from "../data/threadActions";
import { useSessionCommentScope } from "../data/useSessionCommentScope";
import { fetchCommentScope, useCommentScopeLoad } from "../data/useCommentsSync";

const versionOf = (m: CommentMessage) => `${m.id}@${m.updatedAt}`;

/** The comments one send takes. */
export interface ComposerSend {
  ids: string[];
  /** The send went through: hide these rows until the daemon moves them on. */
  drop(): void;
}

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
  const openCount = useCommentCount(scope?.scopeId);
  const batch = useMemo(() => composerBatch(threads, sessionId), [threads, sessionId]);
  const attachedIds = useMemo(() => batch.attached.map((r) => r.thread.id), [batch]);

  const taking = useCallback((rows: ReturnType<typeof composerBatch>["attached"]): ComposerSend => {
    const versions = rows.map((r) => versionOf(r.draft));
    return { ids: rows.map((r) => r.thread.id), drop: () => setSent((prev) => new Set([...prev, ...versions])) };
  }, []);
  const current = useMemo(() => taking(batch.attached), [taking, batch]);

  const refetchIfMoved = useCallback(
    (e: unknown) => {
      if (scope && commentsMovedOn(e)) void fetchCommentScope(api, scope.scopeKind, scope.scopeId);
    },
    [api, scope],
  );

  /**
   * Ticks still being written: `null` when there are none. Else the batch as the daemon has it afterwards, or `null`
   * from the promise when a write failed or the batch got too big (the reason is shown).
   */
  const settle = useCallback((): Promise<ComposerSend | null> | null => {
    const running = scope && ticksRunning(scope.scopeId);
    if (!scope || !running) return null;
    return running.then((ok) => {
      if (!ok) {
        setError(listState(scope.scopeId).tickError ?? "Couldn't attach the comments.");
        return null;
      }
      const rows = composerBatch(useCommentStore.getState().byScope[scope.scopeId]?.threads ?? [], sessionId).attached;
      if (rows.length > RICH_SEND_MAX_COMMENTS) {
        setError(LIMIT_TEXT);
        return null;
      }
      return taking(rows);
    });
  }, [scope, sessionId, taking]);

  const attach = useCallback(
    (to: string | null) => {
      if (!scope) return;
      setError(null);
      useCommentsListStore.getState().patch(scope.scopeId, { terminalPick: null });
      const run = async () => {
        // A tick written after this would undo it.
        const running = ticksRunning(scope.scopeId);
        if (running && !(await running)) {
          setError(listState(scope.scopeId).tickError ?? "Couldn't attach the comments.");
          return;
        }
        await attachComments(api, scope, to);
      };
      run().catch((e: unknown) => setError(commentErrorText(e, "Couldn't attach the comments.")));
    },
    [api, scope],
  );

  /** "Show all": open the pane and the comment list, or close the list again. */
  const showAll = useCallback(() => {
    if (!scope) return;
    const ws = useWorkspaceStore.getState();
    const id = scope.scopeId;
    const open = !isToolPanelShown(ws) || !listState(id).open;
    if (open) {
      const layout = ws.layoutByWorktree[id] ?? DEFAULT_WORKTREE_LAYOUT;
      ws.revealToolsPane(id, effectiveToolTab(layout.toolPanelTab));
    }
    useCommentsListStore.getState().patch(id, { open });
  }, [scope]);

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
        openCount={openCount}
        onShowAll={showAll}
        pictureUrl={(id) => api.commentPictureUrl(scope.scopeId, scope.scopeKind, id)}
      />
    ) : undefined;

  return {
    attachedIds,
    /** Too many attached for one message: sending is off and this says why. */
    limit: attachedIds.length > RICH_SEND_MAX_COMMENTS ? LIMIT_TEXT : null,
    current,
    settle,
    refetchIfMoved,
    rows,
    error,
    clearError: useCallback(() => setError(null), []),
    setError,
  };
}
