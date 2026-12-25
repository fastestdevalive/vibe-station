import { createContext, useContext, type ReactNode } from "react";
import { Undo2 } from "lucide-react";
import type { ForkBody, RevertMeta } from "@/api/types";
import { useIsTouch } from "@/hooks/useIsTouch";
import { showToast } from "@/lib/toast";
import { ForkIcon } from "./ForkIcon";
import { turnActions, type TurnAction, type TurnRow } from "./turnActionsModel";

export interface TurnActionsContextValue {
  /** A turn runs or is queued. */
  busy: boolean;
  runningTurnId?: string;
  revert?: RevertMeta;
  onFork: (turnId: string, include: ForkBody["include"]) => void;
  /** Absent: rows have no Revert icon. */
  onRevert?: (turnId: string) => void;
  /** The revert card's button. */
  onUndo?: () => void;
}

/** Provided by the message list; a chat without it (a subagent view) has no icons. */
export const TurnActionsContext = createContext<TurnActionsContextValue | null>(null);

/** A dimmed icon stays focusable and says why; a touch tap shows the reason. */
function ActionButton({ label, state, onClick, children }: { label: string; state: TurnAction; onClick: () => void; children: ReactNode }) {
  const isTouch = useIsTouch();
  return (
    <button
      type="button"
      className="chat-actions__btn"
      aria-label={label}
      aria-disabled={state.enabled ? undefined : true}
      title={state.reason ?? label}
      onClick={() => {
        if (state.enabled) onClick();
        else if (isTouch && state.reason) showToast(state.reason);
      }}
    >
      {children}
    </button>
  );
}

/** The Fork and Revert icons of one message row. */
export function TurnActions(row: Omit<TurnRow, "running">) {
  const ctx = useContext(TurnActionsContext);
  if (!ctx) return null;
  const { fork, revert } = turnActions({ ...row, running: row.turnId === ctx.runningTurnId }, ctx.revert, ctx.busy);
  const user = row.kind === "user";
  return (
    <>
      {fork ? (
        <ActionButton
          label={user ? "Fork from before this message" : "Fork from this reply"}
          state={fork}
          onClick={() => ctx.onFork(row.turnId, user ? "before" : "through")}
        >
          <ForkIcon size="1.15em" />
        </ActionButton>
      ) : null}
      {revert && ctx.onRevert ? (
        <ActionButton label="Revert to before this message" state={revert} onClick={() => ctx.onRevert?.(row.turnId)}>
          <Undo2 size="1.15em" aria-hidden />
        </ActionButton>
      ) : null}
    </>
  );
}
