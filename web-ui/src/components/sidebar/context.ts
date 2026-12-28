import { createContext, useContext } from "react";
import type { MouseEvent, RefObject } from "react";
import type { ApiInstance } from "@/api";
import type { Folder, Project, Session, SessionState, Worktree } from "@/api/types";

export type RenameKind = "worktree" | "session" | "workspace";
export type RenameSite = "pinned" | "tree";

export type SidebarMenu =
  | { kind: "session"; session: Session; rect: DOMRect; spaceId?: string; fromPinned?: boolean }
  | { kind: "worktree"; worktree: Worktree; rect: DOMRect; fromPinned?: boolean }
  | { kind: "project"; project: Project; rect: DOMRect }
  | { kind: "folder"; folder: Folder; rect: DOMRect }
  | { kind: "space"; spaceId: string; rect: DOMRect }
  | { kind: "recent" | "new-space"; rect: DOMRect };

/** Everything a sidebar row needs from the orchestrator (`LeftSidebar`). */
export interface SidebarUi {
  api: ApiInstance;
  isMobile: boolean;
  pathname: string;
  /** `?dir=` of the route: the folder on screen. */
  routeDir: string;
  projects: Project[];
  worktrees: Worktree[];
  sessions: Session[];
  sessionById: Map<string, Session>;
  projectById: Record<string, Project | undefined>;
  worktreeById: Map<string, Worktree>;
  sessionStates: Record<string, SessionState>;
  foldersByBase: Record<string, Folder[]>;
  activeWorktreeId: string | null;
  activeSessionId: string | null;
  hideDone: boolean;
  /** Trimmed search query; "" = no search. */
  query: string;
  match: (text: string | null | undefined) => boolean;
  dragDisabled: boolean;

  openProj: Set<string>;
  toggleProj: (id: string) => void;
  openWorktrees: Set<string>;
  toggleWorktree: (id: string) => void;
  openFolders: Set<string>;
  toggleFolder: (key: string) => void;
  closedDirectAgents: Set<string>;
  toggleDirectAgents: (projectId: string) => void;

  menu: SidebarMenu | null;
  toggleMenu: (menu: SidebarMenu) => void;
  openMenu: (menu: SidebarMenu) => void;
  openPlusMenu: (project: Project, rect: DOMRect) => void;
  plusMenuProjectId: string | null;

  rename: { kind: RenameKind; id: string; site: RenameSite } | null;
  renameValue: string;
  renameRef: RefObject<HTMLInputElement | null>;
  startRename: (kind: RenameKind, id: string, label: string, site: RenameSite) => void;
  setRenameValue: (v: string) => void;
  commitRename: () => void;
  cancelRename: () => void;

  /** Parent agent id (following `supersededBy`), or null. */
  parentOf: (s: Session) => string | null;
  sessionHref: (s: Session) => string;
  openAgent: (s: Session) => void;
  /** The store half of `openAgent`, for a row whose link already navigates. */
  focusAgent: (s: Session) => void;
  selectWorktree: (projectId: string, w: Worktree) => void;
  /** A worktree about to be selected from outside its own row: its row in the tree stays as it is. */
  holdCollapsed: (worktreeId: string) => void;
  isWorktreeActive: (id: string) => boolean;
  selectFolder: (f: Folder) => void;
  selectProject: (p: Project) => void;
  closeDrawer: () => void;
  discardDraft: (s: Session) => void;
}

const Ctx = createContext<SidebarUi | null>(null);
export const SidebarProvider = Ctx.Provider;

export function useSidebar(): SidebarUi {
  const ui = useContext(Ctx);
  if (!ui) throw new Error("useSidebar outside LeftSidebar");
  return ui;
}

/** A modified click keeps the browser's "open in new tab" and must not also navigate here. */
export const isModifiedClick = (e: MouseEvent) =>
  e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0;

/** The second click of a double-click must not reach the row link (double-click renames). */
export function suppressDoubleClickNavigation(e: MouseEvent) {
  if (e.detail > 1) {
    e.preventDefault();
    e.stopPropagation();
  }
}

/** A zero-size anchor for a menu opened at the pointer. */
export const pointRect = (x: number, y: number) =>
  ({ x, y, top: y, bottom: y, left: x, right: x, width: 0, height: 0 }) as DOMRect;

export const folderKey = (f: Pick<Folder, "baseKind" | "baseId" | "dir">) => `${f.baseKind}:${f.baseId}:${f.dir}`;
