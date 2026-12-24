import { useState } from "react";
import { apiErrorText } from "@/lib/apiErrorText";
import { showToast } from "@/lib/toast";

/** Run a write; a failure is toasted (never with the body) and reported as `false`. */
export async function attempt(write: () => Promise<unknown>, fallback: string): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (e) {
    showToast(apiErrorText(e, fallback));
    return false;
  }
}

/** A textarea with Cancel / Save. `onSave` returning false keeps the editor open with its text. */
export function TextEditor({
  initial = "",
  label,
  rows = 3,
  autoFocus = true,
  onSave,
  onCancel,
}: {
  initial?: string;
  label: string;
  rows?: number;
  /** False when a field above it should get the cursor. */
  autoFocus?: boolean;
  onSave: (text: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="vibe-editor"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        void onSave(text).then((ok) => !ok && setBusy(false));
      }}
    >
      <textarea autoFocus={autoFocus} className="vibe-input" aria-label={label} rows={rows} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="vibe-editor__actions">
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn--primary" disabled={busy}>
          Save
        </button>
      </div>
    </form>
  );
}
