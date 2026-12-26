import { createElement, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ApiInstance } from "@/api";
import type { CommentThread, TerminalDelivery } from "@/api/types";
import { useScheduledSends } from "@/components/schedule/useScheduledSends";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";

/** Why a `sending` comment has not arrived yet. Absent = just on its way. */
export type SendPhase = "waits" | "scheduled";

type Found = ReadonlyMap<string, SendPhase>;

interface ProbeProps {
  api: ApiInstance;
  sessionId: string;
  /** The receiver's sends, comma separated. */
  sendIds: string;
  /** Its state: a change looks at the queue again. */
  state: string;
  report(sessionId: string, found: Found): void;
}

/** What one receiving agent says about its sends: its scheduled rows and its queued turns. */
function Probe({ api, sessionId, sendIds, state, report }: ProbeProps) {
  const { rows } = useScheduledSends(api, sessionId);
  const [queued, setQueued] = useState<readonly string[]>([]);
  useEffect(() => {
    let live = true;
    void api
      .getMeta?.(sessionId)
      .then((meta) => live && setQueued((meta.queuedTurns ?? []).flatMap((t) => t.comments?.sendId ?? [])))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [api, sessionId, sendIds, state]);
  useEffect(() => {
    const ids = new Set(sendIds.split(","));
    const found = new Map<string, SendPhase>();
    for (const row of rows) {
      if (row.kind !== "pending" || !ids.has(row.id)) continue;
      if (row.phase === "waiting") found.set(row.id, "waits");
      else if (!row.phase || row.phase === "scheduled") found.set(row.id, "scheduled");
    }
    for (const id of queued) if (ids.has(id)) found.set(id, "waits");
    report(sessionId, found);
  }, [rows, queued, sendIds, sessionId, report]);
  return null;
}

/**
 * The queued / scheduled lines of the `sending` rows. Render `probes` (they show nothing) while the list is open.
 * No timers: it looks again when the set of sends or a receiver's state changes.
 */
export function useSendPhases(
  api: ApiInstance,
  threads: readonly CommentThread[],
  deliveries: Record<string, TerminalDelivery> | undefined,
): { phases: Found; probes: ReactNode } {
  const sessions = useServerStore((s) => s.sessions);
  const states = useWorkspaceStore((s) => s.sessionStates);
  const receivers = new Map<string, Set<string>>();
  for (const t of threads) {
    for (const m of t.messages) {
      if (m.state !== "sending" || !m.sendId || !m.sentTo) continue;
      const ids = receivers.get(m.sentTo) ?? new Set<string>();
      receivers.set(m.sentTo, ids.add(m.sendId));
    }
  }
  const [bySession, setBySession] = useState<ReadonlyMap<string, Found>>(() => new Map());
  const report = useCallback((sessionId: string, found: Found) => {
    setBySession((prev) => {
      const old = prev.get(sessionId);
      const same = old ? old.size === found.size && [...found].every(([k, v]) => old.get(k) === v) : !found.size;
      return same ? prev : new Map(prev).set(sessionId, found);
    });
  }, []);

  const probes = [...receivers].map(([sessionId, ids]) =>
    createElement(Probe, {
      key: sessionId,
      api,
      sessionId,
      sendIds: [...ids].sort().join(","),
      state: String(states[sessionId] ?? sessions.find((s) => s.id === sessionId)?.state ?? ""),
      report,
    }),
  );
  const phases = useMemo(() => {
    const out = new Map<string, SendPhase>();
    for (const found of bySession.values()) for (const [id, phase] of found) out.set(id, phase);
    for (const d of Object.values(deliveries ?? {})) if (d.state === "waiting") out.set(d.id, "waits");
    return out;
  }, [bySession, deliveries]);
  return { phases, probes };
}
