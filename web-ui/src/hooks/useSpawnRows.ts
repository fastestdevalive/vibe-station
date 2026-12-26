import { useEffect, useMemo, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { NormalizedEvent, Session } from "@/api/types";
import type { RenderItem } from "@/components/chat/renderItem";
import { spawnKindsOf } from "@/components/chat/spawnCommand";
import { findSpawns, flattenTools, type RunSpawns, type SpawnRow } from "@/components/chat/spawnedAgents";
import type { ToolCallEntry } from "@/components/chat/toolFormat";
import { useServerStore } from "./useServerStore";
import { useSpawnRecords } from "./useSpawnRecords";

const NO_SESSIONS: Session[] = [];

export interface UseSpawnRowsInput {
  api: ApiInstance | undefined;
  sessionId: string | undefined;
  items: RenderItem[];
  events: NormalizedEvent[];
  turnActive: boolean | undefined;
  activeTurnId: string | undefined;
  pendingToolCallIds: ReadonlySet<string>;
}

/**
 * Agents started from this chat: matched once over the whole loaded transcript, then sliced per tool run by the
 * returned function (undefined for a run with no spawn call).
 */
export function useSpawnRows({
  api,
  sessionId,
  items,
  events,
  turnActive,
  activeTurnId,
  pendingToolCallIds,
}: UseSpawnRowsInput): (runTools: ToolCallEntry[]) => RunSpawns | undefined {
  const tools = useMemo<ToolCallEntry[]>(() => items.flatMap((it) => (it.type === "toolRun" ? it.tools : [])), [items]);
  const hasSpawnCall = useMemo(() => flattenTools(tools).some((t) => spawnKindsOf(t)), [tools]);
  const spawnsOn = hasSpawnCall && !!sessionId && typeof api?.listSpawns === "function";
  const { records, loaded, refreshing } = useSpawnRecords(api, sessionId, spawnsOn);
  const sessions = useServerStore((s) => (spawnsOn ? s.sessions : NO_SESSIONS));
  const seenPending = useRef(new Set<string>());
  const spawnRows = useMemo<Map<string, SpawnRow[]> | null>(() => {
    if (!spawnsOn) return null;
    const turnEndTs = new Map<string, string>();
    for (const ev of events) if (ev.turnId && ev.turnId !== activeTurnId) turnEndTs.set(ev.turnId, ev.ts);
    const denied = new Set<string>();
    for (const it of items) {
      if (it.type === "status" && it.permission?.choice === "deny" && it.permission.toolCallId) denied.add(it.permission.toolCallId);
    }
    return findSpawns({
      tools,
      records,
      sessions,
      loaded,
      refreshing,
      // A ref, deliberately not a dependency: the effect below writes it from this memo's own result, and it only
      // needs to be current when one of the real inputs (records, the turn state) triggers the next match.
      seenPending: seenPending.current,
      turnActive: !!turnActive,
      activeTurnId,
      turnEndTs,
      pendingApprovals: pendingToolCallIds,
      denied,
    });
  }, [spawnsOn, events, items, tools, records, sessions, loaded, refreshing, turnActive, activeTurnId, pendingToolCallIds]);
  useEffect(() => {
    for (const [callId, rows] of spawnRows ?? []) {
      if (rows.some((r) => r.kind === "starting" || r.kind === "approval")) seenPending.current.add(callId);
      else seenPending.current.delete(callId);
    }
  }, [spawnRows]);
  return (runTools) => {
    if (!spawnRows) return undefined;
    const callIds = flattenTools(runTools).map((t) => t.id).filter((id) => spawnRows.has(id));
    if (callIds.length === 0) return undefined;
    return { callIds, rows: callIds.flatMap((id) => spawnRows.get(id)!), loaded, selfId: sessionId };
  };
}
