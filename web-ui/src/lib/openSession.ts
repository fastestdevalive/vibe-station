import type { Session } from "@/api/types";
import { useWorkspaceStore, DEFAULT_WORKTREE_LAYOUT, type TileKind } from "@/hooks/useStore";
import { agentTab, terminalTab } from "@/lib/baseLayout";
import { baseOfSession, parseBasePath, pathForBase } from "@/lib/baseRoutes";
import { getBaseView, revealTerminal } from "@/store/baseLayoutStore";

/**
 * Tap behavior (Decision 6): inside the same worktree (or the same project's direct agents) a
 * tile in workspace-canvas mode, else a tab switch. Any other agent (another worktree, another
 * project, a direct agent) is reached by NAVIGATING to its route (the URL-sync hooks activate
 * it and its worktree), so no pane remounts through a store-only switch. Exported separately
 * from the component so callers supply the store actions and `navigate` (`useOpenSubagent`).
 */
export type OpenSubagentStore = {
  layoutByWorktree: ReturnType<typeof useWorkspaceStore.getState>["layoutByWorktree"];
  workspaceDocs: ReturnType<typeof useWorkspaceStore.getState>["workspaceDocs"];
  insertTileIntoWorkspaceDoc: ReturnType<typeof useWorkspaceStore.getState>["insertTileIntoWorkspaceDoc"];
  insertTileIntoScratchCanvas: ReturnType<typeof useWorkspaceStore.getState>["insertTileIntoScratchCanvas"];
  setActiveSession: ReturnType<typeof useWorkspaceStore.getState>["setActiveSession"];
  setActiveTerminalSession: ReturnType<typeof useWorkspaceStore.getState>["setActiveTerminalSession"];
};

/** The route that shows `target` in its own place (Vibe, worktree or folder, project), else the standalone route. */
export function routeForSession(target: Session): string {
  const base = baseOfSession(target);
  if (!base) return `/session/${target.id}`;
  return pathForBase(base, target.type === "terminal" ? undefined : target.id);
}

export function openSubagentSession(
  target: Session,
  from: Session,
  store: OpenSubagentStore,
  navigate?: (to: string) => void,
): void {
  // A space that already shows the target keeps the user there.
  const here = parseBasePath(window.location.pathname);
  if (here?.kind === "space" && navigate) {
    const tabs = getBaseView(here)?.tabs;
    const tab = target.type === "terminal" ? terminalTab(target.id) : agentTab(target.id);
    if (tabs?.[tab.id]) {
      navigate(pathForBase(here, target.id));
      return;
    }
  }
  const home = target.type === "terminal" ? baseOfSession(target) : null;
  if (home) revealTerminal(home, target.id);
  const sameContext =
    target.worktreeId === from.worktreeId &&
    (target.worktreeId != null || target.projectId === from.projectId) &&
    (target.dir ?? "") === (from.dir ?? "") &&
    (target.vibeId ?? "") === (from.vibeId ?? "");
  if (!sameContext) {
    if (!navigate) return;
    const activate: TileKind = target.type === "terminal" ? "terminal" : "agent";
    // A workspace-canvas layout of the target worktree gets its tile before we arrive (idempotent).
    const wt = target.worktreeId;
    const layout = wt ? (store.layoutByWorktree[wt] ?? DEFAULT_WORKTREE_LAYOUT) : DEFAULT_WORKTREE_LAYOUT;
    if (wt && layout.layoutMode === "workspace") {
      if (layout.activeWorkspaceId && store.workspaceDocs[layout.activeWorkspaceId]) {
        store.insertTileIntoWorkspaceDoc(layout.activeWorkspaceId, activate, target.id, wt);
      } else {
        store.insertTileIntoScratchCanvas(wt, activate, target.id, wt);
      }
    }
    navigate(routeForSession(target));
    if (target.type === "terminal") {
      // The terminal slot is keyed by the ACTIVE context, which only exists once the route applied.
      const key = target.worktreeId ?? target.projectId;
      const apply = () => {
        const st = useWorkspaceStore.getState();
        if ((st.activeWorktreeId ?? st.activeDirectContextId) !== key) return false;
        store.setActiveTerminalSession(target.id);
        return true;
      };
      if (!apply()) {
        const unsub = useWorkspaceStore.subscribe(() => {
          if (apply()) unsub();
        });
        setTimeout(unsub, 5000);
      }
    }
    return;
  }
  const worktreeId = from.worktreeId;
  const layout = worktreeId ? (store.layoutByWorktree[worktreeId] ?? DEFAULT_WORKTREE_LAYOUT) : DEFAULT_WORKTREE_LAYOUT;
  // The active-slot switch runs in BOTH layout modes. In workspace mode the tile insert is
  // idempotent, and `useServerSync` already auto-inserts a tile for every spawned child, so
  // without the switch the common case (parent already tiled) would be a silent no-op.
  const activate: TileKind = target.type === "terminal" ? "terminal" : "agent";
  if (activate === "terminal") store.setActiveTerminalSession(target.id);
  else store.setActiveSession(target.id);
  if (worktreeId && layout.layoutMode === "workspace") {
    if (layout.activeWorkspaceId && store.workspaceDocs[layout.activeWorkspaceId]) {
      store.insertTileIntoWorkspaceDoc(layout.activeWorkspaceId, activate, target.id, target.worktreeId ?? undefined);
    } else {
      store.insertTileIntoScratchCanvas(worktreeId, activate, target.id, target.worktreeId ?? undefined);
    }
  }
}
