import type { CommentMessage, CommentThread } from "@/api/types";

export type PinState = "open" | "replied" | "resolved";

export interface ThreadStatus {
  pin: PinState;
  /** The one unsent message (`draft` or `sending`). */
  unsent?: CommentMessage;
  /** Messages that were sent (agent messages are born sent). */
  sent: CommentMessage[];
}

/** Still the user's to send: a draft or on its way. Any other state, known or not, reads as sent. */
export const isUnsent = (m: CommentMessage): boolean => m.state === "draft" || m.state === "sending";

/** Shown, never stored (docs/COMMENTS.md). */
export function threadStatus(thread: CommentThread): ThreadStatus {
  const unsent = thread.messages.find(isUnsent);
  const sent = thread.messages.filter((m) => !isUnsent(m));
  const last = sent[sent.length - 1];
  const pin: PinState = thread.resolvedAt ? "resolved" : last && last.author !== "user" ? "replied" : "open";
  return { pin, unsent, sent };
}

export interface TurnProgress {
  /** `running` reads "Agent working", `answered` reads "Answered in chat". */
  state: "running" | "answered";
  messageId: string;
  sessionId: string;
  turnId: string;
  seq: number;
}

/**
 * What the turn that carried a thread's newest sent comment is doing, for every surface. `null` once the thread
 * is resolved or the agent answered on it (those show as before), for a turn that was stopped or failed, and
 * for a Terminal agent. `messageId`: ask about that message only (a sent card shows its own).
 */
export function turnProgress(thread: CommentThread, messageId?: string): TurnProgress | null {
  if (thread.resolvedAt) return null;
  const last = threadStatus(thread).sent.at(-1);
  if (!last || last.author !== "user" || (messageId && last.id !== messageId)) return null;
  const { turn, sentTo: sessionId, turnId } = last;
  if (!turn || !sessionId || !turnId || (turn.state !== "running" && turn.state !== "answered")) return null;
  return { state: turn.state, messageId: last.id, sessionId, turnId, seq: turn.seq };
}

/** `4m`, `2h`, `3d`; `now` under a minute. */
export function age(iso: string, now: number = Date.now()): string {
  const min = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!(min >= 1)) return "now";
  if (min < 60) return `${min}m`;
  return min < 1440 ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 1440)}d`;
}

/** The words at a card's top right. */
export function statusWord(thread: CommentThread, now?: number): string {
  const { unsent } = threadStatus(thread);
  if (unsent?.state === "sending") return "Sending";
  if (unsent) return unsent.attachedTo ? "Not sent" : "Not attached";
  const last = thread.messages[thread.messages.length - 1];
  return last ? age(last.sentAt ?? last.createdAt, now) : "";
}

const GONE = { text: "file", page: "page", video: "video", device: "screen", unknown: "page" } as const;

/** The note about content that moved on; `null` when there is nothing to say. */
export function anchorNote(thread: CommentThread, missing: boolean): string | null {
  const state = thread.anchor?.state;
  const picture = !!thread.pictureId;
  if (missing || state === "file_missing") {
    const where = GONE[thread.target.kind];
    return `Not ${where === "page" || where === "screen" ? "on" : "in"} this ${where} now.${picture ? " The picture shows what you marked." : ""}`;
  }
  if (state === "cant_check") {
    const reason = thread.anchor?.reason;
    if (reason === "file_too_large") return "Can’t check for changes: the file is too large.";
    if (reason === "watch_limit") return "Can’t check for changes: too many watched files.";
    if (reason === "generated") return "Can't check for changes: this page is built by a script.";
    return "Can’t check whether this changed.";
  }
  return state === "outdated" ? `This changed after you commented.${picture ? " The picture shows what you saw." : ""}` : null;
}

/** Open threads: the number on the toggle. */
export const openCount = (threads: readonly CommentThread[]): number => threads.filter((t) => !t.resolvedAt).length;
