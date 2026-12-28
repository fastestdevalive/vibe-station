import { useState } from "react";
import type { ApiInstance } from "@/api";
import { Dialog } from "@/components/dialogs/Dialog";
import { useServerStore } from "@/hooks/useServerStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { sessionLabel } from "@/lib/sessionLabel";

/** "Rename…" from an agent's ⋮ menu. */
export function RenameAgentDialog({ api, sessionId, onClose }: { api: ApiInstance; sessionId: string; onClose: () => void }) {
  const session = useServerStore((s) => s.sessions.find((x) => x.id === sessionId));
  const [initial] = useState(() => (session ? sessionLabel(session) : ""));
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    const typed = name.trim();
    if (!typed || busy) return;
    // Saving the name it already shows is not a rename: it must not pin an automatic name
    // (which may be longer than the limit below, so compare before cutting).
    if (typed === initial) return onClose();
    const next = typed.slice(0, 60);
    setBusy(true);
    setError(null);
    try {
      await api.renameSession(sessionId, next);
      onClose();
    } catch (err) {
      setError(apiErrorText(err, "Couldn't rename the agent."));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Rename agent"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <input
        type="text"
        className="input"
        aria-label="Agent name"
        value={name}
        maxLength={60}
        data-autofocus
        autoFocus
        onFocus={(e) => e.target.select()}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) void save();
        }}
      />
      {error ? <div className="dialog-error" role="alert">{error}</div> : null}
    </Dialog>
  );
}
