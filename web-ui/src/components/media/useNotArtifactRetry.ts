import { useCallback, useEffect, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { ensureArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";

/** Automatic re-tries per mount when the scope's artifact rows change (the Retry button refills it). */
const AUTO_RETRIES = 3;

/**
 * A refused absolute path may become playable when the agent runs `vst artifact add` afterwards: re-try when
 * the scope's artifact rows change. Returns the Retry button's handler.
 */
export function useNotArtifactRetry(notArtifact: boolean, api: ApiInstance | null, scope: FileScope, scopeId: string | null, retry: () => void): () => void {
  const rows = useArtifactsStore((s) => {
    const st = notArtifact && scopeId ? s.byScope[scopeId] : undefined;
    return st?.status === "ready" ? st.rows : undefined;
  });
  useEffect(() => {
    if (notArtifact && api && scopeId && typeof api.listArtifacts === "function") {
      ensureArtifactScope(api, scope === "project" ? "project" : "worktree", scopeId);
    }
  }, [notArtifact, api, scopeId, scope]);

  const baseline = useRef<{ rows: unknown; used: number }>({ rows: undefined, used: 0 });
  useEffect(() => {
    if (!notArtifact) {
      baseline.current.rows = undefined;
      return;
    }
    if (!rows) return;
    if (baseline.current.rows === undefined) {
      baseline.current.rows = rows;
      return;
    }
    if (rows === baseline.current.rows || baseline.current.used >= AUTO_RETRIES) return;
    baseline.current = { rows: undefined, used: baseline.current.used + 1 };
    retry();
  }, [notArtifact, rows, retry]);

  return useCallback(() => {
    baseline.current = { rows: undefined, used: 0 };
    retry();
  }, [retry]);
}
