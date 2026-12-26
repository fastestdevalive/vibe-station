import type { CommentMessage, CommentThread } from "@/api/types";

export interface DraftRow {
  thread: CommentThread;
  draft: CommentMessage;
}

export interface ComposerBatch {
  /** Drafts that go with this composer's next send. */
  attached: DraftRow[];
  /** Detached drafts, waiting for Attach. Empty while the scope's drafts are attached to another agent. */
  loose: DraftRow[];
}

export function composerBatch(threads: readonly CommentThread[], sessionId: string): ComposerBatch {
  const batch: ComposerBatch = { attached: [], loose: [] };
  for (const thread of [...threads].sort((a, b) => a.number - b.number)) {
    const draft = thread.messages.find((m) => m.state === "draft");
    // A kind this build does not know can't be sent: one such id refuses the whole send.
    if (!draft || thread.target?.kind === "unknown") continue;
    if (draft.attachedTo === sessionId) batch.attached.push({ thread, draft });
    else if (!draft.attachedTo) batch.loose.push({ thread, draft });
  }
  const elsewhere = threads.some((t) => t.messages.some((m) => m.state === "draft" && m.attachedTo && m.attachedTo !== sessionId));
  if (elsewhere && !batch.attached.length) batch.loose = [];
  return batch;
}

/** "2 comments, 1 reply". */
export function countWords(rows: readonly DraftRow[]): string {
  const replies = rows.filter((r) => r.thread.messages.length > 1).length;
  const comments = rows.length - replies;
  return [
    comments ? `${comments} comment${comments === 1 ? "" : "s"}` : "",
    replies ? `${replies} repl${replies === 1 ? "y" : "ies"}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}
