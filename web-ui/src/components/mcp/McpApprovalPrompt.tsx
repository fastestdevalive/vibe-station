import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { McpAccess, McpPendingRequest, McpStatus } from "@/api/types";
import { StatusDot } from "@/components/layout/StatusDot";
import { AccessOptions, AppIcon, StatusLine } from "./parts";
import { appDisplayName, errorText, FULL_WARNING } from "./mcpLabels";
import { refetchMcp, setMcpStatus } from "./useMcp";

/** A queued request replaces the last one under the cursor: the second half of a double-click must not allow it. */
export const ALLOW_ARM_MS = 1_000;

/**
 * "X wants to connect". Never takes focus, has no default button, and Enter never approves.
 * Closing it answers nothing. Keyed by request id so the preselected level follows the request.
 */
export function McpApprovalPrompt({
  api,
  request,
  count,
}: {
  api: Pick<ApiInstance, "approveMcpRequest" | "denyMcpRequest">;
  request: McpPendingRequest;
  count: number;
}) {
  const [access, setAccess] = useState<McpAccess>(request.preselect);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), ALLOW_ARM_MS);
    return () => clearTimeout(timer);
  }, [request.id]);
  const name = appDisplayName(request.clientName, request.hostKind);

  async function answer(call: () => Promise<McpStatus>) {
    setBusy(true);
    setError(null);
    try {
      setMcpStatus(await call());
    } catch (err) {
      // Answered on another device or expired: re-read, in case the push that removes it was missed.
      const gone = err instanceof ApiError && (err.status === 404 || err.status === 409);
      if (gone) await refetchMcp();
      else setError(errorText(err, "Couldn't send your answer. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="mcp-ask__title">
        <StatusDot status="needs_approval" pr={null} />
        <AppIcon name={request.clientName} redirectHost={request.redirectHost} hostKind={request.hostKind} />
        <span>{name} wants to connect</span>
      </div>
      <div className="mcp-popup__body mcp-ask__body">
        {request.hostKind === "unknown" ? (
          <StatusLine tone="warn">
            vibe-station doesn't know this app. It sends you back to <b>{request.redirectHost}</b>.
          </StatusLine>
        ) : request.hostKind === "local" ? (
          <p>It sends you back to an app on this computer.</p>
        ) : (
          <p>It sends you back to {request.redirectHost}.</p>
        )}
        <div className="mcp-code">{request.code}</div>
        <p>Your browser should show the same code. If you didn't just add vibe-station to an app, press Deny.</p>
        <AccessOptions value={access} onPick={setAccess} />
        {error ? <div className="mcp-error" role="alert">{error}</div> : null}
      </div>
      {/* Outside the scrolling body: Allow is never usable with this out of sight. */}
      {access === "full" ? (
        <div className="mcp-ask__warn">
          <StatusLine tone="warn">{FULL_WARNING}</StatusLine>
        </div>
      ) : null}
      <div className="mcp-ask__foot">
        <span className="mcp-ask__count">{count > 1 ? `1 of ${count}` : ""}</span>
        <button
          type="button"
          className="btn btn--secondary"
          disabled={busy}
          onClick={() => void answer(() => api.denyMcpRequest(request.id))}
        >
          Deny
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy || !armed}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
          onClick={() => void answer(() => api.approveMcpRequest(request.id, access))}
        >
          Allow
        </button>
      </div>
    </>
  );
}
