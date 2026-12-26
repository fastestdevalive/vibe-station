import { ApiError, parseErrorBody, ReviewApiError } from "./errors";
import type {
  ArtifactScopeKind,
  AttachCommentThreadsResponse,
  CommentErrorCode,
  CommentPictureResponse,
  CommentThread,
  CommentThreadListResponse,
  CommentThreadResponse,
  CreateCommentThreadRequest,
  CreateTerminalDeliveryRequest,
  CreateTerminalDeliveryResponse,
  DeleteCommentDraftResponse,
  RenderCommentThreadsRequest,
  RenderCommentThreadsResponse,
  RestoreCommentsResponse,
  TerminalReadiness,
  TerminalReadinessResponse,
  ThreadStatusFilter,
} from "./types";

interface Deps {
  baseUrl: () => string;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

const seg = (kind: ArtifactScopeKind) => (kind === "project" ? "projects" : "worktrees");
const enc = encodeURIComponent;
const JSON_HEADERS = { "Content-Type": "application/json" };

/** Turn a failed response into a `ReviewApiError` (`{ error, message, remaining?, limit?, unit? }`). */
export async function reviewFailure(res: Response): Promise<never> {
  const { code, message, fields: j } = parseErrorBody(await res.text(), res.statusText);
  const info: ReviewApiError["info"] = {};
  if (typeof j.remaining === "number") info.remaining = j.remaining;
  if (typeof j.limit === "number") info.limit = j.limit;
  if (j.unit === "comments" || j.unit === "bytes") info.unit = j.unit;
  // Account / permission refusals on these routes are `{ error: <message>, code, accountId? }` instead.
  if (typeof j.code === "string" && typeof j.error === "string") {
    const accountId = typeof j.accountId === "string" ? j.accountId : undefined;
    throw new ApiError(j.error, res.status, j.code, accountId);
  }
  throw new ReviewApiError(message, res.status, code as CommentErrorCode | undefined, info);
}

/** Parse a review route's JSON, mapping failures through `reviewFailure`. */
export async function parseReviewJson<T>(res: Response): Promise<T> {
  if (!res.ok) return reviewFailure(res);
  return res.json() as Promise<T>;
}

/**
 * Comment REST methods. Kept out of `client.ts` (over the size guideline); spread into the client
 * object, mirrored by `mockComments.ts`. Every failure is a `ReviewApiError` with the daemon's error code.
 */
export function createCommentsClient({ baseUrl, apiFetch }: Deps) {
  const post = (url: string, body: unknown) =>
    apiFetch(url, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  const scopeUrl = (kind: ArtifactScopeKind, id: string) => `${baseUrl()}/${seg(kind)}/${enc(id)}`;
  const threadUrl = (id: string) => `${baseUrl()}/comment-threads/${enc(id)}`;
  const threadOf = async (res: Response) => (await parseReviewJson<CommentThreadResponse>(res)).thread;

  return {
    // ── Comment threads ──

    async listCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind = "worktree",
      opts: { status?: ThreadStatusFilter; key?: string } = {},
    ): Promise<CommentThreadListResponse> {
      const q = new URLSearchParams();
      if (opts.status) q.set("status", opts.status);
      if (opts.key) q.set("key", opts.key);
      const qs = q.toString();
      const res = await apiFetch(`${scopeUrl(scopeKind, scopeId)}/comment-threads${qs ? `?${qs}` : ""}`);
      return parseReviewJson<CommentThreadListResponse>(res);
    },

    async getCommentThread(id: string): Promise<CommentThread> {
      return threadOf(await apiFetch(threadUrl(id)));
    },

    async createCommentThread(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      body: CreateCommentThreadRequest,
    ): Promise<CommentThread> {
      return threadOf(await post(`${scopeUrl(scopeKind, scopeId)}/comment-threads`, body));
    },

    /** Writes the draft, or starts a draft reply. */
    async putCommentDraft(id: string, text: string): Promise<CommentThread> {
      const res = await apiFetch(`${threadUrl(id)}/draft`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ text }),
      });
      return threadOf(res);
    },

    async deleteCommentDraft(id: string): Promise<DeleteCommentDraftResponse> {
      const res = await apiFetch(`${threadUrl(id)}/draft`, { method: "DELETE" });
      return parseReviewJson<DeleteCommentDraftResponse>(res);
    },

    async resolveCommentThread(id: string): Promise<CommentThread> {
      return threadOf(await post(`${threadUrl(id)}/resolve`, {}));
    },

    async reopenCommentThread(id: string): Promise<CommentThread> {
      return threadOf(await post(`${threadUrl(id)}/reopen`, {}));
    },

    /** Every draft in the scope; `null` detaches. */
    async attachCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      sessionId: string | null,
    ): Promise<AttachCommentThreadsResponse> {
      const res = await post(`${scopeUrl(scopeKind, scopeId)}/comment-threads/attach`, { sessionId });
      return parseReviewJson<AttachCommentThreadsResponse>(res);
    },

    /**
     * Only the listed drafts; `null` detaches them. A daemon without the route
     * answers 404 / 405, or 200 with its index.html: both surface as a 404.
     */
    async attachSomeCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      sessionId: string | null,
      threadIds: string[],
    ): Promise<AttachCommentThreadsResponse> {
      const res = await post(`${scopeUrl(scopeKind, scopeId)}/comment-threads/attach-some`, { sessionId, threadIds });
      if (!res.ok) return reviewFailure(res);
      try {
        return (await res.json()) as AttachCommentThreadsResponse;
      } catch {
        throw new ReviewApiError("Not supported by this daemon", 404, undefined);
      }
    },

    async renderCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      body: RenderCommentThreadsRequest = {},
    ): Promise<RenderCommentThreadsResponse> {
      const res = await post(`${scopeUrl(scopeKind, scopeId)}/comment-threads/render`, body);
      return parseReviewJson<RenderCommentThreadsResponse>(res);
    },

    /** Raw png, jpeg or webp, at most 10 MB. */
    async uploadCommentPicture(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      picture: Blob,
    ): Promise<CommentPictureResponse> {
      const res = await apiFetch(`${scopeUrl(scopeKind, scopeId)}/comment-pictures`, {
        method: "POST",
        headers: { "Content-Type": picture.type || "application/octet-stream" },
        body: picture,
      });
      return parseReviewJson<CommentPictureResponse>(res);
    },

    commentPictureUrl(scopeId: string, scopeKind: ArtifactScopeKind, pictureId: string): string {
      return `${scopeUrl(scopeKind, scopeId)}/comment-pictures/${enc(pictureId)}`;
    },

    async restoreTurnComments(sessionId: string, turnId: string): Promise<RestoreCommentsResponse> {
      const res = await post(`${baseUrl()}/sessions/${enc(sessionId)}/chat/turns/${enc(turnId)}/restore-comments`, {});
      return parseReviewJson<RestoreCommentsResponse>(res);
    },

    async createTerminalDelivery(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      body: CreateTerminalDeliveryRequest,
    ): Promise<CreateTerminalDeliveryResponse> {
      const res = await post(`${baseUrl()}/${seg(scopeKind)}/${enc(scopeId)}/terminal-deliveries`, body);
      return parseReviewJson<CreateTerminalDeliveryResponse>(res);
    },

    /** Cancel, giving the drafts back (409 `delivery_pasting` once the paste started). */
    async cancelTerminalDelivery(id: string): Promise<{ ok: true }> {
      const res = await apiFetch(`${baseUrl()}/terminal-deliveries/${enc(id)}`, { method: "DELETE" });
      return parseReviewJson<{ ok: true }>(res);
    },

    async terminalReadiness(sessionId: string): Promise<TerminalReadiness> {
      const res = await apiFetch(`${baseUrl()}/sessions/${enc(sessionId)}/terminal-readiness`);
      return (await parseReviewJson<TerminalReadinessResponse>(res)).readiness;
    },
  };
}
