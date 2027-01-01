import { useEffect, useMemo, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { NormalizedEvent, Session, Worktree } from "@/api/types";
import type { RenderItem } from "@/components/chat/renderItem";
import { spawnKindsOf } from "@/components/chat/spawnCommand";
import { findSpawns, flattenTools, type SpawnRow } from "@/components/chat/spawnedAgents";
import type { ToolCallEntry } from "@/components/chat/toolFormat";
import { useServerStore } from "./useServerStore";
import { useSpawnRecords } from "./useSpawnRecords";

const NO_SESSIONS: Session[] = [];
const NO_WORKTREES: Worktree[] = [];
const NO_TREES: ReadonlyMap<string, SpawnRow[]> = new Map();

interface UseSpawnRowsInput {
  api: ApiInstance | undefined;
  sessionId: string | undefined;
  items: RenderItem[];
  events: NormalizedEvent[];
  turnActive: boolean | undefined;
  runningTurnId: string | undefined;
  pendingToolCallIds: ReadonlySet<string>;
}

/**
 * Agents started from this chat, matched once over the whole loaded transcript and grouped per turn, rows in call
 * order. The key is the turn id (a tool without one: its tool run's item id); turns with no rows are absent.
 */
export function useSpawnRows({
  api,
  sessionId,
  items,
  events,
  turnActive,
  runningTurnId,
  pendingToolCallIds,
}: UseSpawnRowsInput): ReadonlyMap<string, SpawnRow[]> {
  const tools = useMemo<ToolCallEntry[]>(() => items.flatMap((it) => (it.type === "toolRun" ? it.tools : [])), [items]);
  const hasSpawnCall = useMemo(() => flattenTools(tools).some((t) => spawnKindsOf(t)), [tools]);
  const spawnsOn = hasSpawnCall && !!sessionId && typeof api?.listSpawns === "function";
  const { records, loaded, refreshing } = useSpawnRecords(api, sessionId, spawnsOn);
  const sessions = useServerStore((s) => (spawnsOn ? s.sessions : NO_SESSIONS));
  const worktrees = useServerStore((s) => (spawnsOn ? s.worktrees : NO_WORKTREES));
  const seenPending = useRef(new Set<string>());
  const spawnRows = useMemo<Map<string, SpawnRow[]> | null>(() => {
    if (!spawnsOn) return null;
    const turnEndTs = new Map<string, string>();
    for (const ev of events) if (ev.turnId && ev.turnId !== runningTurnId) turnEndTs.set(ev.turnId, ev.ts);
    const denied = new Set<string>();
    for (const it of items) {
      if (it.type === "status" && it.permission?.choice === "deny" && it.permission.toolCallId) denied.add(it.permission.toolCallId);
    }
    return findSpawns({
      tools,
      records,
      sessions,
      worktrees,
      loaded,
      refreshing,
      // A ref, deliberately not a dependency: the effect below writes it from this memo's own result, and it only
      // needs to be current when one of the real inputs (records, the turn state) triggers the next match.
      seenPending: seenPending.current,
      turnActive: !!turnActive,
      activeTurnId: runningTurnId,
      turnEndTs,
      pendingApprovals: pendingToolCallIds,
      denied,
    });
  }, [spawnsOn, events, items, tools, records, sessions, worktrees, loaded, refreshing, turnActive, runningTurnId, pendingToolCallIds]);
  useEffect(() => {
    for (const [callId, rows] of spawnRows ?? []) {
      if (rows.some((r) => r.kind === "starting" || r.kind === "approval")) seenPending.current.add(callId);
      else seenPending.current.delete(callId);
    }
  }, [spawnRows]);
  return useMemo(() => {
    if (!spawnRows) return NO_TREES;
    const trees = new Map<string, SpawnRow[]>();
    for (const item of items) {
      if (item.type !== "toolRun") continue;
      for (const top of item.tools) {
        const turnKey = top.turnId ?? item.id;
        // A harness subagent's calls join its parent turn's tree.
        const rows = flattenTools([top]).flatMap((t) => spawnRows.get(t.id) ?? []);
        if (rows.length > 0) trees.set(turnKey, [...(trees.get(turnKey) ?? []), ...rows]);
      }
    }
    return trees;
  }, [spawnRows, items]);
}
