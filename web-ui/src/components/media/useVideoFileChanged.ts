import { useCallback, useEffect, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { useArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useArtifactRow } from "@/components/artifacts/useArtifactSource";
import { useFileWatch } from "@/hooks/useSubscription";

/** Quiet time before looking at the file, so a render still being written is left alone. */
export const SETTLE_MS = 2000;

/**
 * Calls `onChanged` when the video on screen was replaced on disk. Signals are the file watcher (a path in the
 * root), the artifact row (outside it) and a reconnect (events are lost while disconnected). A signal is only a
 * hint: the file's size and time are read, and must differ from what was shown and then hold still. A `failed`
 * player that never saw the file (not there yet, offline) is told too, with `replaced` false: nothing was shown.
 */
export function useVideoFileChanged(api: ApiInstance | null, scopeId: string | null, scope: FileScope, path: string, absolute: boolean, failed: boolean, onChanged: (replaced: boolean) => void): void {
  const latest = useRef(onChanged);
  latest.current = onChanged;
  const stuck = useRef(failed);
  stuck.current = failed;

  // The watcher refuses absolute paths.
  const watched = api && typeof api.send === "function" && !absolute ? scopeId : null;
  const { lastChanged } = useFileWatch(api as ApiInstance, watched, path, scope);

  const listed = absolute && api && typeof api.listArtifacts === "function" ? scopeId : null;
  useArtifactScope(api as ApiInstance, scope === "project" ? "project" : "worktree", listed);
  const row = useArtifactRow(scopeId, path, absolute);
  const artifactId = row?.id;
  const rowStamp = row ? `${row.lastWrittenAt} ${row.size ?? ""} ${row.state}` : null;

  /** `null`: can't tell (no daemon route, file gone, offline). */
  const read = useCallback(async () => {
    if (!api?.statPath || !scopeId || (absolute && !artifactId)) return null;
    try {
      const stat = await api.statPath(scopeId, path, scope, absolute ? artifactId : undefined);
      return stat.modifiedMs == null ? null : `${stat.size} ${stat.modifiedMs}`;
    } catch {
      return null;
    }
  }, [api, scopeId, scope, path, absolute, artifactId]);

  const shown = useRef<string | null>(null);
  const seen = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const look = useRef<() => void>(() => {});
  look.current = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(async () => {
      const now = await read();
      if (!now || now === shown.current) return;
      if ((shown.current || stuck.current) && now !== seen.current) {
        seen.current = now;
        return look.current();
      }
      const replaced = shown.current !== null;
      shown.current = now;
      if (replaced || stuck.current) latest.current(replaced);
    }, SETTLE_MS);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    void read().then((now) => (shown.current ??= now));
  }, [read]);
  useEffect(() => {
    if (lastChanged) look.current();
  }, [lastChanged]);
  const firstRow = useRef(rowStamp);
  useEffect(() => {
    if (firstRow.current && rowStamp !== firstRow.current) look.current();
    firstRow.current ??= rowStamp;
  }, [rowStamp]);
  useEffect(() => {
    // The first open of a page that was not yet online is not a reconnect.
    let opened = api?.getConnectionState?.() === "online";
    return api?.on?.("ws:open", () => {
      if (opened) look.current();
      opened = true;
    });
  }, [api]);
}
