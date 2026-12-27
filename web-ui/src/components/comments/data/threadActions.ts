import type { ApiInstance } from "@/api";
import { ReviewApiError } from "@/api/errors";
import type { ArtifactScopeKind, CommentTarget, CommentThread, TerminalDelivery } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { copyText } from "@/lib/copyText";
import { createProjectDirectDraft } from "@/lib/projectDraft";
import { randomId } from "@/lib/uuid";
import type { ThreadActions } from "../surface";
import { RICH_SEND_MAX_COMMENTS } from "./limits";
import { useCommentStore } from "./useCommentStore";
import { fetchCommentScope } from "./useCommentsSync";

/** The comment scope an action acts on (a worktree, or the project of a direct session). */
export interface CommentScope {
  scopeKind: ArtifactScopeKind;
  scopeId: string;
}

/** Shown where single ticks need a newer daemon. */
export const RESTART_NOTE = "Restart vibe-station to tick single comments";

/** The daemon is too old to attach a subset. */
export class SubsetUnsupportedError extends Error {}

/** Another window changed the ticks: refetch, keep the typed text, let the user send again. */
export const commentsMovedOn = (e: unknown): boolean =>
  e instanceof ReviewApiError && (e.code === "comments_changed" || e.code === "not_attached");

const uploadFailures = new WeakSet<object>();

/** `create` failed on the picture: nothing was saved, and saving without the picture may work. */
export const isPictureUploadError = (e: unknown): boolean => typeof e === "object" && e !== null && uploadFailures.has(e);

export function commentErrorText(e: unknown, fallback = "Couldn’t save the comment."): string {
  if (e instanceof SubsetUnsupportedError) return RESTART_NOTE;
  if (isPictureUploadError(e)) return `Couldn’t upload the picture: ${saveErrorText(e, "check the connection.")}`;
  return saveErrorText(e, fallback);
}

function saveErrorText(e: unknown, fallback: string): string {
  if (e instanceof ReviewApiError) {
    switch (e.code) {
      case "cap_reached":
        return "Comment limit reached. Resolve or delete some first.";
      case "text_too_long":
        return "This comment is too long (8 KB max).";
      case "quote_too_long":
        return "The quoted text is too long.";
      case "invalid_target":
        return "Couldn’t anchor this comment.";
      case "comments_changed":
      case "not_attached":
        return "Some comments changed, review and send again";
      case "comments_too_large":
        return e.info.unit === "bytes"
          ? "Too much for one message. Untick some."
          : `${RICH_SEND_MAX_COMMENTS} comments at most in one message. Untick some.`;
      case "delivery_in_flight":
        return "A send to this agent is already in progress";
      case "delivery_pasting":
        return "Already pasting, it can't be cancelled now";
      case "TERMINAL_DELIVERY_UNSUPPORTED":
        return "This agent can't take comments in its terminal";
      case "cannot_attach":
        return "This agent can't take attached comments";
      case "sending":
        return "This comment is being sent";
    }
  }
  return apiErrorText(e, fallback);
}

/** Card actions. The response of each verb is applied at once; the event follows. */
export function threadActions(api: ApiInstance, onError: (message: string) => void): ThreadActions {
  const store = () => useCommentStore.getState();
  const fail = (e: unknown) => onError(commentErrorText(e));
  return {
    resolve: (id) => void api.resolveCommentThread(id).then(store().upsertThread, fail),
    reopen: (id) => void api.reopenCommentThread(id).then(store().upsertThread, fail),
    putDraft: (id, text) => api.putCommentDraft(id, text).then(store().upsertThread),
    deleteDraft: (id) => void api.deleteCommentDraft(id).catch(fail),
  };
}

export interface NewComment {
  /** Thread id, minted by the caller and reused by every retry: create is idempotent by it. */
  id: string;
  target: CommentTarget;
  text: string;
  picture?: Blob | null;
  openedBy?: string;
}

/** The text as the daemon stores it: `strip_control_chars` in `vst-types/src/comment_format.rs`. */
const storedText = (text: string) =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Save a new comment: the picture first, then the thread. Safe to call again after a failure. */
export async function createComment(api: ApiInstance, scope: CommentScope, c: NewComment): Promise<CommentThread> {
  // The error is marked, not wrapped: callers that match on the error itself keep working.
  const upload = (picture: Blob) =>
    api.uploadCommentPicture(scope.scopeId, scope.scopeKind, picture).catch((e: unknown) => {
      if (typeof e === "object" && e !== null) uploadFailures.add(e);
      throw e;
    });
  const pictureId = c.picture ? (await upload(c.picture)).pictureId : undefined;
  const created = await api.createCommentThread(scope.scopeId, scope.scopeKind, {
    id: c.id,
    target: c.target,
    text: c.text,
    ...(pictureId ? { pictureId } : {}),
    ...(c.openedBy ? { openedBy: c.openedBy } : {}),
  });
  // A retry after a lost answer finds the thread already there, with the first text: a draft, or already sent
  // (then this starts a draft reply). It refuses while that one is being sent.
  const text = storedText(c.text);
  const saved = created.messages.some((m) => m.author === "user" && m.text === text);
  const thread = saved ? created : await api.putCommentDraft(created.id, c.text);
  useCommentStore.getState().upsertThread(thread);
  return thread;
}

