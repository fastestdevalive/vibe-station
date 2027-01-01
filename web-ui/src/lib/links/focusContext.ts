import type { FileScope } from "../../api/types";
import { MOBILE_QUERY } from "../../hooks/useIsMobile";
import { useServerStore } from "../../hooks/useServerStore";
import { useWorkspaceStore, type ToolTab } from "../../hooks/useStore";
import { useVibesStore } from "../../store/vibesStore";
import { useMapViewStore } from "../../store/mapViewStore";
import { baseKey } from "../baseLayout";
import { baseOfSession, pathForBase } from "../baseRoutes";
import { isSplitContent, isToolPanelShown } from "../toolsPaneView";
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
  if (scope === "vibe") return under(`/vibes/${id}`) && s.activeVibeContextId === id;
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
  /** Link's context id (worktree, project or Vibe id). */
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
    const treeBefore = useWorkspaceStore.getState().pendingTreeReveal;
    write({ activate: true });
    const s = useWorkspaceStore.getState();
    // A file link in a split layout opens as a tab: a closed tools pane stays closed. A folder link (it asked the
    // tree to reveal) and other tools still open it.
    const file = tab === "files" && s.pendingTreeReveal === treeBefore;
    if (file && isSplitContent() && !isToolPanelShown(s)) {
      useWorkspaceStore.setState({
        workspacePaneFullscreen: s.workspacePaneFullscreen === "tools" ? "tools" : null,
        mobileSidebarOpen: false,
      });
    } else s.revealToolsPane(id, tab);
  };
  const background = (notice: boolean) => {
    write({ activate: false });
    if (!notice) return;
    // A Vibe's id is opaque: name it.
    const name = scope === "vibe" ? useVibesStore.getState().vibes.find((v) => v.id === id)?.name : undefined;
    emitLinkNotice(`Opened in ${name ?? id}'s files`);
  };

  if (isSuperseded(token)) return background(false);
  // A phone has no tools pane beside a Vibe: its files are the full-screen view of the Vibe page.
  if (scope === "vibe" && window.matchMedia?.(MOBILE_QUERY).matches) {
    const files = `${pathForBase({ kind: "vibe", id, dir: "" })}?browse=files`;
    // A link inside that view is already there: a second entry would take two Backs to leave.
    const there = window.location.pathname + window.location.search === files;
    useMapViewStore.getState().setView(baseKey({ kind: "vibe", id, dir: "" }), "tabs");
    if (!there && !navigateTo(files)) return background(true);
    // Activating a context drops any pending line jump, so write only once the Vibe is the active one.
    if (!isContextActive(id, scope)) {
      const ready = await waitForActiveContext(id, scope, 3000);
      if (isSuperseded(token)) return background(false);
      if (!ready) return background(true);
      await new Promise((res) => setTimeout(res, 0));
    }
    write({ activate: true });
    return;
  }
  if (isContextActive(id, scope)) return activate();
  // Detached /workspaces/:id view: add the tab, never set the global active file.
  if (window.location.pathname.startsWith("/workspaces/")) return background(true);
  if (!sessionId) return background(true);

  // The session's own folder (`?dir=`) when it lives in the link's context.
  const session = useServerStore.getState().sessions.find((s) => s.id === sessionId);
  const home = session ? baseOfSession(session) : null;
  const base = home && home.kind === scope && home.id === id ? home : { kind: scope, id, dir: "" };
  const route = pathForBase(base, sessionId);
  useMapViewStore.getState().setView(baseKey(base), "tabs");
  let navigated = true;
  if (window.location.pathname !== route.split("?")[0]) navigated = navigateTo(route);
  if (!navigated) return background(true);

  const ok = await waitForActiveContext(id, scope, 3000);
  if (isSuperseded(token)) return background(false);
  if (!ok) return background(true);

  await new Promise((res) => setTimeout(res, 0));
  activate();
}
