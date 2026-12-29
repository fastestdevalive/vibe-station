import type { ApiInstance } from "@/api";
import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { useServerStore } from "@/hooks/useServerStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { shortcutHints } from "@/lib/shortcutHints";
import { showToast } from "@/lib/toast";

/** The one confirm for ending a shell, from its tab menu or its right-click menu. */
export function TerminateTerminalDialog({
  api,
  sessionId,
  onClose,
}: {
  api: Pick<ApiInstance, "terminateSession">;
  sessionId: string;
  onClose: () => void;
}) {
  // A Vibe has no "New terminal" of its own, so its confirm doesn't promise one.
  const inVibe = useServerStore((s) => !!s.sessions.find((x) => x.id === sessionId)?.vibeId);
  const reopen = inVibe ? "" : ` A new one opens from ⋯ › Terminal (${shortcutHints().terminal}).`;
  return (
    <ConfirmDialog
      open
      title="Terminate this terminal?"
      message={`Its shell and anything running in it stop. Hide the tab instead to keep it running.${reopen}`}
      confirmLabel="Terminate terminal"
      onCancel={onClose}
      onConfirm={() => {
        const id = resolveSupersededChain(sessionId, useServerStore.getState().sessions);
        onClose();
        void api
          .terminateSession(id)
          .then(() => showToast("Terminated the terminal."))
          .catch((err) => showToast(apiErrorText(err, "Couldn't terminate the terminal.")));
      }}
    />
  );
}
