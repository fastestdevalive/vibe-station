import { useContext } from "react";
import { Undo2 } from "lucide-react";
import type { RevertCard as Card } from "@/api/types";
import { TurnActionsContext } from "./TurnActions";
import "./revert.css";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The divider left where reverted messages were; offers Undo while the daemon does. */
export function RevertCard({ card }: { card: Card }) {
  const ctx = useContext(TurnActionsContext);
  const at = new Date(card.revertedTo);
  const time = Number.isNaN(at.getTime()) ? "" : ` ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  const onUndo = ctx?.revert?.undoRevertId === card.revertId ? ctx.onUndo : undefined;
  return (
    <div className="chat-session-break" role="note">
      <div className="chat-session-break__rule" aria-hidden="true" />
      <div className="chat-session-break__card">
        <div className="chat-session-break__row">
          <Undo2 size={14} aria-hidden />
          <span className="chat-session-break__title">Reverted to before{time || " a message"}</span>
        </div>
        <div className="chat-session-break__sub">
          {plural(card.filesReverted, "file")} reverted, {plural(card.messagesRemoved, "message")} removed
        </div>
        {onUndo ? (
          <button type="button" className="btn btn--secondary revert-card__undo" onClick={onUndo}>
            Undo revert
          </button>
        ) : null}
      </div>
      <div className="chat-session-break__rule" aria-hidden="true" />
    </div>
  );
}
