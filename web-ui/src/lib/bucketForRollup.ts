import type { PrStatus } from "@/api/types";
import type { WorktreeRolledUpStatus } from "@/lib/worktreeStatus";

export type DashboardBucket = "working" | "needs-you" | "idle" | "pr" | "finished";

/**
 * Dashboard buckets, coarser than the full `WorktreeRolledUpStatus` set.
 * `pr` is checked out-of-band from the session's own lifecycle status (`r`)
 * — it's the orthogonal PR axis (`statusColor.ts`), not a
 * `WorktreeRolledUpStatus` value.
 *
 * Order (D19): `done`/`exited` are checked FIRST and unconditionally bucket
 * to "finished" — a merged PR must never pull a done/exited session back
 * into the PR column (this reverses the earlier "done + merged → PR
 * bucket" behavior). Only then does live lifecycle activity
 * (`working`/`spawning`) win over PR outcome, since active work is the more
 * urgent signal; PR outcome in turn wins over a merely idle/waiting-for-human
 * lifecycle, since a merged/open PR is a more meaningful summary than "idle".
 *  - "finished": `done` or `exited` (D19, checked first) — or no
 *    recognizable state at all. Hidden by default behind "Show finished".
 *  - "working": actively running, or not started yet (`spawning`).
 *  - "pr": this session's branch has an open or merged PR (`session.pr`).
 *  - "needs-you": `waiting_for_human` — the agent is explicitly blocked on a
 *    human. Was previously folded into "waiting" together with `idle`,
 *    which put a neutral, nothing-to-see idle session in a column labeled
 *    "Waiting" with no red indicator — read as a bug (Phase 6, 6.6). Split
 *    out so this column is always the red-`!` "needs you" case.
 *  - "idle": stopped after finishing a turn, nothing flagged. Deliberately
 *    NOT "finished" — an idle session is still open work, just not urgent.
 *    Shown by default (not hidden behind "Show finished").
 */
export function bucketForRollup(
  r: WorktreeRolledUpStatus,
  pr: PrStatus | null,
): DashboardBucket {
  if (r === "done" || r === "exited") return "finished";
  if (r === "needs_approval") return "needs-you";
  if (r === "working" || r === "spawning") return "working";
  if (pr?.state === "open" || pr?.state === "merged") return "pr";
  if (r === "waiting_for_human") return "needs-you";
  if (r === "idle") return "idle";
  return "finished";
}
