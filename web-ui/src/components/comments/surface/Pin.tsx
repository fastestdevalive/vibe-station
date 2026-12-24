import { Check, PencilLine } from "lucide-react";
import type { PinState } from "./status";
import "./base.css";

/** One shape per state: dark with a number, amber speech bubble (agent replied), a check (resolved). */
export function PinBadge({ state, number }: { state: PinState | "unfinished"; number?: number }) {
  return (
    <span className={`cm-pn cm-pn--${state}`} aria-hidden="true">
      {state === "resolved" ? <Check size={10} strokeWidth={3} /> : state === "unfinished" ? <PencilLine size={10} /> : number}
    </span>
  );
}
