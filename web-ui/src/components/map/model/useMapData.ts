import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { ProjectMapGit } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";

const REFETCH_DEBOUNCE_MS = 500;

export type MapDataApi = Pick<ApiInstance, "getProjectMap" | "on">;

export interface UseMapDataResult {
  gitByProject: Record<string, ProjectMapGit | undefined>;
  /** Projects whose first question was answered, or failed: nothing more to wait for. */
  settled: ReadonlySet<string>;
  refresh: () => void;
}

/**
 * Fetches `GET /projects/:id/map` for every project in scope and refreshes (debounced 500 ms) on
 * `worktree:head|created|deleted|updated`, `ws:open`, window focus, and a direct agent turning idle/waiting.
 * Subscribes only while mounted.
 */
export function useMapData(api: MapDataApi, projectIds: string[]): UseMapDataResult {
  const [gitByProject, setGitByProject] = useState<Record<string, ProjectMapGit | undefined>>({});
  const [settled, setSettled] = useState<ReadonlySet<string>>(() => new Set());

  const idsKey = useMemo(() => [...new Set(projectIds)].sort().join(","), [projectIds]);
  const idsRef = useRef<string[]>([]);
  idsRef.current = idsKey ? idsKey.split(",") : [];

  const aliveRef = useRef(true);
  const reqSeqRef = useRef(0);
  // Per project, the newest request whose answer was taken. Git slower than the refreshes must still get through.
  const appliedRef = useRef<Record<string, number>>({});

  const fetchAll = useCallback(() => {
    for (const pid of idsRef.current) {
      const seq = ++reqSeqRef.current;
      const settle = () => setSettled((prev) => (prev.has(pid) ? prev : new Set(prev).add(pid)));
      const apply = (data: ProjectMapGit) => {
        if (!aliveRef.current || (appliedRef.current[pid] ?? 0) > seq) return;
        appliedRef.current[pid] = seq;
        setGitByProject((prev) => ({ ...prev, [pid]: data }));
        settle();
      };
      // A failure brings nothing newer, so an older request that is still running may yet answer.
      void (async () => api.getProjectMap(pid))().then(apply, () => {
        if (aliveRef.current) settle();
      });
    }
  }, [api]);

  useEffect(() => {
    aliveRef.current = true;
    fetchAll();

    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (aliveRef.current) fetchAll();
      }, REFETCH_DEBOUNCE_MS);
    };

    const offs = [
      api.on("worktree:head", scheduleRefresh),
      api.on("worktree:created", scheduleRefresh),
      api.on("worktree:deleted", scheduleRefresh),
      api.on("worktree:updated", scheduleRefresh),
      api.on("ws:open", scheduleRefresh),
      api.on("session:state", (ev) => {
        if (ev.type !== "session:state") return;
        if (ev.state !== "idle" && ev.state !== "waiting_for_human") return;
        const s = useServerStore.getState().sessions.find((x) => x.id === ev.sessionId);
        if (s && s.worktreeId === null && s.type === "agent" && s.projectId && idsRef.current.includes(s.projectId)) {
          scheduleRefresh();
        }
      }),
    ];

    const onFocus = () => scheduleRefresh();
    window.addEventListener("focus", onFocus);

    return () => {
      aliveRef.current = false;
      if (timer) clearTimeout(timer);
      for (const off of offs) off();
      window.removeEventListener("focus", onFocus);
    };
  }, [api, idsKey, fetchAll]);

  return { gitByProject, settled, refresh: fetchAll };
}
