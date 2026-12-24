import type { TurnState } from "@/api/types";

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
