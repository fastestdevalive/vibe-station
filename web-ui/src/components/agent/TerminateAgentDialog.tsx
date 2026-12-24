import { useEffect, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { useIsMobile } from "@/hooks/useIsMobile";
import { apiErrorText } from "@/lib/apiErrorText";
import { sessionLabel } from "@/lib/sessionLabel";
import { showToast } from "@/lib/toast";

/** The confirm behind "Terminate agent…". Cancel holds focus: the safe answer is the default one. */
export function TerminateAgentDialog({
  api,
  session,
  subagentCount,
  onClose,
}: {
  api: ApiInstance;
  session: Session;
  subagentCount: number;
  onClose: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // After the Dialog's own first-focusable pass.
  useEffect(() => {
    const t = setTimeout(() => cancelRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, []);
  // Tabs can only be hidden on desktop.
  const isMobile = useIsMobile();
  const name = sessionLabel(session);
  const n = subagentCount;
  return (
    <Dialog
      open
      title={`Terminate ${name}?`}
      onClose={onClose}
      footer={
        <>
          <button type="button" ref={cancelRef} className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              onClose();
              void api
                .terminateSession(session.id)
                .catch((err) => showToast(apiErrorText(err, "Failed to terminate session.")));
            }}
          >
            Terminate agent
          </button>
        </>
      }
    >
      <p>
        The agent stops and its row goes.
        {n > 0 ? ` Its ${n} subagent${n > 1 ? "s keep" : " keeps"} running and stop${n > 1 ? "" : "s"} reporting to it.` : ""}
        {isMobile ? "" : " Hide the tab instead to keep it running."}
      </p>
    </Dialog>
  );
}
