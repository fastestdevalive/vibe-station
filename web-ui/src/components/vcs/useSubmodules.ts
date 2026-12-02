import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { FileScope, SubmoduleInfo } from "@/api/types";
import { useVcsCacheStore, vcsKey } from "./vcsCacheStore";

/** Window focus / visibility refetches are throttled to this. */
export const FOCUS_THROTTLE_MS = 2000;

export interface UseSubmodulesResult {
  list: SubmoduleInfo[];
  status: "loading" | "ready" | "error";
  error: string | null;
  /** Refetch now (the commit list's refresh button). */
  refresh: () => void;
}

/**
 * The single owner of the submodule list. Keeps the last list while refetching and surfaces errors
 * (no silent `[]`). Refetch triggers: the commit-list cache's `staleSeq` for this worktree (bumped by
 * `useVcsSync` on `worktree:head` / `ws:open` / `ws:resync` — no extra subscription or poller), window
 * focus / visibility (throttled), and `refresh()`.
 */
export function useSubmodules(api: ApiInstance, id: string, scope: FileScope = "worktree"): UseSubmodulesResult {
  const [state, setState] = useState<{ list: SubmoduleInfo[]; status: UseSubmodulesResult["status"]; error: string | null }>({
    list: [],
    status: "loading",
    error: null,
  });
  const generation = useRef(0);
  const lastFetch = useRef(0);
  const staleSeq = useVcsCacheStore((s) => s.entries[vcsKey(scope, id)]?.staleSeq ?? 0);

  const load = useCallback(() => {
    const gen = generation.current;
    lastFetch.current = Date.now();
    api
      .listSubmodules(id, scope)
      .then((list) => {
        if (gen !== generation.current) return;
        setState({ list, status: "ready", error: null });
      })
      .catch((err: unknown) => {
        if (gen !== generation.current) return;
        const error = err instanceof Error ? err.message : String(err);
        setState((prev) => ({ ...prev, status: prev.list.length > 0 && prev.status === "ready" ? "ready" : "error", error }));
      });
  }, [api, id, scope]);

  // Worktree / scope change: drop the old list and fetch the new one.
  useEffect(() => {
    generation.current += 1;
    setState({ list: [], status: "loading", error: null });
    load();
    return () => {
      generation.current += 1;
    };
  }, [load]);

  // Push-driven refetch: skip the first value (the mount fetch above covers it).
  const seenSeq = useRef(staleSeq);
  useEffect(() => {
    if (seenSeq.current === staleSeq) return;
    seenSeq.current = staleSeq;
    load();
  }, [staleSeq, load]);

  useEffect(() => {
    const maybe = () => {
      if (document.visibilityState === "hidden") return;
      if (Date.now() - lastFetch.current < FOCUS_THROTTLE_MS) return;
      load();
    };
    window.addEventListener("focus", maybe);
    document.addEventListener("visibilitychange", maybe);
    return () => {
      window.removeEventListener("focus", maybe);
      document.removeEventListener("visibilitychange", maybe);
    };
  }, [load]);

  const refresh = useCallback(() => {
    setState((prev) => (prev.status === "error" ? { ...prev, status: "loading", error: null } : prev));
    load();
  }, [load]);

  return { list: state.list, status: state.status, error: state.error, refresh };
}
