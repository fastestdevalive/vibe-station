import type { RevertMeta } from "@/api/types";

/** The facts about one message row that decide its Fork and Revert icons. */
export interface TurnRow {
  /** `user` = a user message; `agent` = the end of an agent turn. */
  kind: "user" | "agent";
  turnId: string;
  /** The message's `logSeq`; absent when the row is not in the log yet. */
  seq?: number;
  running?: boolean;
  queued?: boolean;
  cancelled?: boolean;
  steered?: boolean;
}

export interface TurnAction {
  enabled: boolean;
  /** Why it is dimmed. */
  reason?: string;
}

export interface TurnActionSet {
  fork?: TurnAction;
  revert?: TurnAction;
}

export const BUSY_REASON = "Available when the agent finishes";
export const OLDER_REASON = "This message is older than file checkpoints";
export const TOO_LARGE_REASON = "This folder is too large for file checkpoints";
export const NOT_SAVED_REASON = "Files could not be saved for this message";

const action = (reason?: string): TurnAction => (reason ? { enabled: false, reason } : { enabled: true });

function offReason(off: RevertMeta["offReason"]): string {
  if (off === "folder_too_large") return TOO_LARGE_REASON;
  return off && off !== "older_chat" ? NOT_SAVED_REASON : OLDER_REASON;
}

/** Which icons a row has. `meta` absent = the daemon takes no file checkpoints, so no Revert. */
export function turnActions(row: TurnRow, meta: RevertMeta | undefined, busy: boolean): TurnActionSet {
  if (row.running || row.queued || row.cancelled || row.steered) return {};
  const fork = action(busy ? BUSY_REASON : undefined);
  if (row.kind === "agent" || !meta) return { fork };
  if (busy) return { fork, revert: action(BUSY_REASON) };
  const covered = row.seq != null && meta.fromSeq != null && row.seq >= meta.fromSeq;
  return { fork, revert: action(covered ? undefined : offReason(meta.offReason)) };
}
