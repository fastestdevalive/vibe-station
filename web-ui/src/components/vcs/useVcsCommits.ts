import { useEffect, useMemo, useState, useCallback } from "react";
import type { ApiInstance } from "@/api";
import type { CommitLogEntry, CompareBase, FileScope } from "@/api/types";
import { useVcsCacheStore, vcsListKey, type VcsStatus } from "./vcsCacheStore";

export const VCS_PAGE_SIZE = 50;
/** Mirrors the clamp `GET /worktrees/:id/commits` applies server-side. */
export const VCS_SERVER_MAX_LIMIT = 1000;
/** A revalidation shows its spinner only after this delay: a fast refresh never flickers. */
const REFRESHING_DELAY_MS = 300;

interface Inflight {
  controller: AbortController;
  limit: number;
  /** The entry's `staleSeq` when this request started: its result covers exactly that staleness. */
  seqAtStart: number;
}
/** One in-flight revalidation per cache key. */
const inflight = new Map<string, Inflight>();
/** Worktrees already focused this page session (their `origin/<base>` refresh is then driven by the daemon). */
const focusedWorktrees = new Set<string>();

const EMPTY: CommitLogEntry[] = [];

export interface UseVcsCommitsOptions {
  api: ApiInstance;
  id: string;
  scope: FileScope;
  submodule?: string;
  /** Only commits touching this folder. */
  dir?: string;
  compareBase?: CompareBase;
  pageLimit?: number;
}

export interface UseVcsCommitsResult {
  /** The current page (the lookahead entry used for `hasMore` is never returned). */
  commits: CommitLogEntry[];
  hasMore: boolean;
  status: VcsStatus;
  /** A revalidation is in flight for longer than `REFRESHING_DELAY_MS`. */
  refreshing: boolean;
  error: string | undefined;
  /** Age of the rows in ms, or null when nothing was fetched yet. Read at render time. */
  staleAgeMs: number | null;
  refresh: () => void;
  loadMore: () => void;
}

/**
 * Starts one revalidation for a cache key. It fills the module-level store even after the list unmounts, so a
 * warm reopen paints from the cache. A cold entry (no ready rows) starts in `loading`.
 */
function revalidate(api: ApiInstance, key: string, id: string, scope: FileScope, submodule: string | undefined, compareBase: CompareBase, limit: number, join = false, dir?: string): void {
  const store = useVcsCacheStore.getState();
  const cur = store.entries[key];
  const seqNow = cur?.staleSeq ?? 0;
  const running = inflight.get(key);
  // A mount, or the stale effect of the same commit, joins the request already running for this key when it has the
  // same page size and already covers the entry's staleness. refresh() and loadMore() always start a new one.
  if (join && running && running.limit === limit && running.seqAtStart === seqNow) return;
  running?.controller.abort();
  const controller = new AbortController();
  inflight.set(key, { controller, limit, seqAtStart: seqNow });
  store.beginLoad(key, { cold: cur?.status !== "ready", pageLimit: limit });
  api
    .listCommits(id, limit + 1, scope, submodule, compareBase, ...(dir ? [dir] : []))
    .then((list) => {
      if (controller.signal.aborted) return;
      inflight.delete(key);
      useVcsCacheStore.getState().replace(key, list, limit, seqNow);
    })
    .catch((err: unknown) => {
      if (controller.signal.aborted) return;
      inflight.delete(key);
      useVcsCacheStore.getState().fail(key, err instanceof Error ? err.message : String(err), seqNow);
    });
}

/** Forget in-flight requests and the per-session focus set (demo remounts and tests). */
export function resetVcsRevalidation(): void {
  for (const c of inflight.values()) c.controller.abort();
  inflight.clear();
  focusedWorktrees.clear();
}

/**
 * Commit list for one (scope, id, submodule). Paints the cached entry at once, then revalidates on mount, when the
 * entry turns stale (`useVcsSync`), and on `refresh()`. The first mount per worktree, and every `refresh()`, also
 * calls `focusWorktree` so the daemon refreshes `origin/<base>` in the background (worktree scope only).
 */
export function useVcsCommits({ api, id, scope, submodule, dir, compareBase = "base", pageLimit = VCS_PAGE_SIZE }: UseVcsCommitsOptions): UseVcsCommitsResult {
  const key = dir ? `${vcsListKey(scope, id, submodule, compareBase)}\u0000dir:${dir}` : vcsListKey(scope, id, submodule, compareBase);
  const entry = useVcsCacheStore((s) => s.entries[key]);
  const limit = entry && entry.pageLimit > 0 ? entry.pageLimit : pageLimit;
  const refreshingNow = entry?.refreshing ?? false;
  const stale = entry?.stale ?? false;
  const staleSeq = entry?.staleSeq ?? 0;
  const [showRefreshing, setShowRefreshing] = useState(false);

  // Mount / key change: revalidate. Focus the worktree once per page session.
  useEffect(() => {
    if (scope === "worktree" && !focusedWorktrees.has(id)) {
      focusedWorktrees.add(id);
      void api.focusWorktree(id).catch(() => undefined);
    }
    const e = useVcsCacheStore.getState().entries[key];
    revalidate(api, key, id, scope, submodule, compareBase, e && e.pageLimit > 0 ? e.pageLimit : pageLimit, true, dir);
    // The cache fill is intentionally not aborted on unmount: a warm reopen paints from it.
  }, [api, key]);

  // Stale flip or re-bump (head changed again mid-request, ws:open, ws:resync) while mounted: refetch at the current page size.
  useEffect(() => {
    if (!stale) return;
    const e = useVcsCacheStore.getState().entries[key];
    revalidate(api, key, id, scope, submodule, compareBase, e && e.pageLimit > 0 ? e.pageLimit : pageLimit, true, dir);
  }, [stale, staleSeq]);

  // Spinner delay: visible only after REFRESHING_DELAY_MS of a revalidation.
  useEffect(() => {
    if (!refreshingNow) return;
    const t = setTimeout(() => setShowRefreshing(true), REFRESHING_DELAY_MS);
    return () => {
      clearTimeout(t);
      setShowRefreshing(false);
    };
  }, [refreshingNow]);

  const raw = entry?.commits;
  const commits = useMemo(() => (raw ? raw.slice(0, limit) : EMPTY), [raw, limit]);
  const hasMore = raw != null && raw.length > limit && limit < VCS_SERVER_MAX_LIMIT;

  const refresh = useCallback(() => {
    if (scope === "worktree") void api.focusWorktree(id).catch(() => undefined);
    const e = useVcsCacheStore.getState().entries[key];
    revalidate(api, key, id, scope, submodule, compareBase, e && e.pageLimit > 0 ? e.pageLimit : pageLimit, false, dir);
  }, [api, key, id, scope, submodule, dir, compareBase, pageLimit]);

  const loadMore = useCallback(() => {
    const e = useVcsCacheStore.getState().entries[key];
    const current = e && e.pageLimit > 0 ? e.pageLimit : pageLimit;
    revalidate(api, key, id, scope, submodule, compareBase, Math.min(current + VCS_PAGE_SIZE, VCS_SERVER_MAX_LIMIT), false, dir);
  }, [api, key, id, scope, submodule, dir, compareBase, pageLimit]);

  return {
    commits,
    hasMore,
    status: entry?.status ?? "loading",
    refreshing: refreshingNow && showRefreshing,
    error: entry?.error,
    staleAgeMs: entry?.fetchedAt != null ? Date.now() - entry.fetchedAt : null,
    refresh,
    loadMore,
  };
}
