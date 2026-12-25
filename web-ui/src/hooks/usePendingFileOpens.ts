import { useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { WSEvent } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { checkoutOf, installContentBridge, pinNextOpen } from "@/hooks/contentBridge";
import { closeTab, fileTab } from "@/lib/baseLayout";
import { openContent } from "@/lib/openContent";
import { isSplitContent, showFilesTool, useToolsBaseStore } from "@/lib/toolsPaneView";
import { useBaseLayoutStore } from "@/store/baseLayoutStore";

/**
 * Two-path file-open consumer (D5):
 *
 * 1. WS live path: subscribe to `file:open` events for the active worktree;
 *    open the file immediately when the event arrives.
 * 2. Late-join HTTP path: on mount, on a context change and on every
 *    (re)connect, fetch the pending queue from the daemon and open each queued file, then ack with
 *    DELETE to prevent double-opens on reconnect.
 */
export function usePendingFileOpens(api: ApiInstance, worktreeId: string | null): void {
  const openFileTabNew = useWorkspaceStore((s) => s.openFileTabNew);

  // WS live path — handle file:open events for this panel's worktree.
  useEffect(() => {
    if (!worktreeId) return;
    const unsub = api.on("file:open", (ev: WSEvent) => {
      if (ev.type !== "file:open") return;
      if (ev.worktreeId !== worktreeId) return;
      pinNextOpen();
      openFileTabNew(ev.worktreeId, ev.path);
      showFilesTool();
      // Ack the pending queue so the HTTP late-join path doesn't re-open
      // the same file the next time FilesPanel mounts.
      void api.clearPendingFileOpens(ev.worktreeId).catch(() => undefined);
    });
    return unsub;
  }, [api, worktreeId, openFileTabNew]);

  // A (re)connect may have missed live events: drain the queue again.
  const [connects, setConnects] = useState(0);
  useEffect(() => api.on("ws:open", () => setConnects((n) => n + 1)), [api]);

  // HTTP late-join path — fetch queued paths on mount and ack.
  const fetchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!worktreeId) {
      // Coming back to the same context must drain again.
      fetchedRef.current = null;
      return;
    }
    const key = `${worktreeId} ${connects}`;
    if (fetchedRef.current === key) return;
    fetchedRef.current = key;

    void (async () => {
      try {
        const { paths } = await api.getPendingFileOpens(worktreeId);
        if (paths.length === 0) return;
        for (const path of paths) {
          pinNextOpen();
          openFileTabNew(worktreeId, path);
        }
        showFilesTool();
        await api.clearPendingFileOpens(worktreeId);
      } catch {
        // Best-effort — a missing worktree or network error should not crash the app.
      }
    })();
  }, [api, worktreeId, connects, openFileTabNew]);
}

/**
 * Durable-state sync (Phase 7): a second connected client (e.g. the CLI)
 * changed the durable open-file set via open/close. Replace this client's
 * cached tab list for that scope with the full updated list the event carries
 * — this is how R12's "same state the web UI shows" stays shared.
 *
 * Deliberately an ALWAYS-MOUNTED hook (invoked once near the app root, not from
 * FilesPanel): a CLI-driven open/close must reach the store even while the
 * Files tool tab is closed, or the change would be silently dropped.
 */
export function useOpenFilesChanged(api: ApiInstance): void {
  useEffect(() => installContentBridge(), []);
  useEffect(() => {
    const unsub = api.on("openFiles:changed", (ev: WSEvent) => {
      if (ev.type !== "openFiles:changed") return;
      const id = ev.worktreeId ?? ev.projectId;
      if (!id) return;
      const before = useWorkspaceStore.getState().openFileTabsByWorktree[id] ?? [];
      useWorkspaceStore.setState((s) => {
        // The daemon appends while the client may have replaced a tab in
        // place, so the same index can now name another file: re-derive the
        // active index from the active PATH (or clamp when it is gone).
        const prevTabs = s.openFileTabsByWorktree[id] ?? [];
        const prevIdx = s.activeFileTabIdxByWorktree[id] ?? -1;
        const activePath = prevTabs[prevIdx] ?? null;
        let nextIdx = activePath != null ? ev.paths.indexOf(activePath) : -1;
        const activeGone = nextIdx < 0;
        if (activeGone) {
          nextIdx = ev.paths.length ? Math.min(Math.max(prevIdx, 0), ev.paths.length - 1) : -1;
        }
        const isActiveScope = (s.activeWorktreeId ?? s.activeDirectContextId) === id;
        const next: Partial<typeof s> = {
          openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [id]: ev.paths },
          activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [id]: nextIdx },
        };
        if (isActiveScope && !s.peekFile) {
          if (!isSplitContent()) {
            if (activeGone) next.activeFilePath = ev.paths[nextIdx] ?? null;
          } else if (!ev.clientId && s.activeFilePath && prevTabs.includes(s.activeFilePath) && !ev.paths.includes(s.activeFilePath)) {
            // In splits `activeFilePath` follows the focused tab; only drop it when the CLI just closed that file.
            next.activeFilePath = null;
          }
        }
        return next;
      });
      // A client's own change reaches its other windows through the shared layout, not through this list.
      if (!ev.clientId) syncBaseTabs(id, before, ev.paths);
    });
    return unsub;
  }, [api]);
}

/**
 * `vst files open` / `close`: show or remove the tab in the base on screen, without moving focus. A folder view follows
 * the whole checkout: its file tabs are checkout-relative and may sit outside its folder.
 */
function syncBaseTabs(contextId: string, before: string[], after: string[]): void {
  const base = useToolsBaseStore.getState().base;
  if (!base || !isSplitContent() || base.kind === "space" || base.id !== contextId) return;
  const checkout = checkoutOf(contextId);
  for (const path of after) if (!before.includes(path)) openContent(fileTab(checkout, path), { pin: true, quiet: true });
  for (const path of before) {
    if (!after.includes(path)) useBaseLayoutStore.getState().applyOp(base, closeTab(fileTab(checkout, path).id));
  }
}
