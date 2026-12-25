import type { ApiInstance } from "@/api";
import type { RevertPreview, UndoPreview } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { RevertFileList } from "./RevertFileList";
import { APPROXIMATE_MEMORY_TEXT, hasContent, holdsMessage } from "./revertModel";
import { readComposer } from "../composerHandoff";
import { BUSY_REASON } from "./turnActionsModel";
import type { RevertDialogState, RevertFlow } from "./useRevertFlow";
import "./revert.css";

const WORDS = {
  revert: {
    title: "Revert to before this message?",
    checkbox: "Revert file changes",
    footer: "Edits by you and other agents stay, unless you tick a file marked as changed by others. Commits stay.",
    button: "Revert",
  },
  undo: {
    title: "Undo revert?",
    checkbox: "Restore file changes",
    footer: "Edits made since the revert stay, unless you tick them.",
    button: "Undo revert",
  },
};

/** The lines above the list: what happens to the chat and to the composer. */
function Summary({ api, dialog }: { api: ApiInstance; dialog: RevertDialogState }) {
  const { preview, mode, sessionId } = dialog;
  if (!preview) return null;
  const composer = readComposer(api, sessionId);
  if (mode === "revert") {
    const { messageText, messagesRemoved } = preview as RevertPreview;
    return (
      <>
        <p className="revert-dialog__line revert-dialog__message">
          The agent forgets “{messageText}” and everything after it{messagesRemoved > 1 ? ` (${messagesRemoved} messages)` : ""}.
        </p>
        {hasContent(composer) ? (
          <p className="revert-dialog__line revert-dialog__warn">Your draft in the composer will be replaced by this message.</p>
        ) : null}
      </>
    );
  }
  const { messagesRestored, message, replacedDraft } = preview as UndoPreview;
  const unchanged = holdsMessage(composer, message);
  return (
    <>
      <p className="revert-dialog__line">
        {messagesRestored === 1
          ? "The removed message and the agent's memory of it come back."
          : `The ${messagesRestored} removed messages and the agent's memory of them come back.`}
      </p>
      {unchanged && replacedDraft ? (
        <p className="revert-dialog__line">Your earlier draft goes back into the composer.</p>
      ) : null}
      {unchanged ? null : (
        <p className="revert-dialog__line">
          What is in the composer now stays.{replacedDraft ? " Your earlier draft does not come back." : ""}
        </p>
      )}
    </>
  );
}

/** Asks before a Revert or an Undo, and lists the files it would write. */
export function RevertDialog({ api, flow, busy }: { api: ApiInstance; flow: RevertFlow; busy: boolean }) {
  const { dialog } = flow;
  if (!dialog) return null;
  const words = WORDS[dialog.mode];
  const { preview } = dialog;
  const approximate = preview && "memory" in preview && preview.memory === "approximate";
  return (
    <Dialog
      open
      title={words.title}
      onClose={flow.close}
      footer={
        <>
          <button type="button" className="btn btn--secondary" data-autofocus onClick={flow.close} disabled={dialog.submitting}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!preview || busy || dialog.submitting}
            {...(busy ? { title: BUSY_REASON } : {})}
            onClick={() => void flow.submit()}
          >
            {words.button}
          </button>
        </>
      }
    >
      <Summary api={api} dialog={dialog} />
      {approximate ? <p className="revert-dialog__line revert-dialog__warn">{APPROXIMATE_MEMORY_TEXT}</p> : null}
      {dialog.refreshed > 0 ? (
        <p className="revert-dialog__line revert-dialog__warn" role="alert">
          Files changed. Check the list again.
        </p>
      ) : null}
      <RevertFileList dialog={dialog} flow={flow} checkboxLabel={words.checkbox} />
      <p className="revert-dialog__note">{words.footer}</p>
      {busy ? <p className="revert-dialog__note" role="status">{BUSY_REASON}</p> : null}
    </Dialog>
  );
}
