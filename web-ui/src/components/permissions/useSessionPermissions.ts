import { useEffect } from "react";
import type { ApiInstance } from "@/api";
import type { Session, SessionPermissions } from "@/api/types";
import { isNeedsApproval } from "@/lib/worktreeStatus";
import { useWorkspaceStore } from "@/hooks/useStore";
import { usePermissionsStore } from "@/store/permissionsStore";
import { shortPreviewText } from "./permissionLabels";

/**
 * Subscribe to live permission state for a session and fetch on mount / session change.
 */
export function useSessionPermissions(
  api: Pick<ApiInstance, "getSessionPermissions">,
  sessionId: string | undefined,
  enabled = true,
): SessionPermissions | undefined {
  const snap = usePermissionsStore((s) => (sessionId ? s.bySession[sessionId] : undefined));

  useEffect(() => {
    if (!enabled || !sessionId || typeof api.getSessionPermissions !== "function") return;
    let cancelled = false;
    void api
      .getSessionPermissions(sessionId)
      .then((res) => {
        if (!cancelled) {
          usePermissionsStore.getState().applySnapshot(res);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, sessionId, enabled]);

  return snap;
}

export function useApprovalPreview(
  api: Pick<ApiInstance, "getSessionPermissions">,
  session: Pick<Session, "id" | "channel" | "state" | "pendingApprovals" | "stateReason">,
): { needsApproval: boolean; preview: string | null } {
  // Live state wins over the session row (docs/STATUS-INDICATORS.md).
  const state = useWorkspaceStore((s) => s.sessionStates[session.id]) ?? session.state;
  const needsApproval = isNeedsApproval(state, session.pendingApprovals, session.stateReason);
  const snap = useSessionPermissions(api, session.id, needsApproval && session.channel === "json");
  const firstPending = needsApproval && session.channel === "json" ? snap?.pending[0] : undefined;
  const raw = firstPending ? shortPreviewText(firstPending) : "";
  const preview = raw ? raw.replace(/\s+/g, " ").trim() || null : null;
  return { needsApproval, preview };
}
