import { useMemo } from "react";
import type { Folder, Session, SessionState } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { sessionActivityAt, sortByActivity } from "@/lib/sessionActivity";
import { excludeSuperseded } from "@/lib/sessionVisibility";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";

/** Agents the dashboards list (no drafts, terminals, archived or superseded), each carrying its LIVE state. */
export function dashboardAgents(sessions: Session[], live: Record<string, SessionState>): Session[] {
  return excludeSuperseded(sessions.filter((s) => s.archivedAt == null))
    .map((s) => ({ ...s, state: live[s.id] ?? s.state }))
    .filter((s) => s.type === "agent" && s.state !== "drafting");
}

export function useDashboardAgents(): Session[] {
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  return useMemo(() => dashboardAgents(sessions, sessionStates), [sessions, sessionStates]);
}

/** The agents running in one checkout: a worktree's, or a project root's (not its worktrees'). */
export function agentsInCheckout(agents: Session[], kind: "project" | "worktree", id: string): Session[] {
  return agents.filter((s) => (kind === "worktree" ? s.worktreeId === id : !s.worktreeId && s.projectId === id));
}

export interface FolderRow {
  dir: string;
  count: number;
  activityAt: string | null;
  submodule: boolean;
}

/** Folders of one checkout: the daemon's list plus any folder an agent runs in; hidden ones are left out. */
export function folderRows(folders: Folder[], agents: Session[]): FolderRow[] {
  const hidden = new Set(folders.filter((f) => f.hiddenAt).map((f) => f.dir));
  const dirs = new Set([...folders.map((f) => f.dir), ...agents.map((a) => a.dir ?? "")]);
  return [...dirs]
    .filter((dir) => dir && !hidden.has(dir))
    .sort()
    .map((dir) => {
      const inside = agents.filter((a) => a.dir === dir);
      const newest = sortByActivity(inside, sessionActivityAt)[0];
      return {
        dir,
        count: inside.length,
        activityAt: newest ? sessionActivityAt(newest) : null,
        submodule: folders.some((f) => f.dir === dir && f.submodule),
      };
    });
}

export function useFolderRows(kind: "project" | "worktree", id: string, agents: Session[]): FolderRow[] {
  const folders = useFoldersStore((s) => s.byBase[folderListKey(kind, id)]);
  return useMemo(() => folderRows(folders ?? [], agents), [folders, agents]);
}
