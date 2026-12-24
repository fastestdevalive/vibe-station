/**
 * The one status → badge table (D17). Precedence comes from `resolveStatusClass`, unchanged. STATUS owns this
 * file and updates `docs/STATUS-INDICATORS.md` when the badge presentation ships.
 */
import type { PrStatus, Session, SessionState, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { resolveStatusClass, worktreePrStatus } from "@/lib/statusColor";
import { sessionStatus, type WorktreeRolledUpStatus } from "@/lib/worktreeStatus";

/** Badge glyph. `done` is the muted "done" tag (with a PR-coloured dot unless tone is muted). */
export type BadgeShape = "alert" | "spinner" | "starting" | "dot" | "check" | "done" | "exited";
/** Badge colour. */
export type BadgeTone = "red" | "fg" | "green" | "purple" | "muted";

export interface StatusBadgeSpec {
  shape: BadgeShape;
  tone: BadgeTone;
}

/**
 * The badge for a lifecycle status on a branch; null = no badge. `none` (no agent, or only drafts) still
 * shows the branch PR, as `StatusDot` does today; a drafting session gets no badge because its PR is null below.
 */
export function badgeFor(status: WorktreeRolledUpStatus, pr: PrStatus | null): StatusBadgeSpec | null {
  const prTone: BadgeTone | null = pr?.state === "open" ? "green" : pr?.state === "merged" ? "purple" : null;
  // Terminal states keep their own mark and only borrow the PR colour (D21).
  if (status === "done") return { shape: "done", tone: prTone ?? "muted" };
  if (status === "exited") return { shape: "exited", tone: prTone ?? "muted" };
  switch (resolveStatusClass(status, pr)) {
    case "waiting_for_human":
      return { shape: "alert", tone: "red" };
    case "working":
      return { shape: "spinner", tone: prTone ?? "fg" };
    case "spawning":
      return { shape: "starting", tone: "muted" };
    case "pr-open":
      return { shape: "dot", tone: "green" };
    case "pr-merged":
      return { shape: "check", tone: "purple" };
    default:
      return null;
  }
}

/** Pure resolver for one session's live status + branch-matched PR. */
export function resolveSessionStatus(
  session: Session | null | undefined,
  sessionStates: Record<string, SessionState>,
  sessions: Session[],
  worktrees: Worktree[],
): { status: WorktreeRolledUpStatus; pr: PrStatus | null } {
  if (!session) return { status: "none", pr: null };
  const live = sessionStates[session.id];
  const effectiveState = live ?? session.state;
  const worktreeId = session.type === "agent" && effectiveState !== "drafting" ? session.worktreeId : null;
  const branch = worktreeId ? worktrees.find((w) => w.id === worktreeId)?.branch : undefined;
  const pr = worktreeId && branch ? worktreePrStatus(sessions.filter((x) => x.worktreeId === worktreeId), branch) : null;
  const status = sessionStatus(effectiveState, session.pendingApprovals, session.stateReason);
  return { status, pr };
}

/**
 * Live status and PR of one session, the only place doing `sessionStates[id] ?? session.state` plus the
 * worktree's branch-matched PR. Terminals never carry a PR.
 */
export function useSessionStatus(session: Session | null | undefined): {
  status: WorktreeRolledUpStatus;
  pr: PrStatus | null;
} {
  const live = useWorkspaceStore((s) => (session ? s.sessionStates[session.id] : undefined));
  const worktreeId = session?.type === "agent" && (live ?? session.state) !== "drafting" ? session.worktreeId : null;
  const branch = useServerStore((s) => (worktreeId ? s.worktrees.find((w) => w.id === worktreeId)?.branch : undefined));
  // Returns the stored `pr` object itself (stable reference), so this selector does not loop.
  const pr = useServerStore((s) =>
    worktreeId && branch ? worktreePrStatus(s.sessions.filter((x) => x.worktreeId === worktreeId), branch) : null,
  );
  const status = session ? sessionStatus(live ?? session.state, session.pendingApprovals, session.stateReason) : "none";
  return { status, pr };
}
