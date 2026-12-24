import { useResetProgress } from "@/hooks/useResetProgress";
import type { ApiInstance } from "@/api";

interface ResetPendingBarProps {
  api: Pick<ApiInstance, "cancelReset">;
  sessionId: string | null | undefined;
}

/**
 * The pill in the agent bar while a reset/switch request is held open (Decision 9): the pane stays usable
 * (chat composer disabled separately), and clicking it cancels (`POST /sessions/:id/reset/cancel`).
 */
export function ResetPendingBar({ api, sessionId }: ResetPendingBarProps) {
  const kind = useResetProgress((s) => (sessionId ? s.active[sessionId] : undefined));
  if (!sessionId || !kind) return null;
  const summary = kind === "summary";
  const label = summary ? "Writing the summary… up to 2 min" : "Waiting for the current turn…";
  return (
    <button
      type="button"
      className="reset-pending-bar"
      title={`Start fresh is ${summary ? "writing the summary" : "waiting for the current turn to end"}. Click to cancel it.`}
      onClick={() => void api.cancelReset(sessionId).catch(() => {})}
    >
      <span className="chat-spinner" aria-hidden />
      <span className="reset-pending-bar__label" role="status">{label}</span>
    </button>
  );
}
