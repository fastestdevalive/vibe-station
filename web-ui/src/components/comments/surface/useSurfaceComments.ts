import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiInstance } from "@/api";
import type { CommentTarget, CommentThread, TargetKind } from "@/api/types";
import { useCommentFocus } from "../data/commentFocus";
import { useScopeThreads } from "../data/commentSelectors";
import { createComment, threadActions, type CommentScope, type NewComment } from "../data/threadActions";
import { useUnfinishedStore } from "../data/unfinished";
import { useCommentStore } from "../data/useCommentStore";
import { useCommentScopeLoad } from "../data/useCommentsSync";
import type { NotFinished } from "./types";
import { describeTarget } from "./describe";
import type { ThreadActions } from "./types";

/** A "Not finished" comment: the shown parts (`NotFinished`), plus what `useSurfaceBox().resume` needs. */
export interface UnfinishedComment extends NotFinished {
  threadId: string;
  target: CommentTarget;
  picture: Blob | null;
}

export interface UnfinishedComments {
  items: readonly UnfinishedComment[];
  /** Keep typed text that left the screen (`useSurfaceBox`'s `onAbandon`). Empty text is dropped. */
  keep(box: { threadId: string; target: CommentTarget | null; picture: Blob | null; text: string }): void;
  discard(threadId: string): void;
}

export interface SurfaceComments {
  /** Threads of this surface, resolved ones included, by number. */
  threads: readonly CommentThread[];
  /** The number a new comment will get. */
  nextNumber: number;
  actions: ThreadActions;
  /** Uploads the picture, then creates the thread. Rejects with the text untouched: call again to retry.
   *  `isPictureUploadError` tells a failed picture from a failed save; `commentErrorText` words both. */
  create(comment: NewComment): Promise<CommentThread>;
  unfinished: UnfinishedComments;
  /** A thread another part of the app asked to see; select it, then `clearWantedThread`. */
  wantedThread: CommentThread | null;
  clearWantedThread(): void;
  /** A card action failed. */
  error: string | null;
  clearError(): void;
}

/** Pictures of unfinished comments: in memory only, so a reload keeps the text without them. */
const keptPictures = new Map<string, Blob>();

const keyOf = (t: CommentTarget): string | null => (t.kind === "text" ? t.path : t.kind === "unknown" ? null : t.key);

/** The comments of one surface tab: the `kind` and `key` of its `CommentSurface`. */
export function useSurfaceComments(api: ApiInstance, scope: CommentScope, kind: TargetKind, key: string): SurfaceComments {
  const { scopeId, scopeKind } = scope;
  useCommentScopeLoad(api, scopeKind, scopeId);
  const all = useScopeThreads(scopeId);
  const threads = useMemo(() => all.filter((t) => t.target.kind === kind && t.key === key), [all, kind, key]);
  const nextNumber = useCommentStore((s) => s.byScope[scopeId]?.nextNumber ?? 1);
  const [error, setError] = useState<string | null>(null);
  const actions = useMemo(() => threadActions(api, setError), [api]);

  const stored = useUnfinishedStore((s) => s.items);
  const items = useMemo(
    () =>
      stored
        .filter((u) => u.scopeId === scopeId && u.target.kind === kind && u.key === key)
        .map((u) => ({
          id: u.id,
          threadId: u.id,
          label: describeTarget(u.target),
          text: u.text,
          target: u.target,
          picture: keptPictures.get(u.id) ?? null,
        })),
    [stored, scopeId, kind, key],
  );
  const discard = useCallback((threadId: string) => {
    keptPictures.delete(threadId);
    useUnfinishedStore.getState().remove(threadId);
  }, []);
  const keep = useCallback<UnfinishedComments["keep"]>(
    (box) => {
      // Filed under the target's own key: the tab may already show something else.
      const at = box.target && keyOf(box.target);
      const text = box.text.trim();
      if (!text) return discard(box.threadId);
      if (!box.target || !at) return;
      if (box.picture) keptPictures.set(box.threadId, box.picture);
      useUnfinishedStore.getState().keep({ id: box.threadId, scopeId, key: at, target: box.target, text });
    },
    [scopeId, discard],
  );

  const create = useCallback(
    async (comment: NewComment) => {
      const entry = () => useUnfinishedStore.getState().items.find((u) => u.id === comment.id)?.text;
      const before = entry();
      const thread = await createComment(api, { scopeKind, scopeId }, comment);
      // Text typed since Add stays unfinished. An entry nothing touched is what was just saved, or older.
      const now = entry();
      if (now === undefined || now === before || now === comment.text.trim()) discard(comment.id);
      return thread;
    },
    [api, scopeKind, scopeId, discard],
  );

  const wanted = useCommentFocus((s) => s.threadId);
  const wantedThread = useMemo(() => threads.find((t) => t.id === wanted) ?? null, [threads, wanted]);
  const clearWantedThread = useCallback(() => useCommentFocus.getState().focus(null), []);
  const clearError = useCallback(() => setError(null), []);

  // An action's error belongs to the content it happened on.
  useEffect(() => setError(null), [scopeId, key]);

  return {
    threads,
    nextNumber,
    actions,
    create,
    unfinished: useMemo(() => ({ items, keep, discard }), [items, keep, discard]),
    wantedThread,
    clearWantedThread,
    error,
    clearError,
  };
}
