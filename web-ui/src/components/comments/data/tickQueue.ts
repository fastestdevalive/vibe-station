// Tick writes are optimistic and go out one at a time per scope, in the order pressed.
import type { ApiInstance } from "@/api";
import { attachSome, commentErrorText, type CommentScope } from "./threadActions";
import { listState, useCommentsListStore } from "./useCommentsListStore";
import { fetchCommentScope } from "./useCommentsSync";

interface Queue {
  items: { threadId: string; sessionId: string | null }[];
  running: Promise<boolean> | null;
}

const queues = new Map<string, Queue>();

async function drain(api: ApiInstance, scope: CommentScope, q: Queue): Promise<boolean> {
  const list = () => useCommentsListStore.getState();
  try {
    for (;;) {
      const next = q.items.shift();
      if (next) {
        await attachSome(api, scope, next.sessionId, [next.threadId]);
        continue;
      }
      await fetchCommentScope(api, scope.scopeKind, scope.scopeId);
      // Toggled again while the list was loading: keep going.
      if (!q.items.length) break;
    }
    list().patch(scope.scopeId, { pendingTicks: {} });
    return true;
  } catch (e) {
    q.items.length = 0;
    list().patch(scope.scopeId, { pendingTicks: {}, tickError: commentErrorText(e, "Couldn't attach the comments.") });
    await fetchCommentScope(api, scope.scopeKind, scope.scopeId);
    return false;
  } finally {
    q.running = null;
    // Pressed after a failure, while the recovery refetch ran.
    if (q.items.length) q.running = drain(api, scope, q);
  }
}

/** Attach (or, with `null`, detach) one comment: shown at once, written in turn. */
export function enqueueTick(api: ApiInstance, scope: CommentScope, threadId: string, sessionId: string | null): void {
  let q = queues.get(scope.scopeId);
  if (!q) {
    q = { items: [], running: null };
    queues.set(scope.scopeId, q);
  }
  const pendingTicks = { ...listState(scope.scopeId).pendingTicks, [threadId]: sessionId };
  useCommentsListStore.getState().patch(scope.scopeId, { pendingTicks, tickError: null });
  q.items.push({ threadId, sessionId });
  q.running ??= drain(api, scope, q);
}

/** The write under way, if any: for a caller that must not wait a turn when there is none. */
export function ticksRunning(scopeId: string): Promise<boolean> | null {
  return queues.get(scopeId)?.running ?? null;
}

/** Resolves once every queued tick is written; `false` = one failed. */
export function ticksSettled(scopeId: string): Promise<boolean> {
  return queues.get(scopeId)?.running ?? Promise.resolve(true);
}
