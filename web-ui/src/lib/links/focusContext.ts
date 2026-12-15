import type { FileScope } from "../../api/types";
import { useWorkspaceStore, type ToolTab } from "../../hooks/useStore";
import { navigateTo } from "./linkNavigator";
import { emitLinkNotice } from "./linkNotice";

/** Latest open request; a newer one supersedes an older one still awaiting the daemon / navigation. */
let openSeq = 0;

/** Start a new open request. Pass the token to `focusContext`; an older token is then "superseded". */
export function beginOpen(): number {
  return ++openSeq;
}

export function isSuperseded(token: number): boolean {
  return token !== openSeq;
}

export function isContextActive(id: string, scope: FileScope): boolean {
  const s = useWorkspaceStore.getState();
  const p = window.location.pathname;
  const under = (base: string) => p === base || p.startsWith(base + "/");
  return scope === "worktree"
    ? under(`/worktree/${id}`) && s.activeWorktreeId === id
    : under(`/project/${id}`) && s.activeDirectContextId === id && s.activeWorktreeId == null;
}

export function waitForActiveContext(id: string, scope: FileScope, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (isContextActive(id, scope)) return resolve(true);
    let unsub = () => {};
    const timer = setTimeout(() => {
      unsub();
      resolve(false);
    }, ms);
    unsub = useWorkspaceStore.subscribe(() => {
      if (isContextActive(id, scope)) {
        clearTimeout(timer);
        unsub();
        resolve(true);
      }
    });
  });
}

export interface FocusRequest {
  /** Link's context id (worktree or project id). */
  id: string;
  scope: FileScope;
  /** Originating session: navigation target when the context is not active. */
  sessionId?: string;
  /** From `beginOpen()`. */
  token: number;
  /** Tools-pane tab to reveal once the write activated. */
  tab: ToolTab;
  /** Performs the store write; `activate:false` records the tab only (no line jump, no pane change). */
  write: (o: { activate: boolean }) => void;
}

/**
 * Make a link's target visible: if the context is active write + reveal the tools pane; otherwise
 * navigate to the originating session first and wait for the context to become active. Detached
 * workspace views and superseded/timed-out requests keep the target as a tab only (no reveal).
 */
export async function focusContext(r: FocusRequest): Promise<void> {
  const { id, scope, sessionId, token, tab, write } = r;
  const activate = () => {
    write({ activate: true });
    useWorkspaceStore.getState().revealToolsPane(id, tab);
  };
  const background = (notice: boolean) => {
    write({ activate: false });
    if (notice) emitLinkNotice(`Opened in ${id}'s files`);
  };

  if (isSuperseded(token)) return background(false);
  if (isContextActive(id, scope)) return activate();
  // Detached /workspaces/:id view: add the tab, never set the global active file.
  if (window.location.pathname.startsWith("/workspaces/")) return background(true);
  if (!sessionId) return background(true);

  const route = scope === "worktree" ? `/worktree/${id}/${sessionId}` : `/project/${id}/${sessionId}`;
  let navigated = true;
  if (window.location.pathname !== route) navigated = navigateTo(route);
  if (!navigated) return background(true);

  const ok = await waitForActiveContext(id, scope, 3000);
  if (isSuperseded(token)) return background(false);
  if (!ok) return background(true);

  await new Promise((res) => setTimeout(res, 0));
  activate();
}