/**
 * Attach (or detach, `null`) just these comments. Throws `SubsetUnsupportedError` when the daemon cannot (no
 * capability, empty list, 404/405 or a non-JSON reply). Never falls back to `attach`. No refetch.
 */
export async function attachSome(
  api: ApiInstance,
  scope: CommentScope,
  sessionId: string | null,
  threadIds: string[],
): Promise<void> {
  const store = () => useCommentStore.getState();
  if (!threadIds.length || store().byScope[scope.scopeId]?.attachByIds !== true) throw new SubsetUnsupportedError();
  try {
    await api.attachSomeCommentThreads(scope.scopeId, scope.scopeKind, sessionId, threadIds);
  } catch (e) {
    if (e instanceof ReviewApiError && (e.status === 404 || e.status === 405)) {
      store().markSubsetUnsupported(scope.scopeId);
      throw new SubsetUnsupportedError();
    }
    throw e;
  }
}

/**
 * Move unsent comments to `sessionId`, or detach with `null`: every one of the scope, or only `threadIds`.
 */
export async function attachComments(
  api: ApiInstance,
  scope: CommentScope,
  sessionId: string | null,
  threadIds?: string[],
): Promise<void> {
  if (threadIds) await attachSome(api, scope, sessionId, threadIds);
  else await api.attachCommentThreads(scope.scopeId, scope.scopeKind, sessionId);
  await fetchCommentScope(api, scope.scopeKind, scope.scopeId);
}

/** Send to a Rich Chat agent: one turn carrying the attached drafts. The rows stay, as sent. */
export async function sendToRichChat(api: ApiInstance, sessionId: string, threadIds: string[]): Promise<void> {
  // Like Enter: the daemon steers a running turn when it can, else queues.
  await api.sendChat(sessionId, "", undefined, undefined, undefined, threadIds);
}

/** Send to a Terminal agent: a delivery the daemon pastes once the agent is ready. */
export async function sendToTerminal(
  api: ApiInstance,
  scope: CommentScope,
  sessionId: string,
  threadIds: string[],
): Promise<void> {
  const res = await api.createTerminalDelivery(scope.scopeId, scope.scopeKind, {
    terminalDeliveryId: randomId(),
    sessionId,
    threadIds: threadIds,
  });
  useCommentStore.getState().applyDelivery(res.delivery);
}

/** Retry a timed out or failed Terminal send over the comments that are still drafts (a new delivery id). */
export async function retryDelivery(api: ApiInstance, scope: CommentScope, d: TerminalDelivery): Promise<void> {
  const rows = useCommentStore.getState().byScope[scope.scopeId]?.threads ?? [];
  const ids = d.threadIds.filter((id) => rows.some((t) => t.id === id && t.messages.some((m) => m.state === "draft")));
  await sendToTerminal(api, scope, d.sessionId, ids);
  useCommentStore.getState().dropDelivery(scope.scopeId, d.id);
}

/** Copy as text: the daemon renders the block; nothing is marked sent. */
export async function copyAsText(api: ApiInstance, scope: CommentScope, threadIds: string[]): Promise<boolean> {
  const res = await api.renderCommentThreads(scope.scopeId, scope.scopeKind, { threadIds });
  return copyText(res.text);
}

/**
 * "New agent…": a draft agent with `ids` attached (omitted: every unsent comment). Nothing starts until the user
 * presses Start.
 */
export async function newAgentWithComments(api: ApiInstance, scope: CommentScope, ids?: string[]): Promise<void> {
  const draft =
    scope.scopeKind === "project"
      ? await createProjectDirectDraft(api, scope.scopeId)
      : await api.createDraftSession({
          target: "worktree",
          worktreeId: scope.scopeId,
          type: "agent",
          draftConfig: { entryPoint: "tab" },
        });
  if (scope.scopeKind !== "project") useServerStore.getState().applySessionCreated(draft);
  await attachComments(api, scope, draft.id, ids?.length ? ids : undefined);
  useWorkspaceStore.getState().setActiveSession(draft.id);
}
