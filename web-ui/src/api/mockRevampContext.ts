import type { Session, Worktree, WSEvent } from "./types";

/** What the Spaces / Vibes / folders mocks need from the main mock. */
export interface MockRevampContext {
  emit: (ev: WSEvent) => void;
  /** The mock's live session list. */
  sessions: Session[];
  /** The mock's live worktree list. */
  worktrees: Worktree[];
  nowIso: () => string;
}
