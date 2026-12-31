/** What follows the pointer while an agent is dragged: its mark and name, right at the pointer. */
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";

export function AgentChip({ sessionId, at, note, hidden }: { sessionId: string; at: { x: number; y: number }; note: string | null; hidden: boolean }) {
  const session = useServerStore((s) => s.sessions.find((x) => x.id === sessionId));
  if (!session) return null;
  return (
    <div className="drag-chip" data-drag-chip style={{ transform: `translate(${at.x + 14}px, ${at.y + 16}px)`, visibility: hidden ? "hidden" : undefined }}>
      <div className="drag-chip__body">
        <SessionHarnessIcon session={session} />
        <span>{sessionLabel(session)}</span>
        {note ? <span className="drag-chip__note">{note}</span> : null}
      </div>
    </div>
  );
}
