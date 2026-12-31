import { getSpaceById } from "@/components/spaces/spaceData";
import { isSessionTab } from "@/lib/baseLayout";
import type { DragSource } from "./types";

/** The agent being dragged, from a sidebar row, a tab or an agent's bar. */
export function draggedAgentId(source: DragSource | null): string | null {
  if (source?.kind === "session") return source.sessionId;
  if (source?.kind === "space-member") return getSpaceById(source.spaceId)?.members.find((m) => m.id === source.memberId)?.sessionId ?? null;
  return source?.kind === "tab" && source.tab.kind === "agent" && isSessionTab(source.tab) ? source.tab.sessionId : null;
}
