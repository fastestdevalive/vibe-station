import { useMemo } from "react";
import { useServerStore } from "@/hooks/useServerStore";
import type { CommentScope } from "./threadActions";

/** The comment scope a session belongs to: its worktree, else the project of a direct session. */
export function useSessionCommentScope(sessionId: string | null | undefined): CommentScope | null {
  const worktreeId = useServerStore((s) => (sessionId ? s.sessions.find((x) => x.id === sessionId)?.worktreeId : undefined));
  const projectId = useServerStore((s) => (sessionId ? s.sessions.find((x) => x.id === sessionId)?.projectId : undefined));
  return useMemo(() => {
    if (worktreeId) return { scopeKind: "worktree", scopeId: worktreeId };
    if (projectId) return { scopeKind: "project", scopeId: projectId };
    return null;
  }, [worktreeId, projectId]);
}
