import { useState } from "react";
import { RotateCw, ShieldOff } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session, SessionPermissions, SessionState } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";
import { isNeedsApproval } from "@/lib/worktreeStatus";
import { usePermissionsStore } from "@/store/permissionsStore";
import "./permissions.css";

interface TerminalPermissionStripProps {
  api: ApiInstance;
  session: Session;
  permissions: SessionPermissions | undefined;
  liveState: SessionState | undefined;
  onRestarted?: () => void;
}

export function TerminalPermissionStrip({
  api,
  session,
  permissions,
  liveState,
  onRestarted,
}: TerminalPermissionStripProps) {
  const [restarting, setRestarting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!permissions) return null;
  const showRestart = Boolean(permissions.needsRestart);
  const showCannotAsk = !showRestart && Boolean(permissions.cannotAskReason);
  if (!showRestart && !showCannotAsk) return null;

  const state = liveState ?? session.state;
  const awaitingApproval = isNeedsApproval(state, session.pendingApprovals, session.stateReason);
  const busy = state === "working" || awaitingApproval;
  const disabledReason = awaitingApproval
    ? "Waiting for approval in the terminal."
    : state === "working"
      ? "Wait for the agent to finish first."
      : undefined;

  async function handleRestart() {
    setErrorMsg(null);
    setRestarting(true);
    try {
      const snap = await api.restartSessionPermissions(session.id);
      usePermissionsStore.getState().applySnapshot(snap);
      onRestarted?.();
    } catch (err) {
      setErrorMsg(apiErrorText(err, "Couldn't restart the agent."));
    } finally {
      setRestarting(false);
    }
  }

  return (
    <div className="perm-term-strip" role="status">
      {showRestart ? (
        <>
          <span className="perm-term-strip__text">
            Permissions changed — restart to apply.
          </span>
          <button
            type="button"
            className="perm-term-strip__btn"
            disabled={restarting || busy}
            title={disabledReason ?? "Restart this Terminal agent to apply permissions"}
            onClick={() => void handleRestart()}
          >
            <RotateCw size={12} aria-hidden="true" />
            <span>{restarting ? "Restarting…" : "Restart to apply"}</span>
          </button>
        </>
      ) : (
        <span className="perm-term-strip__text" title={permissions.cannotAskReason ?? undefined}>
          <ShieldOff size={12} aria-hidden="true" />
          <span>Auto-approve · can&apos;t ask here</span>
        </span>
      )}
      {errorMsg ? (
        <span className="perm-term-strip__err" role="alert">
          {errorMsg}
        </span>
      ) : null}
    </div>
  );
}
