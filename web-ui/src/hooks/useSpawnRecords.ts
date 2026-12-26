import { useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { SpawnRecord } from "@/api/types";
import { useServerStore } from "./useServerStore";

/** Coalesces a burst of session creates / deletes into one refetch. */
const REFETCH_DEBOUNCE_MS = 100;
const EMPTY: SpawnRecord[] = [];
/** Last fetched records per session: read on mount, then revalidated. This hook is its only writer. */
const cache = new Map<string, SpawnRecord[]>();

/** The session ids known when the last settled (applied or failed) request of a session was issued. */
const knownAtIssue = new Map<string, ReadonlySet<string>>();

export function __resetSpawnRecordsForTests(): void {
  cache.clear();
  knownAtIssue.clear();
}

export interface SpawnRecordsState {
  records: SpawnRecord[];
  /** True on a cache hit or once the first request settled (success or error). */
  loaded: boolean;
  /** The store holds a session the records were not yet refetched for. */
  refreshing: boolean;
}

/**
 * The spawn records of `sessionId`. Refetched when the set of known sessions changes and on reconnect; an error
 * with nothing cached (an older daemon) reads as no records.
 */
export function useSpawnRecords(api: ApiInstance | undefined, sessionId: string | undefined, enabled: boolean): SpawnRecordsState {
  const active = enabled && !!api && !!sessionId && typeof api.listSpawns === "function";
  const sessionsKey = useServerStore((s) => (active ? s.sessions.map((x) => x.id).sort().join(",") : ""));
  const [, setVersion] = useState(0);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const [reconnects, setReconnects] = useState(0);
  const fetchedFor = useRef<string | null>(null);
  const issued = useRef(0);
  const applied = useRef(0);
  const settled = useRef(0);

  useEffect(() => {
    if (!active || typeof api.subscribeConnection !== "function") return undefined;
    let wasDown = false;
    return api.subscribeConnection((state) => {
      if (state !== "online") wasDown = true;
      else if (wasDown) {
        wasDown = false;
        setReconnects((n) => n + 1);
      }
    });
  }, [active, api]);

  useEffect(() => {
    if (!active) return undefined;
    const run = () => {
      const seq = ++issued.current;
      const settle = () => {
        if (seq < settled.current) return;
        settled.current = seq;
        knownAtIssue.set(sessionId, new Set(sessionsKey.split(",")));
        setVersion((v) => v + 1);
      };
      void api
        .listSpawns(sessionId)
        .then((records) => {
          if (seq < applied.current) return;
          applied.current = seq;
          cache.set(sessionId, records);
          settle();
        })
        .catch(() => {
          setFailedFor(sessionId);
          settle();
        });
    };
    if (fetchedFor.current !== sessionId) {
      fetchedFor.current = sessionId;
      run();
      return undefined;
    }
    const timer = window.setTimeout(run, REFETCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [active, api, sessionId, sessionsKey, reconnects]);

  const cached = sessionId ? cache.get(sessionId) : undefined;
  // Computed during render, so no frame shows the new session without the flag.
  const known = active ? knownAtIssue.get(sessionId) : undefined;
  return {
    records: cached ?? EMPTY,
    loaded: cached !== undefined || (!!sessionId && failedFor === sessionId),
    refreshing: !!known && sessionsKey.split(",").some((id) => !!id && !known.has(id)),
  };
}
