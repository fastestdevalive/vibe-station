import {
  MAX_COMMENTS,
  MAX_QUOTE_BYTES,
  MAX_TEXT_BYTES,
  RICH_SEND_MAX_COMMENTS,
} from "@/components/comments/data/limits";
import { ReviewApiError } from "./errors";
import type {
  ArtifactScopeKind,
  AttachCommentThreadsResponse,
  CommentErrorCode,
  CommentMessage,
  CommentPictureResponse,
  CommentThread,
  CommentThreadListResponse,
  CreateCommentThreadRequest,
  CreateTerminalDeliveryRequest,
  CreateTerminalDeliveryResponse,
  DeleteCommentDraftResponse,
  RenderCommentThreadsRequest,
  RenderCommentThreadsResponse,
  RestoreCommentsResponse,
  SentComments,
  TerminalDelivery,
  TerminalDeliveryState,
  TerminalReadiness,
  ThreadStatusFilter,
  WSEvent,
} from "./types";

const CAP = MAX_COMMENTS;
const MAX_TEXT = MAX_TEXT_BYTES;
const MAX_QUOTE = MAX_QUOTE_BYTES;

const byteLen = (s: string) => new TextEncoder().encode(s).length;
const fail = (status: number, code: CommentErrorCode, message: string, info: ReviewApiError["info"] = {}) =>
  new ReviewApiError(message, status, code, info);

/** `   Label: value`, or `   Label:` plus `   | ` lines for a multi-line body (mirrors comment_format.rs). */
function bodyLines(label: string, raw: string, quoted: boolean): string[] {
  const b = raw.replace(/\n+$/, "");
  if (b.includes("\n")) return [`   ${label}:`, ...b.split("\n").map((l) => `   | ${l}`)];
  if (quoted) return [`   ${label}: "${b.replace(/"/g, '\\"')}"`];
  return [b ? `   ${label}: ${b}` : `   ${label}:`];
}

// ── Comment threads ─────────────────────────────────────────────────────────

/** What the attach pick needs to know about a session. */
export interface MockCommentSession {
  id: string;
  type: string;
  channel?: string;
  isMain: boolean;
  parentSessionId?: string | null;
  supersededBy?: string | null;
  sortOrder?: number;
}

const MAX_THREAD_MESSAGES = 100;
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
const REPLY_TO_CHARS = 200;

const unsentOf = (t: CommentThread) => t.messages.find((m) => m.state !== "sent");
const draftOf = (t: CommentThread) => t.messages.find((m) => m.state === "draft");

/** png / jpeg / webp by magic bytes. */
function sniffImage(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  const tag = (from: number) => String.fromCharCode(...b.subarray(from, from + 4));
  if (tag(0) === "RIFF" && tag(8) === "WEBP") return "image/webp";
  return null;
}

/** `Blob.arrayBuffer` is missing in jsdom. */
const readBytes = (blob: Blob): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });

async function imageSize(blob: Blob, bytes: Uint8Array, mime: string): Promise<{ width: number; height: number }> {
  if (mime === "image/png" && bytes.length >= 24) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    return { width: bitmap.width, height: bitmap.height };
  }
  return { width: 0, height: 0 };
}

interface ThreadScope {
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  threads: CommentThread[];
}

/**
 * In-memory comment threads for mock mode and tests: the state rules, one unsent message per thread, a
 * simplified attach pick and `comment-threads:changed` (not coalesced). `__commentThreads` stands in for
 * the parts no client call reaches: sending and agent replies.
 */
