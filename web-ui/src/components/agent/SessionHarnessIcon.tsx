import { SquareTerminal } from "lucide-react";
import type { Session } from "@/api/types";
import { sessionHarnessKey } from "@/lib/modeIcon";
import { ModeIcon } from "./ModeIcon";

/**
 * The harness mark of one session: bare in Rich Chat, in a terminal frame on a terminal channel. Agents without a mode
 * still get an icon.
 * Decorative: the adjacent name carries the label. A plain terminal draws a terminal glyph.
 */
export function SessionHarnessIcon({ session, size = 14, className }: { session: Session; size?: number; className?: string }) {
  return (
    <span className={className} aria-hidden="true" style={{ display: "inline-flex" }}>
      {session.type === "terminal" ? (
        <SquareTerminal size={size} />
      ) : (
        <ModeIcon iconKey={sessionHarnessKey(session)} channel={session.channel ?? session.draftConfig?.channel} size={size} />
      )}
    </span>
  );
}
