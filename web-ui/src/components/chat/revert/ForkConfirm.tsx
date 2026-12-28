import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { BUSY_REASON } from "./turnActionsModel";
import type { ForkAsk, ForkFlow } from "./useForkFlow";

const FROM_MESSAGE =
  "A new agent opens with the chat up to before this message, and the message in its composer. This chat stays as it is.";
const FROM_REPLY = "A new agent opens with the chat up to this reply. This chat stays as it is.";

/**
 * The dialog takes no answer this soon after opening: the second click of a double click on a row's
 * Fork icon lands on the backdrop (closing it) or, on a phone, on its Fork button (forking unasked).
 */
export const FORK_SETTLE_MS = 500;

interface ForkConfirmProps {
  flow: ForkFlow;
  /** A turn started while the dialog was open. */
  busy: boolean;
  /** An archived chat takes no Fork. */
  archived: boolean;
}

/** Asked before a Fork. */
export function ForkConfirm(props: ForkConfirmProps) {
  return props.flow.pending ? <OpenForkConfirm {...props} pending={props.flow.pending} /> : null;
}

function OpenForkConfirm({ flow, busy, archived, pending }: ForkConfirmProps & { pending: ForkAsk }) {
  const { cancel, confirm } = flow;
  const { pathname } = useLocation();
  const [openedOn] = useState(pathname);
  const [openedAt] = useState(() => Date.now());
  // Panes stay mounted off screen and the dialog is portalled out of them, so leaving the chat
  // (Back, quick-opening another chat) must drop the ask, or it would sit over that chat.
  const gone = archived || pathname !== openedOn;
  useEffect(() => {
    if (gone) cancel();
  }, [gone, cancel]);
  if (gone) return null;

  const settled = (answer: () => void) => () => {
    if (Date.now() - openedAt >= FORK_SETTLE_MS) answer();
  };
  const body = pending.include === "before" ? FROM_MESSAGE : FROM_REPLY;
  return (
    <ConfirmDialog
      open
      title="Fork this chat?"
      message={busy ? `${body}\n\n${BUSY_REASON}` : body}
      confirmLabel="Fork"
      destructive={false}
      confirmDisabled={busy}
      onCancel={settled(cancel)}
      onConfirm={settled(confirm)}
    />
  );
}