export function createMockCommentThreads(
  emit: (ev: WSEvent) => void,
  nameFor: (scopeId: string) => string,
  sessionsFor: (scopeId: string) => MockCommentSession[],
) {
  const scopes = new Map<string, ThreadScope>();
  /** Picture id to data URL. */
  const pictures = new Map<string, string>();
  let seq = 0;
  const now = () => new Date().toISOString();
  const deliveries = new Map<string, TerminalDelivery>();
  const live = (d: TerminalDelivery) => d.state === "waiting" || d.state === "pasting";
  const pushDelivery = (d: TerminalDelivery) => emit({ type: "terminal-delivery:updated", delivery: structuredClone(d) });

  const scopeOf = (scopeKind: ArtifactScopeKind, scopeId: string) => {
    let s = scopes.get(scopeId);
    if (!s) {
      s = { scopeKind, scopeId, threads: [] };
      scopes.set(scopeId, s);
    }
    return s;
  };
  const find = (id: string) => {
    for (const s of scopes.values()) {
      const t = s.threads.find((x) => x.id === id);
      if (t) return { s, t };
    }
    throw fail(404, "not_found", "Comment not found");
  };
  const changed = (s: ThreadScope, upserted: CommentThread[], deleted: string[] = []) => {
    for (const t of upserted) t.updatedAt = now();
    emit({
      type: "comment-threads:changed",
      scopeKind: s.scopeKind,
      scopeId: s.scopeId,
      upserted: structuredClone(upserted),
      deleted,
    });
  };

  const drafts = (s: ThreadScope) => s.threads.flatMap((t) => t.messages.filter((m) => m.state === "draft"));
  const attachedIn = (s: ThreadScope) => drafts(s).find((m) => m.attachedTo)?.attachedTo;

  /** Follows resets to the live session, then a subagent to its top-level parent. */
  function resolveSession(scopeId: string, id: string | undefined): MockCommentSession | undefined {
    const all = sessionsFor(scopeId);
    const byId = (x: string | null | undefined) => all.find((s) => s.id === x);
    let session = byId(id);
    while (session?.supersededBy && byId(session.supersededBy)) session = byId(session.supersededBy);
    while (session?.parentSessionId && byId(session.parentSessionId)) session = byId(session.parentSessionId);
    return session;
  }

  /** Which agent a new draft goes to (simplified: no artifact maker, no draft-session rule). */
  function pick(s: ThreadScope, maker: string | undefined): string | undefined {
    const attached = attachedIn(s);
    if (attached) return attached;
    const made = resolveSession(s.scopeId, maker);
    if (made?.type === "agent") return made.channel === "json" ? made.id : undefined;
    const chats = sessionsFor(s.scopeId)
      .filter((x) => x.type === "agent" && x.channel === "json" && !x.parentSessionId && !x.supersededBy)
      .sort((a, b) => Number(b.isMain) - Number(a.isMain) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    return chats[0]?.id;
  }

  function checkText(text: string) {
    if (byteLen(text) > MAX_TEXT) throw fail(413, "text_too_long", "Comment is too long");
  }

  function newDraft(text: string, attachedTo: string | undefined): CommentMessage {
    return {
      id: `mock-message-${++seq}`,
      author: "user",
      text,
      state: "draft",
      ...(attachedTo ? { attachedTo } : {}),
      createdAt: now(),
      updatedAt: now(),
    };
  }

  const reopen = (t: CommentThread) => {
    delete t.resolvedAt;
    delete t.resolvedBy;
  };

  /** Every message of a send, with its thread and scope. */
  const ofSend = (sendId: string) =>
    [...scopes.values()].flatMap((s) =>
      s.threads.flatMap((t) => t.messages.filter((m) => m.sendId === sendId).map((m) => ({ s, t, m }))),
    );
  const changedEach = (hits: { s: ThreadScope; t: CommentThread }[]) => {
    for (const s of new Set(hits.map((h) => h.s))) changed(s, hits.filter((h) => h.s === s).map((h) => h.t));
  };

  function sentComments(sendId: string): SentComments {
    const hits = ofSend(sendId);
    return {
      sendId,
      scopeName: hits[0] ? nameFor(hits[0].s.scopeId) : "",
      items: hits.map(({ t, m }) =>
        structuredClone({
          threadId: t.id,
          messageId: m.id,
          number: t.number,
          key: t.key,
          target: t.target,
          text: m.text,
          anchor: t.anchor,
          pictureId: t.pictureId,
          ...(t.messages[0] !== m ? { replyTo: t.messages[0]!.text.slice(0, REPLY_TO_CHARS) } : {}),
        }),
      ),
    };
  }

  function beginSend(sessionId: string, threadIds: string[], sendId = `mock-send-${++seq}`, toTerminal = false): SentComments {
    if (ofSend(sendId).length) return sentComments(sendId);
    if (threadIds.length > RICH_SEND_MAX_COMMENTS) {
      throw fail(413, "comments_too_large", "Too many comments", { limit: RICH_SEND_MAX_COMMENTS, unit: "comments" });
    }
    const hits = threadIds.flatMap((id) => {
      for (const s of scopes.values()) {
        const t = s.threads.find((x) => x.id === id);
        const m = t && draftOf(t);
        if (t && m) return [{ s, t, m }];
      }
      return [];
    });
    if (hits.length !== threadIds.length) {
      throw fail(409, "comments_changed", "Some comments changed", { remaining: hits.length });
    }
    // A Terminal receiver takes any draft; a Rich Chat one only its own.
    const terminal = toTerminal || hits[0] && sessionsFor(hits[0].s.scopeId).find((x) => x.id === sessionId)?.channel === "tmux";
    if (!terminal && hits.some((h) => h.m.attachedTo !== sessionId)) {
      throw fail(403, "not_attached", "Comments are attached to another session");
    }
    for (const { m } of hits) Object.assign(m, { state: "sending", sendId, sentTo: sessionId });
    changedEach(hits);
    return sentComments(sendId);
  }

  function finishSend(sendId: string, turnId?: string) {
    const hits = ofSend(sendId).filter((h) => h.m.state === "sending");
    for (const { t, m } of hits) {
      Object.assign(m, { state: "sent", sentAt: now(), ...(turnId ? { turnId } : {}) });
      delete m.attachedTo;
      reopen(t);
    }
    changedEach(hits);
  }

  function cancelSend(sendId: string) {
    const hits = ofSend(sendId).filter((h) => h.m.state === "sending");
    for (const { s, m } of hits) {
      const elsewhere = attachedIn(s);
      m.state = "draft";
      delete m.sendId;
      delete m.sentTo;
      if (elsewhere) m.attachedTo = elsewhere;
    }
    changedEach(hits);
  }

  /** Move a Terminal delivery through the daemon's phases and outcomes. */
  function setDeliveryState(id: string, state: TerminalDeliveryState, reason?: string) {
    const cur = deliveries.get(id);
    if (!cur) return;
    const next = { ...cur, state, ...(reason ? { reason } : {}), updatedAt: now() };
    deliveries.set(id, next);
    if (state === "sent") finishSend(id);
    else if (state !== "waiting" && state !== "pasting") cancelSend(id);
    pushDelivery(next);
  }

  const api = {
    async listCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind = "worktree",
      opts: { status?: ThreadStatusFilter; key?: string } = {},
    ): Promise<CommentThreadListResponse> {
      const s = scopeOf(scopeKind, scopeId);
      const threads = s.threads
        .filter((t) => (opts.status === "all" || !t.resolvedAt) && (!opts.key || t.key === opts.key))
        .sort((a, b) => a.number - b.number);
      return structuredClone({
        threads,
        nextNumber: s.threads.reduce((n, t) => Math.max(n, t.number), 0) + 1,
        resolvedCount: s.threads.filter((t) => t.resolvedAt).length,
        attachedTo: attachedIn(s) ?? null,
        terminalDeliveries: [...deliveries.values()].filter((d) => d.scopeId === scopeId && live(d)),
        attachByThreadIds: true,
      });
    },

    async getCommentThread(id: string): Promise<CommentThread> {
      return structuredClone(find(id).t);
    },

    async createCommentThread(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      body: CreateCommentThreadRequest,
    ): Promise<CommentThread> {
      const s = scopeOf(scopeKind, scopeId);
      for (const other of scopes.values()) {
        const existing = other.threads.find((t) => t.id === body.id);
        if (!existing) continue;
        if (other !== s) throw fail(409, "id_taken", "Comment id is already in use");
        return structuredClone(existing);
      }
      const { target } = body;
      if (target.kind === "unknown") throw fail(400, "invalid_target", "Invalid target");
      const key = target.kind === "text" ? target.path : target.key;
      if (!key) throw fail(422, "invalid_path", "Invalid path");
      checkText(body.text);
      if (byteLen(target.quote ?? "") > MAX_QUOTE) throw fail(413, "quote_too_long", "Quote is too long");
      if (body.pictureId && !pictures.has(body.pictureId)) throw fail(400, "unknown_picture", "Unknown picture");
      if (drafts(s).length >= CAP) throw fail(409, "cap_reached", "Limit reached");
      const free = body.number != null && !s.threads.some((t) => t.number === body.number);
      const thread: CommentThread = {
        id: body.id,
        scopeKind,
        scopeId,
        number: free ? body.number! : s.threads.reduce((n, t) => Math.max(n, t.number), 0) + 1,
        key,
        target: structuredClone(target),
        ...(target.kind === "text" ? { anchor: { state: "anchored" as const } } : {}),
        ...(body.pictureId ? { pictureId: body.pictureId } : {}),
        messages: [newDraft(body.text, body.attach === false ? undefined : pick(s, body.openedBy))],
        createdAt: now(),
        updatedAt: now(),
      };
      s.threads.push(thread);
      changed(s, [thread]);
      return structuredClone(thread);
    },

    async putCommentDraft(id: string, text: string): Promise<CommentThread> {
      const { s, t } = find(id);
      checkText(text);
      const unsent = unsentOf(t);
      if (unsent?.state === "sending") throw fail(409, "sending", "The comment is being sent");
      if (unsent) {
        unsent.text = text;
        unsent.updatedAt = now();
      } else {
        if (t.messages.length >= MAX_THREAD_MESSAGES) throw fail(409, "thread_full", "Thread is full");
        const lastSentTo = [...t.messages].reverse().find((m) => m.sentTo)?.sentTo;
        t.messages.push(newDraft(text, pick(s, lastSentTo)));
      }
      reopen(t);
      changed(s, [t]);
      return structuredClone(t);
    },

    async deleteCommentDraft(id: string): Promise<DeleteCommentDraftResponse> {
      const { s, t } = find(id);
      const unsent = unsentOf(t);
      if (!unsent) throw fail(404, "not_found", "No draft");
      if (unsent.state === "sending") throw fail(409, "sending", "The comment is being sent");
      t.messages = t.messages.filter((m) => m !== unsent);
      const threadDeleted = t.messages.length === 0;
      if (threadDeleted) {
        s.threads = s.threads.filter((x) => x !== t);
        changed(s, [], [id]);
      } else {
        changed(s, [t]);
      }
      return { threadDeleted };
    },

    async resolveCommentThread(id: string): Promise<CommentThread> {
      const { s, t } = find(id);
      if (unsentOf(t)) throw fail(409, "has_draft", "The thread has an unsent comment");
      if (!t.resolvedAt) {
        t.resolvedAt = now();
        t.resolvedBy = "user";
        changed(s, [t]);
      }
      return structuredClone(t);
    },

    async reopenCommentThread(id: string): Promise<CommentThread> {
      const { s, t } = find(id);
      if (t.resolvedAt) {
        reopen(t);
        changed(s, [t]);
      }
      return structuredClone(t);
    },

    async attachCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      sessionId: string | null,
    ): Promise<AttachCommentThreadsResponse> {
      const s = scopeOf(scopeKind, scopeId);
      if (sessionId !== null) {
        const session = sessionsFor(scopeId).find((x) => x.id === sessionId);
        if (session?.type !== "agent" || session.channel === "tmux") {
          throw fail(409, "cannot_attach", "Comments cannot be attached to this session");
        }
      }
      const hit = s.threads.filter((t) => draftOf(t));
      for (const t of hit) {
        const m = draftOf(t)!;
        if (sessionId) m.attachedTo = sessionId;
        else delete m.attachedTo;
      }
      if (hit.length) changed(s, hit);
      return { attachedTo: hit.length ? sessionId : null, threadIds: hit.map((t) => t.id) };
    },

    async attachSomeCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      sessionId: string | null,
      threadIds: string[],
    ): Promise<AttachCommentThreadsResponse> {
      const s = scopeOf(scopeKind, scopeId);
      if (!threadIds.length) throw fail(400, "invalid_target", "No comments given");
      if (sessionId !== null) {
        const session = sessionsFor(scopeId).find((x) => x.id === sessionId);
        if (session?.type !== "agent" || session.channel === "tmux") {
          throw fail(409, "cannot_attach", "Comments cannot be attached to this session");
        }
      }
      const listed = threadIds.map((id) => s.threads.find((t) => t.id === id));
      const hits = listed.filter((t) => t && draftOf(t)) as CommentThread[];
      if (hits.length !== threadIds.length) {
        throw fail(409, "comments_changed", "Some comments changed", { remaining: hits.length });
      }
      const moved = sessionId
        ? s.threads.filter((t) => !hits.includes(t) && draftOf(t)?.attachedTo && draftOf(t)!.attachedTo !== sessionId)
        : [];
      for (const t of [...hits, ...moved]) {
        const m = draftOf(t)!;
        if (sessionId) m.attachedTo = sessionId;
        else delete m.attachedTo;
      }
      changed(s, [...hits, ...moved]);
      return { attachedTo: attachedIn(s) ?? null, threadIds };
    },

    async renderCommentThreads(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      body: RenderCommentThreadsRequest = {},
    ): Promise<RenderCommentThreadsResponse> {
      const rows = scopeOf(scopeKind, scopeId).threads.filter((t) =>
        body.threadIds ? body.threadIds.includes(t.id) : draftOf(t),
      );
      const out = [
        `Review comments (${rows.length}) · ${nameFor(scopeId)}`,
        'Reply: vst comment reply <id> "..."   Resolve: vst comment resolve <id>',
      ];
      for (const t of rows) {
        const m = unsentOf(t) ?? t.messages[t.messages.length - 1]!;
        out.push("", `${t.number}) File: ${t.key}`);
        if (t.target.kind === "text" && t.target.quote) out.push(...bodyLines("Quote", t.target.quote, true));
        out.push(`   Id: ${t.id}`, ...bodyLines("Comment", m.text, false));
      }
      const block = out.join("\n");
      const text = body.message?.trim() ? `${body.message.trim()}\n\n${block}` : block;
      return { text, bytes: byteLen(text), count: rows.length };
    },

    async uploadCommentPicture(
      _scopeId: string,
      _scopeKind: ArtifactScopeKind,
      picture: Blob,
    ): Promise<CommentPictureResponse> {
      if (picture.size > MAX_PICTURE_BYTES) throw fail(413, "picture_too_large", "Picture is too large");
      const bytes = await readBytes(picture);
      const mime = sniffImage(bytes);
      if (!mime) throw fail(400, "invalid_picture", "Not a png, jpeg or webp");
      const pictureId = `mock-picture-${++seq}`;
      let binary = "";
      for (const b of bytes) binary += String.fromCharCode(b);
      pictures.set(pictureId, `data:${mime};base64,${btoa(binary)}`);
      return { pictureId, ...(await imageSize(picture, bytes, mime)) };
    },

    commentPictureUrl(_scopeId: string, _scopeKind: ArtifactScopeKind, pictureId: string): string {
      return pictures.get(pictureId) ?? "";
    },

    async restoreTurnComments(sessionId: string, turnId: string): Promise<RestoreCommentsResponse> {
      const hits = [...scopes.values()].flatMap((s) =>
        s.threads.flatMap((t) =>
          t.messages
            .filter((m) => m.author === "user" && m.sentTo === sessionId && m.turnId === turnId)
            .map((m) => ({ s, t, m })),
        ),
      );
      if (!hits.length) throw fail(404, "no_comments", "No comments on this turn");
      const back = hits.filter(({ t, m }) => t.messages[t.messages.length - 1] === m && !unsentOf(t));
      for (const { s, t, m } of back) {
        const to = pick(s, sessionId);
        m.state = "draft";
        delete m.sendId;
        delete m.sentTo;
        delete m.turnId;
        delete m.sentAt;
        if (to) m.attachedTo = to;
        reopen(t);
      }
      changedEach(back);
      return { restored: back.length, skipped: hits.length - back.length };
    },

    async createTerminalDelivery(
      scopeId: string,
      scopeKind: ArtifactScopeKind,
      body: CreateTerminalDeliveryRequest,
    ): Promise<CreateTerminalDeliveryResponse> {
      if ([...deliveries.values()].some((d) => d.sessionId === body.sessionId && live(d))) {
        throw fail(409, "delivery_in_flight", "A send to this agent is already in flight");
      }
      const sent = beginSend(body.sessionId, body.threadIds, body.terminalDeliveryId, true);
      const delivery: TerminalDelivery = {
        id: body.terminalDeliveryId,
        scopeKind,
        scopeId,
        sessionId: body.sessionId,
        state: "waiting",
        threadIds: body.threadIds,
        commentCount: sent.items.length,
        bytes: sent.items.reduce((n, i) => n + byteLen(i.text) + 64, 0),
        ...(body.message ? { message: body.message } : {}),
        updatedAt: now(),
      };
      deliveries.set(delivery.id, delivery);
      pushDelivery(delivery);
      return { delivery: structuredClone(delivery) };
    },

    async cancelTerminalDelivery(id: string): Promise<{ ok: true }> {
      const d = deliveries.get(id);
      if (!d) throw fail(404, "not_found", "Delivery not found");
      if (d.state === "pasting") throw fail(409, "delivery_pasting", "Already pasting");
      setDeliveryState(id, "cancelled");
      return { ok: true };
    },

    async terminalReadiness(sessionId: string): Promise<TerminalReadiness> {
      void sessionId; // every mock agent answers the same
      return "ready";
    },

    /** Test / dev-panel seams (not part of the daemon contract). */
    __commentThreads: {
      beginSend,
      finishSend,
      cancelSend,
      sentComments,
      setDeliveryState,
      /** The scope of a thread id (a chat send names only ids). */
      scopeOfThread: (id: string) => [...scopes.values()].find((s) => s.threads.some((t) => t.id === id))?.scopeId ?? null,
      /** Begin and finish in one step: the threads' drafts become sent. */
      send(sessionId: string, threadIds: string[], turnId: string): SentComments {
        const sent = beginSend(sessionId, threadIds);
        finishSend(sent.sendId, turnId);
        return sent;
      },
      /** An agent's reply; `resolve` makes it the resolving note. */
      agentReply(threadId: string, sessionId: string, text: string, opts: { turnId?: string; resolve?: boolean } = {}) {
        const { s, t } = find(threadId);
        if (!t.messages.some((m) => m.state === "sent")) throw fail(409, "not_sent", "Not sent yet");
        if (opts.resolve && unsentOf(t)) throw fail(409, "has_draft", "The thread has an unsent comment");
        const reply: CommentMessage = {
          ...newDraft(text, undefined),
          author: sessionId,
          state: "sent",
          sentAt: now(),
          ...(opts.turnId ? { turnId: opts.turnId } : {}),
          ...(opts.resolve ? { resolves: true } : {}),
        };
        // Unsent stays last.
        const at = t.messages.findIndex((m) => m.state !== "sent");
        t.messages.splice(at < 0 ? t.messages.length : at, 0, reply);
        if (opts.resolve) Object.assign(t, { resolvedAt: now(), resolvedBy: sessionId });
        else reopen(t);
        changed(s, [t]);
      },
    },
  };
  return api;
}
