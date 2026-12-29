/** Where a project's rail tile goes: back to the agent last shown in it, wherever that agent lives. */
import type { Session, Worktree } from "@/api/types";
import type { BaseRef } from "@/lib/baseLayout";
import { baseOfSession, parseBasePath, pathForBase } from "@/lib/baseRoutes";
import { isTabVisibleAgent, resolveSupersededChain } from "@/lib/sessionVisibility";

/** An agent with a tab of its own: a started one, or a draft opened as a tab (other drafts live at `/draft/:id`). */
export const hasAgentTab = (s: Session) =>
  isTabVisibleAgent(s) && (s.state !== "drafting" || s.draftConfig?.entryPoint === "tab");

/** The last agent's route, or the project's own page when there is none to go back to. */
export function projectRailPath(
  projectId: string,
  {
    pathname,
    lastAgentId,
    sessions,
    worktrees,
    isTabHidden,
  }: {
    pathname: string;
    lastAgentId: string | undefined;
    sessions: Session[];
    worktrees: Worktree[];
    /** The user closed this agent's tab in that place. */
    isTabHidden: (base: BaseRef, sessionId: string) => boolean;
  },
): string {
  const own = pathForBase({ kind: "project", id: projectId, dir: "" });
  // Already inside this project: the tile is the way to its own page.
  const here = parseBasePath(pathname);
  if (here?.kind === "project" && here.id === projectId) return own;
  if (here?.kind === "worktree" && worktrees.some((w) => w.id === here.id && w.projectId === projectId)) return own;

  if (!lastAgentId) return own;
  const head = resolveSupersededChain(lastAgentId, sessions);
  const s = sessions.find((x) => x.id === head);
  if (!s || s.projectId !== projectId || !hasAgentTab(s) || s.archivedAt != null) return own;
  if (s.worktreeId && !worktrees.some((w) => w.id === s.worktreeId && w.hiddenAt == null)) return own;
  const base = baseOfSession(s);
  if (!base) return own;
  // Naming a closed tab would reopen it: go to its place, which opens on the tab left there.
  return pathForBase(base, isTabHidden(base, s.id) ? undefined : s.id);
}
