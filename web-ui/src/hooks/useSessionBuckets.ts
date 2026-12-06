import { useMemo } from "react";
import type { PrStatus, Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { bucketForRollup } from "@/lib/bucketForRollup";
import { worktreePrStatus } from "@/lib/statusColor";
import type { SessionBuckets } from "@/lib/sessionBuckets";
import { sessionStatus } from "@/lib/worktreeStatus";

export type { SessionBuckets };

export interface UseSessionBucketsOptions {
  /**
   * When true, only worktree-attached agent sessions are bucketed — direct
   * (worktree-less) sessions are excluded from every bucket entirely. Used by
   * ProjectHomeTab, which renders direct agents in its own "Direct agents"
   * section instead. Defaults to false (full dashboard behavior).
   */
  worktreeOnly?: boolean;
}

export function useSessionBuckets(
  projectFilter?: string,
  opts?: UseSessionBucketsOptions,
): SessionBuckets {
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);

  const hiddenProjectIds = useMemo(
    () => new Set(projects.filter((p) => p.hidden).map((p) => p.id)),
    [projects],
  );

  const worktreeById = useMemo(
    () => new Map(worktrees.map((w) => [w.id, w])),
    [worktrees],
  );

  const worktreePrById = useMemo(() => {
    const map = new Map<string, PrStatus | null>();
    for (const wt of worktrees) {
      const sessionsForWt = sessions.filter((s) => s.worktreeId === wt.id);
      map.set(wt.id, worktreePrStatus(sessionsForWt, wt.branch));
    }
    return map;
  }, [worktrees, sessions]);

  const worktreeOnly = opts?.worktreeOnly ?? false;

  const { working, needsYou, idle, pr, finished } = useMemo(() => {
    const sWorking: Session[] = [];
    const sNeedsYou: Session[] = [];
    const sIdle: Session[] = [];
    const sPr: Session[] = [];
    const sFinished: Session[] = [];
    for (const s of sessions) {
      if (s.type !== "agent" || s.archivedAt != null) continue;
      const wt = s.worktreeId != null ? worktreeById.get(s.worktreeId) : undefined;
      if (wt) {
        if (hiddenProjectIds.has(wt.projectId)) continue;
        if (projectFilter != null && wt.projectId !== projectFilter) continue;
      } else {
        if (worktreeOnly) continue;
        if (!s.projectId || hiddenProjectIds.has(s.projectId)) continue;
        if (projectFilter != null && s.projectId !== projectFilter) continue;
      }
      const status = sessionStatus(sessionStates[s.id] ?? s.state);
      const sessionPr = wt ? worktreePrById.get(wt.id) ?? null : null;
      const b = bucketForRollup(status, sessionPr);
      if (b === "working") sWorking.push(s);
      else if (b === "needs-you") sNeedsYou.push(s);
      else if (b === "idle") sIdle.push(s);
      else if (b === "pr") sPr.push(s);
      else sFinished.push(s);
    }
    return { working: sWorking, needsYou: sNeedsYou, idle: sIdle, pr: sPr, finished: sFinished };
  }, [sessions, sessionStates, hiddenProjectIds, worktreeById, worktreePrById, projectFilter, worktreeOnly]);

  return { working, needsYou, idle, pr, finished };
}
