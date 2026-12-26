import type { CommentMessage, CommentThread } from "@/api/types";
import { isUnsent, threadStatus } from "./status";

export type ReplyState = "resolved" | "reopened" | "replied" | "open";

export interface TurnReply {
  thread: CommentThread;
  /** The comment that started the thread. */
  question: string;
  /** What the agent said in this turn; empty for a resolve with no note. */
  answer: string;
  state: ReplyState;
  unsent?: CommentMessage;
}

/** One card per turn: the threads this agent wrote in during that turn, by number. */
export function turnReplies(threads: readonly CommentThread[], sessionId: string, turnId: string): TurnReply[] {
  const out: TurnReply[] = [];
  for (const thread of [...threads].sort((a, b) => a.number - b.number)) {
    const mine = thread.messages.filter((m) => m.author === sessionId && m.turnId === turnId);
    if (!mine.length) continue;
    const { pin, unsent } = threadStatus(thread);
    const state: ReplyState =
      pin === "resolved" ? "resolved" : mine.some((m) => m.resolves) ? "reopened" : pin === "replied" ? "replied" : "open";
    out.push({
      thread,
      question: thread.messages[0]?.text ?? "",
      answer: mine.map((m) => m.text).filter(Boolean).join("\n"),
      state,
      unsent,
    });
  }
  return out;
}
