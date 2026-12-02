import type { ReactNode } from "react";
import type { SessionMeta, TurnState } from "@/api/types";

interface StatusBarProps {
  meta: SessionMeta | null;
  /** Trailing controls (e.g. Find in chat icon). */
  trailingControls?: ReactNode;
}

/** Shared with `MessageList`'s `WorkingIndicator` (Decision 8) — one source of
 *  truth for the turn-state label text instead of duplicating this switch.
 *
 *  The busy labels carry NO trailing "…": they render next to the
 *  `WorkingIndicator`'s animated `•••`, so an ellipsis would read as "dots,
 *  then more dots". The non-busy labels ("Ready" / "Queued (n)" / "Error")
 *  never render beside the dots and are unaffected. */
export function turnLabel(state: TurnState | undefined, queue: number): string {
  switch (state) {
    case "thinking":
      return "Thinking";
    case "responding":
      return "Responding";
    case "tool":
      return "Running tool";
    case "queued":
      return `Queued (${queue})`;
    case "error":
      return "Error";
    default:
      return "Ready";
  }
}

/**
 * Footer row: trailing controls (Find in chat). Text size and the Rich Chat → Terminal switch live in the pane's Chat options button (`components/chat-options/`). Token /
 * context-window usage lives in the composer's status row (`ContextMeter`).
 */
export function StatusBar({ meta, trailingControls }: StatusBarProps) {
  const state = meta?.turnState;

  return (
    <div className="chat-statusbar" data-turn-state={state ?? "idle"}>
      {/* Spacer: keeps the controls overlay right-aligned (space-between). */}
      <div className="chat-statusbar__info" />
      {trailingControls ? <div className="chat-font-overlay">{trailingControls}</div> : null}
    </div>
  );
}
