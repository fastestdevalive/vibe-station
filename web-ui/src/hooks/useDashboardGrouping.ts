import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { ConnectionState } from "@/api/client";
import type { DashboardGrouping, DashboardGroupingDoc, WSEvent } from "@/api/types";
import { getClientId } from "@/components/draftsync/clientId";

export interface DashboardGroupingState {
  grouping: DashboardGrouping;
  status: "loading" | "ready" | "unsupported";
  setGrouping: (g: DashboardGrouping) => void;
  disabled: boolean;
}

export interface DashboardGroupingOptions {
  /** Called with a short message when a PUT fails over HTTP (the caller renders the Toast). */
  onError?: (message: string) => void;
}

export const GROUPING_CACHE_KEY = "vst.dashboard.grouping.cache";
export const GROUPING_FETCH_TIMEOUT_MS = 5000;

type ChangedEvent = Extract<WSEvent, { type: "dashboard-grouping:changed" }>;

function readCache(): DashboardGrouping | null {
  try {
    const v = localStorage.getItem(GROUPING_CACHE_KEY);
    return v === "agents" || v === "worktrees" ? v : null;
  } catch {
    return null;
  }
}

function writeCache(g: DashboardGrouping): void {
  try {
    localStorage.setItem(GROUPING_CACHE_KEY, g);
  } catch {
    // storage unavailable: the cache is only a first-paint guess
  }
}

/** Server-shared dashboard grouping (Decision 11): cached first paint, GET is
 *  authoritative, optimistic PUT with buffered events, own echoes dropped. */
export function useDashboardGrouping(api: ApiInstance, opts?: DashboardGroupingOptions): DashboardGroupingState {
  const [cache] = useState(readCache);
  const [grouping, setGroupingState] = useState<DashboardGrouping>(cache ?? "agents");
  const [status, setStatus] = useState<DashboardGroupingState["status"]>(cache ? "ready" : "loading");
  const [fetchFailed, setFetchFailed] = useState(false);
  const [online, setOnline] = useState(true);

  const heldRevision = useRef(0);
  const confirmed = useRef<DashboardGrouping>(cache ?? "agents");
  const putsInFlight = useRef(0);
  const buffered = useRef<ChangedEvent[]>([]);
  const onError = useRef(opts?.onError);
  onError.current = opts?.onError;

  const adopt = useCallback((g: DashboardGrouping, revision: number) => {
    heldRevision.current = revision;
    confirmed.current = g;
    writeCache(g);
    setGroupingState(g);
  }, []);

  const applyEvent = useCallback(
    (ev: ChangedEvent) => {
      if (ev.clientId === getClientId() || ev.revision <= heldRevision.current) return;
      adopt(ev.grouping, ev.revision);
    },
    [adopt],
  );

  const applyDoc = useCallback(
    (doc: DashboardGroupingDoc | null) => {
      if (doc === null) {
        setStatus("unsupported");
        setGroupingState("agents");
        return;
      }
      // GET replaces authoritatively (the revision drop applies to WS events only).
      adopt(doc.grouping, doc.revision);
      setFetchFailed(false);
      setStatus("ready");
    },
    [adopt],
  );

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const fetchOnce = () => {
      api.getDashboardGrouping().then(
        (doc) => {
          if (!alive) return;
          settled = true;
          clearTimeout(timer);
          applyDoc(doc);
        },
        () => {
          if (!alive) return;
          settled = true;
          clearTimeout(timer);
          setFetchFailed(true);
          // Without a cached guess there is nothing to show: Agents, toggle disabled.
          setStatus((s) => (s === "loading" ? "ready" : s));
        },
      );
    };

    timer = setTimeout(() => {
      if (!alive || settled) return;
      setFetchFailed(true);
      setStatus((s) => (s === "loading" ? "ready" : s));
    }, GROUPING_FETCH_TIMEOUT_MS);
    fetchOnce();

    const offEvent = api.on("dashboard-grouping:changed", (e) => {
      const ev = e as ChangedEvent;
      if (putsInFlight.current > 0) buffered.current.push(ev);
      else applyEvent(ev);
    });
    const refetch = () => fetchOnce();
    const offOpen = api.on("ws:open", refetch);
    const offResync = api.on("ws:resync", refetch);
    const offConn = api.subscribeConnection((s: ConnectionState) => setOnline(s === "online"));

    return () => {
      alive = false;
      clearTimeout(timer);
      offEvent();
      offOpen();
      offResync();
      offConn();
    };
  }, [api, applyDoc, applyEvent]);

  const setGrouping = useCallback(
    (g: DashboardGrouping) => {
      const previous = confirmed.current;
      if (g === previous && g === grouping) return;
      setGroupingState(g);
      putsInFlight.current += 1;
      api.putDashboardGrouping(g, getClientId()).then(
        (doc) => {
          putsInFlight.current -= 1;
          adopt(doc.grouping, doc.revision);
          if (putsInFlight.current === 0) {
            // Events that arrived mid-PUT apply only if newer than the PUT reply.
            const pending = buffered.current;
            buffered.current = [];
            for (const ev of pending) applyEvent(ev);
          }
        },
        (err: unknown) => {
          putsInFlight.current -= 1;
          if (putsInFlight.current === 0) buffered.current = [];
          setGroupingState(confirmed.current);
          const message = err instanceof Error && err.message ? err.message : "Could not save the dashboard grouping";
          onError.current?.(message);
        },
      );
    },
    [api, grouping, adopt, applyEvent],
  );

  return { grouping, status, setGrouping, disabled: !online || fetchFailed };
}
