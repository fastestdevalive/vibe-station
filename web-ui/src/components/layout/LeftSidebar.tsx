import { SortableContext } from "@dnd-kit/sortable";
import { useViewportWidth, usePortalRoot, useEventTargets, useDemoEnv } from "../../context/DemoEnv";
import { Bot, Check, ChevronRight, Folder, FolderPlus, FolderTree, Github, Home, MoreHorizontal, Orbit, Plus, Settings, X } from "lucide-react";
import { fuzzyScore } from "@/lib/fuzzyMatch";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import pkgJson from "../../../package.json";
import type { ApiInstance } from "@/api";
import type { Folder as FolderRecord, Project, Session, Worktree } from "@/api/types";
import { useDoctorStatus } from "@/hooks/useDoctorStatus";
import { doctorSummary } from "@/components/doctor/doctorSummary";
import { useGlobalDraftStore } from "@/store/globalDraftStore";
import { showDashboard } from "@/store/baseLayoutStore";
import { useWorkspaceStore, type WorkspaceDoc } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { createProjectDraft, createProjectWorktreeDraft, draftBase, draftHomePath, isDirectDraft, openNewAgentDraft } from "@/lib/projectDraft";
import { useLayout } from "@/hooks/useLayout";
import { useSubscription } from "@/hooks/useSubscription";
import { Logo } from "@/components/shared/Logo";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { sessionLabel, draftLabel, worktreeLabel } from "@/lib/sessionLabel";
import { renderDraftText } from "@/lib/mentions";
import { openingAgentOf, pickNextDirectAgent, projectTabIds, isSupersededSession, resolveSupersededChain } from "@/lib/sessionVisibility";
import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { ArchivedDialog } from "@/components/dialogs/ArchivedDialog";
import { TerminateAgentDialog } from "@/components/agent/TerminateAgentDialog";
import { TerminateTerminalDialog } from "@/components/layout/TerminateTerminalDialog";
import { CollapsedProjectRail } from "@/components/layout/CollapsedProjectRail";
import { ProjectPlusMenu } from "@/components/layout/ProjectPlusMenu";
import { ChangeIconDialog } from "@/components/projects/ChangeIconDialog";
import { clampPopupPosition } from "@/lib/popupPosition";
import { useSidebarRowLongPress } from "@/components/layout/useSidebarRowLongPress";
import { buildWorktreeActivityMap } from "@/lib/sessionActivity";
import { parseBasePath, pathForBase } from "@/lib/baseRoutes";
import { frame, frameOrSwapChat, selectFromOutside } from "@/components/map/mapNavigation";
import { liveSubagents } from "@/hooks/useAgentActions";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore, vibeRollup } from "@/store/vibesStore";
import {
  BulkActionBar,
  BulkMenu,
  BulkProgressTray,
  useBulkWorktrees,
  useVisibleWorktrees,
  type BulkItemStatus,
} from "@/components/bulk-worktrees";
import { folderKey, SidebarProvider, type RenameKind, type RenameSite, type SidebarMenu, type SidebarUi } from "@/components/sidebar/context";
import { BulkSelectAll, ProjectBody, ProjectRow, type BulkRows, type ProjectContent } from "@/components/sidebar/ProjectTree";
import { PinnedSection, type PinnedItem } from "@/components/sidebar/PinnedSection";
import { RecentSection } from "@/components/sidebar/RecentSection";
import { hasAgentTab, projectRailPath } from "@/lib/projectResume";
import { LegacyWorkspaces, SpaceMembers, SpacesSection } from "@/components/sidebar/SpacesSection";
import { orderVibes, VibesList } from "@/components/sidebar/VibesList";
import { openAppDialog } from "@/lib/appDialogs";
import { requestPaneFlash } from "@/lib/paneFlash";
import { RowMenus, type MenuActions } from "@/components/sidebar/rowMenus";
import { useSidebarDnd } from "@/components/sidebar/useSidebarDnd";
import { sidebarSortingStrategy, useRowDnd } from "@/components/sidebar/dnd";
import { applyLocalSortOrder, draftRowHref, useSidebarData, sessionPath } from "@/components/sidebar/useSidebarData";
import { useSidebarSearch } from "@/components/sidebar/useSidebarSearch";
import { subagentDraftParent, subagentParentOfPath } from "@/components/sidebar/useSubagentDrafts";
import { clearDraftText, subagentDraftScope } from "@/components/draftsync";
import { HideProjectPopup } from "@/components/sidebar/HideProjectPopup";
import { Collapse, CollapseClosing } from "@/components/sidebar/Collapse";
import { useSidebarPanelMotion } from "@/components/sidebar/useSidebarPanelMotion";
import { useSidebarNavMotion } from "@/components/sidebar/useSidebarNavMotion";
import { useNewRowFlash } from "@/components/sidebar/useNewRowFlash";
import "@/styles/sidebar.css";

/** Material Design "search" glyph — a more natural glass-to-handle proportion than Lucide's. */
function MaterialSearchIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z" />
    </svg>
  );
}

function storedSet(key: string): Set<string> {
  try {
    const saved = localStorage.getItem(key);
    if (saved) return new Set(JSON.parse(saved) as string[]);
  } catch { /* ignore */ }
  return new Set<string>();
}

function storedBool(key: string, defaultVal = true): boolean {
  try {
    const saved = localStorage.getItem(key);
    if (saved != null) return saved === "1";
  } catch { /* ignore */ }
  return defaultVal;
}

function toggled(set: Set<string>, id: string): Set<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** A global (project-less) draft session, sorting among the projects. */
function GlobalDraftSessionRow({ session: s, active, onDiscard }: { session: Session; active: boolean; onDiscard: () => void }) {
  const label = s.name?.trim() || draftLabel(s.draftPrompt);
  const dnd = useRowDnd(`tree:${s.id}`, { kind: "session", sessionId: s.id, list: "sb:projects" }, { label });
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div className="tree-row tree-row--project draft-row" data-active={active} style={{ position: "relative" }}>
        <Link to={`/draft/${s.id}`} className="wt-row__stretch-link" draggable={false} tabIndex={-1} />
        <div className="tree-row__project-main" style={{ pointerEvents: "none" }}>
          <span className="tree-row__project-chevron" aria-hidden>
            <Folder size={14} />
          </span>
          <span className="tree-row__label draft-row__label">{s.name?.trim() || draftLabel(s.draftPrompt)}</span>
        </div>
        <div className="wt-row__trail draft-row__trail">
          <span className="draft-chip">Draft</span>
          <button
            type="button"
            className="draft-row__discard icon-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onDiscard();
            }}
            title="Discard draft"
          >
            ×
          </button>
        </div>
      </div>
    </div>
  );
}


interface LeftSidebarProps {
  api: ApiInstance;
  /** Narrow desktop rail: abbreviated labels + compact controls */
  collapsed?: boolean;
  /** Mobile drawer: show pinned brand link at top */
  isMobile?: boolean;
  onWorktreeSelected?: (wtId: string) => void;
  /** Optional top header slot (absorbs top-bar-left in classic per-worktree layout) */
  header?: ReactNode;
}

/** A path change this soon after a tap in the list came from that tap (redirects to the last-used tab included). */
const LIST_TAP_MS = 1000;

function isInView(row: HTMLElement, list: HTMLElement | null): boolean {
  if (!list) return false;
  const [r, l] = [row.getBoundingClientRect(), list.getBoundingClientRect()];
  return r.top >= l.top && r.bottom <= l.bottom;
}

/** The session a path shows, if it names one; the parent for a "New subagent" draft. */
function sessionIdOfPath(pathname: string): string | null {
  const parentId = subagentParentOfPath(pathname);
  if (parentId) return parentId;
  const id = (/^\/(?:project|worktree|vibes|spaces)\/[^/]+\/([^/]+)/.exec(pathname) ?? /^\/(?:session|draft)\/([^/]+)/.exec(pathname))?.[1];
  return id && id !== "new" ? decodeURIComponent(id) : null;
}

export function LeftSidebar({
  api,
  collapsed = false,
  isMobile = false,
  onWorktreeSelected,
  header,
}: LeftSidebarProps) {
  const envWidth = useViewportWidth();
  const rowLongPress = useSidebarRowLongPress();
  const demoEnv = useDemoEnv();
  const envHeight = demoEnv.viewport?.h ?? (typeof window !== "undefined" ? window.innerHeight : 800);
  const portalRoot = usePortalRoot();
  const location = useLocation();
  const { doc } = useEventTargets();
  const navigate = useNavigate();
  const doctorStatus = useDoctorStatus(api);
  const doctorDot: "grey" | "red" | "yellow" | null =
    doctorStatus.fetchState === "unreachable"
      ? "grey"
      : doctorStatus.report && !doctorStatus.report.hardOk
        ? "red"
        : doctorStatus.report && (doctorStatus.report.featureOk === false || !doctorStatus.report.ok)
          ? "yellow"
          : null;
  const doctorText =
    doctorStatus.fetchState === "unreachable"
      ? "can't reach daemon"
      : doctorStatus.report
        ? doctorSummary(doctorStatus.report.checks).text
        : null;
  const settingsTitle = doctorDot && doctorText ? `Settings — Doctor: ${doctorText}` : "Settings";
  // Server data comes from the central store, populated and refreshed by
  // `useServerSync` (mounted once in Workspace). LeftSidebar derives the
  // by-project / by-worktree maps it needs from those flat arrays — keeping
  // a single source of truth instead of mirroring it into local state.
  /** Bulk select-mode + job state (global store — the tray outlives routes). */
  const bulkMode = useBulkWorktrees((s) => s.mode);
  const bulkSelected = useBulkWorktrees((s) => s.selected);
  const bulkJob = useBulkWorktrees((s) => s.job);
  const bulkExit = useBulkWorktrees((s) => s.exit);
  const bulkToggle = useBulkWorktrees((s) => s.toggle);
  const bulkSetMany = useBulkWorktrees((s) => s.setMany);
  /** worktreeId -> item status while a bulk job runs; after it finishes only
   *  `failed` rows stay marked (until the tray is dismissed or retried). */
  const bulkStatusById = useMemo(() => {
    if (!bulkJob) return null;
    const m = new Map<string, BulkItemStatus>();
    for (const item of bulkJob.items) {
      if (!bulkJob.finished || item.status === "failed") m.set(item.id, item.status);
    }
    return m.size > 0 ? m : null;
  }, [bulkJob]);
  const data = useSidebarData(api);
  const {
    projects,
    worktrees,
    sessions,
    sortOrders,
    wtActivity,
    worktreeMap,
    hiddenWorktreeMap,
    sessionMap,
    agentsByWorktree,
    sessionById,
    worktreeById,
    directSessionMap,
    projectById,
    visibleProjects,
    orderedPinnedItems,
    orderedTopLevelItems,
    draftsByProject,
  } = data;
  // Saved workspace layouts not yet imported as spaces (client-only).
  const workspaceDocs = useWorkspaceStore((s) => s.workspaceDocs);
  const workspaceOrder = useWorkspaceStore((s) => s.workspaceOrder);
  const renameWorkspace = useWorkspaceStore((s) => s.renameWorkspace);
  const deleteWorkspace = useWorkspaceStore((s) => s.deleteWorkspace);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);
  const setLayoutMode = useWorkspaceStore((s) => s.setLayoutMode);
  const layoutByWorktree = useWorkspaceStore((s) => s.layoutByWorktree);

  // Inline double-click rename. `site` keeps the "Pinned" mirror of a row and its tree row apart: keying by
  // `{kind, id}` alone opens both inputs at once, and the loser's blur commits the unedited value.
  const [inlineRename, setInlineRename] = useState<{ kind: RenameKind; id: string; site: RenameSite } | null>(null);
  const [inlineValue, setInlineValue] = useState("");
  const inlineInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inlineRename) inlineInputRef.current?.focus();
  }, [inlineRename]);

  function startInlineRename(kind: RenameKind, id: string, currentLabel: string, site: RenameSite) {
    setInlineRename({ kind, id, site });
    setInlineValue(currentLabel);
  }

  function commitInlineRename() {
    const target = inlineRename;
    setInlineRename(null);
    if (!target) return;
    // Unconditional: an empty submission is a valid request to clear the
    // name back to the server's computed default (name -> null), not a
    // silent no-op — matches the rename endpoint's contract.
    const trimmed = inlineValue.trim().slice(0, 60);
    if (target.kind === "worktree") {
      void api.renameWorktree(target.id, trimmed).catch(() => {
        /* surface errors later */
      });
    } else if (target.kind === "session") {
      void api.renameSession(target.id, trimmed).catch(() => {
        /* surface errors later */
      });
    } else {
      // Workspace: purely client-side entity, no daemon route — commit
      // straight to the store. Unlike worktree/session rename, there's no
      // server-computed default to fall back to on empty input, so an empty
      // submission is treated as a no-op (keeps the previous name) rather
      // than clearing it.
      if (trimmed) renameWorkspace(target.id, trimmed);
    }
  }


  const [openProj, setOpenProj] = useState<Set<string>>(() => storedSet("sidebar:openProj"));

  const { activeWorktreeId, activeProjectId, activeSessionId, setActiveWorktree, setActiveSession } = useLayout();
  const clearWorkspaceSelection = useWorkspaceStore((s) => s.clearWorkspaceSelection);
  const setMobileSidebarOpen = useWorkspaceStore((s) => s.setMobileSidebarOpen);
  const mobileSidebarOpen = useWorkspaceStore((s) => s.mobileSidebarOpen);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const hideInactiveWorktrees = useWorkspaceStore((s) => s.hideInactiveWorktrees);
  const toggleInactiveWorktreesFilter = useWorkspaceStore((s) => s.toggleInactiveWorktreesFilter);
  const recentHidden = useWorkspaceStore((s) => s.recentHidden);
  const setRecentHidden = useWorkspaceStore((s) => s.setRecentHidden);
  const focusProjectId = useWorkspaceStore((s) => s.sidebarFocusProjectId);
  const setFocusProjectId = useWorkspaceStore((s) => s.setSidebarFocusProject);
  const projectClickBehaviour = useWorkspaceStore((s) => s.projectClickBehaviour);
  const foldersByBase = useFoldersStore((s) => s.byBase);
  const spaces = useSpacesStore((s) => s.spaces);
  const vibes = useVibesStore((s) => s.vibes);

  const [workspacesOpen, setWorkspacesOpen] = useState(() => storedBool("sidebar:workspacesOpen"));
  const [pinnedOpen, setPinnedOpen] = useState(() => storedBool("sidebar:pinnedOpen"));
  const [spacesOpen, setSpacesOpen] = useState(() => storedBool("sidebar:spacesOpen"));
  const [vibesOpen, setVibesOpen] = useState(() => storedBool("sidebar:vibesOpen", false));
  const [focusMode, setFocusMode] = useState<{ kind: "space"; id: string } | { kind: "vibes" } | null>(null);
  /** Projects whose "N direct agents" section is collapsed. Stored as the closed ones, so every project starts open. */
  const [closedDirectAgents, setClosedDirectAgents] = useState(() => storedSet("sidebar:closedDirectAgents"));
  function toggleDirectAgents(projectId: string) {
    setClosedDirectAgents((prev) => toggled(prev, projectId));
  }

  const [searchQuery, setSearchQuery] = useState("");
  const preSearchSnapshotRef = useRef<{
    openProj: Set<string>;
    closedDirectAgents: Set<string>;
    workspacesOpen: boolean;
    pinnedOpen: boolean;
    spacesOpen: boolean;
    vibesOpen: boolean;
  } | null>(null);

  function handleSearchChange(nextVal: string) {
    // Compare TRIMMED values: a whitespace-only query is not a query and must not force-expand everything.
    const prev = searchQuery.trim();
    const next = nextVal.trim();
    if (!prev && next) {
      preSearchSnapshotRef.current = { openProj, closedDirectAgents, workspacesOpen, pinnedOpen, spacesOpen, vibesOpen };
      setOpenProj(new Set(projects.map((p) => p.id)));
      setClosedDirectAgents(new Set());
      setWorkspacesOpen(true);
      setPinnedOpen(true);
      setSpacesOpen(true);
      setVibesOpen(true);
    } else if (prev && !next) {
      const snap = preSearchSnapshotRef.current;
      if (snap) {
        setOpenProj(snap.openProj);
        setClosedDirectAgents(snap.closedDirectAgents);
        setWorkspacesOpen(snap.workspacesOpen);
        setPinnedOpen(snap.pinnedOpen);
        setSpacesOpen(snap.spacesOpen);
        setVibesOpen(snap.vibesOpen);
        preSearchSnapshotRef.current = null;
      }
    }
    setSearchQuery(nextVal);
  }

  // Expansion is remembered, but not what a search forces open.
  useEffect(() => {
    if (preSearchSnapshotRef.current != null) return;
    try {
      localStorage.setItem("sidebar:workspacesOpen", workspacesOpen ? "1" : "0");
      localStorage.setItem("sidebar:pinnedOpen", pinnedOpen ? "1" : "0");
      localStorage.setItem("sidebar:spacesOpen", spacesOpen ? "1" : "0");
      localStorage.setItem("sidebar:vibesOpen", vibesOpen ? "1" : "0");
      localStorage.setItem("sidebar:openProj", JSON.stringify([...openProj]));
      localStorage.setItem("sidebar:closedDirectAgents", JSON.stringify([...closedDirectAgents]));
    } catch { /* ignore */ }
  }, [workspacesOpen, pinnedOpen, spacesOpen, vibesOpen, openProj, closedDirectAgents]);

  const legacyWorkspaces = useMemo(() => {
    const imported = new Set(spaces.map((s) => s.importKey));
    const docs = Object.values(workspaceDocs).filter((d) => !imported.has(d.id));
    const order = applyLocalSortOrder(workspaceOrder["workspaces:global"], docs.map((d) => d.id));
    const byId = new Map(docs.map((d) => [d.id, d]));
    return order.map((id) => byId.get(id)!).filter(Boolean);
  }, [workspaceDocs, workspaceOrder, spaces]);
  const orderedSpaces = useMemo(() => {
    const byId = new Map(spaces.map((s) => [s.id, s]));
    return applyLocalSortOrder(sortOrders.spaces, spaces.map((s) => s.id)).map((id) => byId.get(id)!);
  }, [spaces, sortOrders]);
  const orderedVibes = useMemo(() => orderVibes(vibes, sortOrders.vibes), [vibes, sortOrders]);

  const [plusMenu, setPlusMenu] = useState<{ project: Project; rect: DOMRect } | null>(null);
  const [menu, setMenu] = useState<SidebarMenu | null>(null);
  /** Scroll container — used to snap the active worktree into view when the
   *  sidebar is reopened (see effect below). */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Whether the sidebar was visible on the previous render, to detect the
   *  hidden→visible (reopen) rising edge. Seeded to the current visibility so a
   *  mount with an already-open sidebar still snaps once. */
  const visible = isMobile ? mobileSidebarOpen : !collapsed;
  const prevVisibleRef = useRef<boolean>(!visible);
  /** When the list was last tapped (or Enter pressed in it), and the path that tap led to: the user is already looking at that row. */
  const listTapAtRef = useRef(-Infinity);
  const tappedPathRef = useRef<string | null>(null);
  const seenPathRef = useRef(location.pathname);
  /** Id of the project whose "Archived" dialog is open, or null when closed. */
  const [archivedProjectId, setArchivedProjectId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Worktree | null>(null);
  const [pendingHideProject, setPendingHideProject] = useState<{ project: Project; rect: DOMRect } | null>(null);
  const [pendingTerminateSession, setPendingTerminateSession] = useState<Session | null>(null);
  const [pendingDeleteWorkspace, setPendingDeleteWorkspace] = useState<WorkspaceDoc | null>(null);
  const [pendingDiscardDraft, setPendingDiscardDraft] = useState<
    { kind: "global" } | { kind: "session"; session: Session } | null
  >(null);
  const [iconProject, setIconProject] = useState<Project | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);

  // Subscribe to live session output for every session we know about so the
  // rollup picks up state transitions in real time. The set of ids comes from
  // the central store, recomputed cheaply via useMemo+sort+join.
  const sessionIdKey = useMemo(
    () => sessions.map((s) => s.id).sort().join(","),
    [sessions],
  );
  useSubscription(sessionIdKey ? sessionIdKey.split(",").filter(Boolean) : [], api);

  useEffect(() => {
    if (!pendingHideProject) return undefined;
    let removeListeners: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      function onDocClick(ev: MouseEvent) {
        const t = ev.target as HTMLElement;
        if (t.closest("[data-hide-project-popup]") || t.closest("[data-proj-menu-trigger]")) return;
        setPendingHideProject(null);
      }
      function onKey(ev: KeyboardEvent) {
        if (ev.key === "Escape") setPendingHideProject(null);
      }
      doc.addEventListener("click", onDocClick);
      doc.addEventListener("keydown", onKey);
      removeListeners = () => {
        doc.removeEventListener("click", onDocClick);
        doc.removeEventListener("keydown", onKey);
      };
    }, 0);
    return () => {
      window.clearTimeout(timer);
      removeListeners?.();
    };
  }, [pendingHideProject]);

  // Close plus menu on outside click
  useEffect(() => {
    if (!plusMenu) return undefined;
    let removeListeners: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      function onDocClick(ev: MouseEvent) {
        const t = ev.target as HTMLElement;
        if (t.closest("[data-project-plus-menu]") || t.closest("[data-plus-menu-trigger]")) return;
        setPlusMenu(null);
      }
      function onKey(ev: KeyboardEvent) {
        if (ev.key === "Escape") setPlusMenu(null);
      }
      doc.addEventListener("click", onDocClick);
      doc.addEventListener("keydown", onKey);
      removeListeners = () => {
        doc.removeEventListener("click", onDocClick);
        doc.removeEventListener("keydown", onKey);
      };
    }, 0);
    return () => {
      window.clearTimeout(timer);
      removeListeners?.();
    };
  }, [plusMenu]);


  async function confirmDeleteWorktree() {
    if (!pendingDelete) return;
    const worktree = pendingDelete;
    setPendingDelete(null);
    try {
      // No `enforceDone` here: this is an explicit, confirmed single-worktree
      // delete, and the confirm copy already promises attached sessions go
      // with it — the daemon releases/kills them as part of the delete. Only
      // Settings → Storage opts into the `worktree_not_done` guard.
      await api.deleteWorktree(worktree.id);
      if (activeWorktreeId === worktree.id) {
        clearWorkspaceSelection();
      }
      // Store stays current via the `worktree:deleted` WS event handled in
      // useServerSync — no manual refresh needed.
    } catch (err) {
      // Previously a bare `catch { /* surface errors later */ }`, which made a
      // failed removal look like nothing happened at all. Same mechanism as
      // `confirmTerminateSession` below — web-ui still has no toast/banner
      // infra, so this uses the browser-native alert rather than inventing it.
      window.alert(err instanceof Error ? err.message : "Failed to remove worktree.");
    }
  }

  async function confirmHideProject() {
    if (!pendingHideProject) return;
    const project = pendingHideProject.project;
    setPendingHideProject(null);
    try {
      await api.hideProject(project.id);
      // Store stays current via the `project:updated` WS event;
      // the active-project redirect is handled in Workspace.
    } catch {
      /* surface errors later */
    }
  }

  /** The neighbouring agent in its own folder, else the project. */
  function neighbourPath(projectId: string, next: string | null | undefined): string {
    const to = next ? sessionById.get(next) : undefined;
    if (to) return sessionPath(to);
    return next ? `/project/${projectId}/${next}` : `/project/${projectId}`;
  }

  /** Terminating the agent on screen leaves for its neighbour BEFORE deletion, so no dead session renders. */
  const terminateApi = {
    terminateSession: (id: string) => {
      const sess = pendingTerminateSession;
      if (sess?.projectId && location.pathname === `/project/${sess.projectId}/${sess.id}`) {
        const openTabs = projectTabIds(sess.projectId, sessions);
        const next = pickNextDirectAgent(openTabs, sess, sessions);
        navigate(neighbourPath(sess.projectId, next), { replace: true });
      }
      return api.terminateSession(id);
    },
  } as ApiInstance;

  /** Client-side-only delete (no daemon call) — mirrors the confirm-dialog
   *  pattern used for worktree/session deletion above, but synchronous. If
   *  the deleted workspace was the active one for its worktree, fall the
   *  worktree back to classic layout so the UI doesn't point at a workspace
   *  that no longer exists. */
  function confirmDeleteWorkspace() {
    if (!pendingDeleteWorkspace) return;
    const ws = pendingDeleteWorkspace;
    setPendingDeleteWorkspace(null);
    deleteWorkspace(ws.id);
    if (layoutByWorktree[ws.contextKey]?.activeWorkspaceId === ws.id) {
      setActiveWorkspace(ws.contextKey, null);
      setLayoutMode(ws.contextKey, "classic");
    }
  }

  const draftOnScreenId = location.pathname.match(/^\/draft\/([^/]+)$/)?.[1];
  const draftProjectId = useServerStore((s) => {
    const draft = s.sessions.find((x) => x.id === draftOnScreenId);
    if (draft) return isDirectDraft(draft) ? draft.projectId : undefined;
    const parent = s.sessions.find((x) => x.id === subagentParentOfPath(location.pathname));
    return parent && !parent.worktreeId ? parent.projectId : undefined;
  });

  // Open the direct-agents group holding the agent or draft on screen.
  useEffect(() => {
    const pid = location.pathname.match(/^\/project\/([^/]+)\/[^/]+$/)?.[1] ?? draftProjectId;
    if (!pid) return;
    setClosedDirectAgents((prev) => {
      if (!prev.has(pid)) return prev;
      const next = new Set(prev);
      next.delete(pid);
      return next;
    });
  }, [location.pathname, draftProjectId]);

  // A row only expands once it is already selected. Selecting one also selects an agent or project, and the
  // reveal effects below would expand it anyway, so the tapped row is held while the app lands on it (redirects,
  // restored tabs). The next thing the user does, anywhere, releases it.
  const heldRef = useRef<string | null>(null);
  const hold = (base: "project", id: string) => {
    heldRef.current = `${base}:${id}`;
  };
  const isHeld = (base: "project", id: string) => heldRef.current === `${base}:${id}`;
  useEffect(() => {
    const release = () => {
      heldRef.current = null;
    };
    // Capture: before the handler of this very tap or key press sets the next hold.
    window.addEventListener("pointerdown", release, true);
    window.addEventListener("keydown", release, true);
    return () => {
      window.removeEventListener("pointerdown", release, true);
      window.removeEventListener("keydown", release, true);
    };
  }, []);

  useEffect(() => {
    if (!activeProjectId || isHeld("project", activeProjectId)) return;
    if (preSearchSnapshotRef.current) {
      preSearchSnapshotRef.current.openProj.add(activeProjectId);
    }
    setOpenProj((prev) => {
      if (prev.has(activeProjectId)) return prev;
      const next = new Set(prev);
      next.add(activeProjectId);
      return next;
    });
  }, [activeProjectId]);

  // Remember the agent on screen for its project: the project's rail tile goes back to it.
  const shownAgent = useServerStore((s) => (activeSessionId ? s.sessions.find((x) => x.id === activeSessionId) : undefined));
  const shownProjectId = shownAgent && hasAgentTab(shownAgent) ? shownAgent.projectId : null;
  const shownAgentId = shownAgent?.id;
  useEffect(() => {
    if (shownProjectId && shownAgentId) useWorkspaceStore.getState().rememberProjectAgent(shownProjectId, shownAgentId);
  }, [shownProjectId, shownAgentId]);
  const railPath = (p: Project) => {
    const { sessions: all, worktrees: trees } = useServerStore.getState();
    return projectRailPath(p.id, {
      pathname: location.pathname,
      lastAgentId: useWorkspaceStore.getState().lastAgentByProject[p.id],
      sessions: all,
      worktrees: trees,
    });
  };

  /** `reopened`: the list was hidden, so a tapped row may be out of view by now. */
  const scheduleScrollActiveIntoView = useCallback((reopened = false) => {
    let raf1 = 0;
    let raf2 = 0;
    let raf3 = 0;
    let cancelled = false;
    function snap(): boolean {
      if (tappedPathRef.current !== null && !reopened) return true;
      const matches = [...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-active="true"]') ?? [])];
      if (tappedPathRef.current !== null && matches.some((node) => isInView(node, scrollRef.current))) return true;
      const canonical = matches.filter((node) => !node.closest('[aria-label="Recent"], [aria-label="Pinned"]'));
      const pool = canonical.length > 0 ? canonical : matches;
      // Pick the deepest/last active match (e.g. the session row rather than its parent worktree row).
      const el = pool[pool.length - 1];
      if (!el) return false;
      // Guard: jsdom (test env) and very old browsers lack scrollIntoView.
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
      return true;
    }
    function settleAfterAnimations() {
      const anims = scrollRef.current?.getAnimations?.({ subtree: true }) ?? [];
      if (anims.length === 0) return;
      void Promise.allSettled(anims.map((a) => a.finished)).then(() => {
        if (!cancelled) window.requestAnimationFrame(() => { if (!cancelled) snap(); });
      });
    }
    // Double rAF: the expand changes width + swaps abbreviated→full labels +
    // the active project auto-expands in the same commit; wait for layout to
    // settle before measuring. Retry one more frame if the row isn't in the DOM
    // yet (auto-expand may not have inserted it), then re-snap after Collapse finishes.
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        if (!snap()) {
          raf3 = window.requestAnimationFrame(() => {
            snap();
            settleAfterAnimations();
          });
        } else {
          settleAfterAnimations();
        }
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.cancelAnimationFrame(raf3);
    };
  }, []);

  // When the sidebar is reopened (desktop collapse→expand, mobile drawer open),
  // snap the selected worktree into view if it scrolled out of sight. Only on
  // the hidden→visible rising edge so we never fight the user mid-scroll.
  // `block: "nearest"` self-no-ops when the row is already visible.
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!visible || wasVisible) return undefined;
    return scheduleScrollActiveIntoView(true);
  }, [visible, scheduleScrollActiveIntoView]);

  // Who picked the current path (the scroll reads it a few frames later). A selection made in the list itself (its
  // Pinned, Recent or Space copy too) never scrolls it; one made anywhere else does.
  useEffect(() => {
    if (seenPathRef.current === location.pathname) return;
    seenPathRef.current = location.pathname;
    tappedPathRef.current = performance.now() - listTapAtRef.current < LIST_TAP_MS ? location.pathname : null;
  }, [location.pathname]);

  // Read through a ref: the map is new on every session update, and that must not scroll or re-expand the list.
  const sessionByIdRef = useRef(sessionById);
  sessionByIdRef.current = sessionById;
  const shownSessionId = sessionIdOfPath(location.pathname) ?? activeSessionId;
  const shownSession = shownSessionId ? sessionById.get(shownSessionId) : undefined;
  /** Changes when the shown session loads or moves home, so its parents are opened then. */
  const shownHome = shownSession ? [shownSession.vibeId, shownSession.projectId, shownSession.worktreeId].join("|") : "";

  const prevActiveSessionIdRef = useRef(activeSessionId);
  useEffect(() => {
    const prevSid = prevActiveSessionIdRef.current;
    prevActiveSessionIdRef.current = activeSessionId;
    if (!visible) return undefined;

    const routeSid = sessionIdOfPath(location.pathname);
    const isBareWorktreeRoute = /^\/worktree\/[^/]+$/.test(location.pathname);
    const sid = routeSid ?? (!isBareWorktreeRoute && activeSessionId !== prevSid ? activeSessionId : null);
    const activeSession = sid ? sessionByIdRef.current.get(sid) : undefined;

    if (activeSession) {
      if (activeSession.vibeId) {
        if (preSearchSnapshotRef.current) preSearchSnapshotRef.current.vibesOpen = true;
        setVibesOpen(true);
      }
      if (activeSession.projectId && !isHeld("project", activeSession.projectId)) {
        const pid = activeSession.projectId;
        if (preSearchSnapshotRef.current) preSearchSnapshotRef.current.openProj.add(pid);
        setOpenProj((prev) => (prev.has(pid) ? prev : new Set(prev).add(pid)));
      }
    }

    return scheduleScrollActiveIntoView();
  }, [visible, location.pathname, activeSessionId, shownHome, scheduleScrollActiveIntoView]);

  function toggleProj(id: string) {
    setOpenProj((prev) => toggled(prev, id));
  }

  const routeDir = new URLSearchParams(location.search).get("dir") ?? "";
  const closeDrawer = () => {
    if (isMobile) setMobileSidebarOpen(false);
  };

  function isWorktreeActive(wtId: string): boolean {
    return (
      (activeWorktreeId === wtId && (location.pathname === "/worktree" || location.pathname.startsWith("/worktree/"))) ||
      location.pathname === `/worktree/${wtId}` ||
      location.pathname.startsWith(`/worktree/${wtId}/`)
    );
  }

  function selectWorktree(projectId: string, w: Worktree) {
    const agent = isMobile
      ? undefined
      : openingAgentOf(sessionMap[w.id], useWorkspaceStore.getState().lastSessionByWorktree[w.id]);
    frameOrSwapChat(parseBasePath(location.pathname, location.search), { kind: "worktree", id: w.id, dir: "" }, agent);
    if (agent) {
      closeDrawer();
      focusAgent(agent);
      navigate(sessionHref(agent), { replace: sessionHref(agent) === location.pathname + location.search });
      return;
    }
    if (!isWorktreeActive(w.id) || routeDir) {
      if (isWorktreeActive(w.id)) navigate(`/worktree/${w.id}`);
      setActiveWorktree(projectId, w.id, sessionMap[w.id]);
    }
    onWorktreeSelected?.(w.id);
  }

  function parentOf(s: Session): string | null {
    return s.parentSessionId ? resolveSupersededChain(s.parentSessionId, sessions) : null;
  }

  function sessionHref(s: Session): string {
    if (s.state === "drafting") return draftRowHref(s);
    return sessionPath(s);
  }

  function focusAgent(s: Session) {
    requestPaneFlash(s.id);
    const w = s.worktreeId ? worktreeById.get(s.worktreeId) : undefined;
    if (!w) return;
    if (activeWorktreeId !== w.id) setActiveWorktree(w.projectId, w.id, sessionMap[w.id]);
    setActiveSession(s.id);
  }

  function openAgent(s: Session) {
    selectFromOutside(s, parseBasePath(location.pathname, location.search));
    closeDrawer();
    focusAgent(s);
    navigate(sessionHref(s), { replace: sessionHref(s) === location.pathname + location.search });
  }

  function selectFolder(f: FolderRecord) {
    frame(parseBasePath(location.pathname, location.search), { kind: f.baseKind, id: f.baseId, dir: f.dir });
    const w = f.baseKind === "worktree" ? worktreeById.get(f.baseId) : undefined;
    if (w) setActiveWorktree(w.projectId, w.id, sessionMap[w.id]);
    closeDrawer();
    navigate(pathForBase({ kind: f.baseKind, id: f.baseId, dir: f.dir }));
  }

  function selectProject(p: Project) {
    frame(parseBasePath(location.pathname, location.search), { kind: "project", id: p.id, dir: "" });
    if (location.pathname === `/project/${p.id}` && !routeDir) {
      if (isMobile || !showDashboard({ kind: "project", id: p.id, dir: "" })) toggleProj(p.id);
      return;
    }
    navigate(`/project/${p.id}`);
    if (projectClickBehaviour !== "focus" || isMobile) hold("project", p.id);
    if (projectClickBehaviour === "focus" && !isMobile) {
      // A focused project is the whole list: it shows open.
      setOpenProj((prev) => new Set(prev).add(p.id));
      setFocusProjectId(p.id);
      setFocusMode(null);
    }
    closeDrawer();
  }

  // ── Instant draft flow (Phase 2) ───────────────────────────────────────────
  // Tier 2 (global-new) draft lives in the reactive Zustand store so the
  // sidebar's top-level row and the DraftComposer both subscribe to it.
  const globalDraft = useGlobalDraftStore((s) => s.draft);
  const globalDraftClear = useGlobalDraftStore((s) => s.clearDraft);

  /** Navigate to a draft by id, closing any open plus menu first. */
  function gotoDraft(id: string, state?: { newProject: boolean }) {
    setPlusMenu(null);
    navigate(`/draft/${id}`, state ? { state } : undefined);
  }

  /** "New project" → a FRESH Tier 2 draft at /draft/new.
   *  Always resets the slot — "new" should start empty, not re-focus whatever
   *  was left from a previous session (PRD journey 12). */
  function handleGlobalNewAgent(opts?: { newProject?: boolean; spaceId?: string }) {
    if (isMobile) setMobileSidebarOpen(false);
    setDraftError(null);
    void (async () => {
      try {
        const s = await api.createDraftSession({
          target: "global",
          type: "agent",
          draftConfig: { entryPoint: "global", ...(opts?.spaceId ? { spaceId: opts.spaceId } : {}) },
        });
        useServerStore.getState().applySessionCreated(s);
        gotoDraft(s.id, opts?.newProject ? { newProject: true } : undefined);
      } catch (err) {
        setDraftError(err instanceof Error ? err.message : "Couldn't create a new draft. Please try again.");
      }
    })();
  }

  /** Project "+" → "Agent in worktree" → create a Tier 1 draft. */
  function handleNewWorktree(project: Project) {
    setPlusMenu(null);
    if (isMobile) setMobileSidebarOpen(false);
    setDraftError(null);
    void (async () => {
      try {
        // no worktree exists yet — the draft hangs off the project; the worktree is created on Start
        const s = await createProjectWorktreeDraft(api, project.id);
        gotoDraft(s.id);
      } catch (err) {
        setDraftError(err instanceof Error ? err.message : "Couldn't start a new draft. Please try again.");
      }
    })();
  }

  /** Project "+" → "Agent in project folder": the full screen with the worktree off. */
  function handleNewDirectAgent(project: Project) {
    setPlusMenu(null);
    if (isMobile) setMobileSidebarOpen(false);
    setDraftError(null);
    void (async () => {
      try {
        const s = await createProjectDraft(api, project.id, { useWorktree: false });
        gotoDraft(s.id);
      } catch (err) {
        setDraftError(err instanceof Error ? err.message : "Couldn't start a new draft. Please try again.");
      }
    })();
  }

  /** Discard a Tier 1 draft (server-backed session) — DELETE the record, and
   *  leave the draft route if we're currently viewing it. Item 4: a "tab"
   *  draft lives at `/project/:pid/:id` instead of `/draft/:id` — close its
   *  project-workspace tab and return to the project's Overview, mirroring
   *  `confirmTerminateSession`'s "leave before deletion" pattern above. */
  function confirmDiscardSession(s: Session) {
    const parentId = subagentDraftParent(s);
    if (parentId) {
      clearDraftText(api, subagentDraftScope(parentId));
      const parent = sessionById.get(parentId);
      if (parent && location.pathname === draftRowHref(s)) navigate(sessionPath(parent), { replace: true });
      return;
    }
    if (s.draftConfig?.entryPoint === "tab" && s.projectId) {
      if (location.pathname === `/project/${s.projectId}/${s.id}`) {
        // Navigate to the same neighbor the store re-selects below (else the
        // project read effect, seeing no sessionId in the URL, nulls it).
        const openTabs = projectTabIds(s.projectId, sessions);
        const next = pickNextDirectAgent(openTabs, s, sessions);
        navigate(neighbourPath(s.projectId, next), { replace: true });
      }
    } else if (location.pathname === `/draft/${s.id}`) {
      navigate(draftHomePath(s), { replace: true });
    }
    void (async () => {
      try {
        await api.terminateSession(s.id);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : "Failed to discard draft.");
      }
    })();
  }

  /** Discard the Tier 2 (global) draft — just clears the store. */
  function confirmDiscardGlobal() {
    globalDraftClear();
    if (location.pathname === "/draft/new") {
      navigate("/", { replace: true });
    }
  }

  function handleConfirmDiscardDraft() {
    if (!pendingDiscardDraft) return;
    if (pendingDiscardDraft.kind === "global") {
      confirmDiscardGlobal();
    } else {
      confirmDiscardSession(pendingDiscardDraft.session);
    }
    setPendingDiscardDraft(null);
  }




  const trimmedQuery = searchQuery.trim();

  const search = useSidebarSearch(data, trimmedQuery, hideInactiveWorktrees);
  const { matchText, sessionMatchesQuery, filteredPinnedItems, projectDirectlyMatches, visibleWorktrees, filteredTopLevelItems } = search;

  const projectContent = (p: Project): ProjectContent => ({
    direct: [...(directSessionMap[p.id] ?? []), ...(draftsByProject[p.id]?.direct ?? [])].filter((s) => {
      if (!trimmedQuery || projectDirectlyMatches(p)) return true;
      if (s.state === "drafting") return matchText(s.name) || matchText(draftLabel(s.draftPrompt));
      return sessionMatchesQuery(s);
    }),
    worktrees: visibleWorktrees[p.id] ?? [],
    worktreeDrafts: (draftsByProject[p.id]?.worktree ?? []).filter(
      (s) => !trimmedQuery || projectDirectlyMatches(p) || matchText(s.name) || matchText(draftLabel(s.draftPrompt)),
    ),
    matched: !!trimmedQuery && projectDirectlyMatches(p),
    agentsByWorktree,
    activity: wtActivity,
  });
  const bulk: BulkRows = {
    mode: bulkMode,
    selected: bulkSelected,
    job: bulkJob,
    statusById: bulkStatusById,
    toggle: bulkToggle,
    setMany: bulkSetMany,
  };

  const focusedSpace = focusMode?.kind === "space" ? spaces.find((s) => s.id === focusMode.id) : undefined;
  const focusProject = !focusMode && focusProjectId ? visibleProjects.find((p) => p.id === focusProjectId) : undefined;
  const mode = focusedSpace ? "space" : focusMode?.kind === "vibes" ? "vibes" : focusProject ? "focus" : "home";

  const panelRef = useRef<HTMLDivElement | null>(null);
  const panel = useSidebarPanelMotion(panelRef, collapsed);
  const panelWidthPx = useWorkspaceStore((s) => s.leftSidebarWidthPx);
  useSidebarNavMotion(scrollRef, focusProject?.id ?? null, mode);
  // A selection does not follow to another list (a project, a space, Vibes), where it could not be seen.
  const listed = `${mode}:${focusProject?.id ?? ""}`;
  const bulkScope = useRef(listed);
  useEffect(() => {
    if (bulkScope.current !== listed) bulkExit();
    bulkScope.current = listed;
  }, [listed, bulkExit]);
  useNewRowFlash(scrollRef, [...sessions.map((s) => s.id), ...worktrees.map((w) => w.id)]);

  const topProjects = orderedTopLevelItems.flatMap((x) => (x.kind === "project" ? [x.data] : []));
  const { move } = useSidebarDnd({
    api,
    sessions,
    projects,
    worktrees,
    pinnedIds: orderedPinnedItems.map((x) => x.id),
    topIds: orderedTopLevelItems.map((x) => x.id),
    spaceIds: orderedSpaces.map((s) => s.id),
    projectItems: (projectId) =>
      [
        ...(worktreeMap[projectId] ?? []).map((w) => ({ id: w.id, sortOrder: w.sortOrder, kind: "worktree" as const })),
        ...(draftsByProject[projectId]?.worktree ?? []).map((s) => ({ id: s.id, sortOrder: s.sortOrder, kind: "draft" as const })),
      ].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : 1)),
    parentOf,
  });

  const ui: SidebarUi = {
    api,
    isMobile,
    railed: collapsed && !isMobile,
    pathname: location.pathname,
    routeDir,
    projects,
    worktrees,
    sessions,
    sessionById,
    projectById,
    worktreeById,
    sessionStates,
    foldersByBase,
    activeWorktreeId,
    activeSessionId,
    hideDone: hideInactiveWorktrees,
    query: trimmedQuery,
    match: matchText,
    // While searching the lists are filtered: a drop would rewrite the real order from a partial one.
    dragDisabled: trimmedQuery.length > 0 || isMobile && bulkMode != null,
    openProj,
    toggleProj,
    closedDirectAgents,
    toggleDirectAgents,
    menu,
    toggleMenu: (next) =>
      setMenu((prev) => (prev && JSON.stringify(menuId(prev)) === JSON.stringify(menuId(next)) ? null : next)),
    openMenu: (next) => setMenu(next),
    openPlusMenu: (project, rect) => setPlusMenu((prev) => (prev?.project.id === project.id ? null : { project, rect })),
    plusMenuProjectId: plusMenu?.project.id ?? null,
    rename: inlineRename,
    renameValue: inlineValue,
    renameRef: inlineInputRef,
    startRename: startInlineRename,
    setRenameValue: setInlineValue,
    commitRename: commitInlineRename,
    cancelRename: () => setInlineRename(null),
    parentOf,
    sessionHref,
    openAgent,
    focusAgent: (s) => {
      selectFromOutside(s, parseBasePath(location.pathname, location.search));
      focusAgent(s);
    },
    activateAgent: focusAgent,
    selectWorktree,
    isWorktreeActive,
    selectFolder,
    selectProject,
    closeDrawer,
    discardDraft: (s) => setPendingDiscardDraft({ kind: "session", session: s }),
  };

  const archivedFolders = (projectId: string): { folder: FolderRecord; within?: string }[] => [
    ...(foldersByBase[folderListKey("project", projectId)] ?? []).filter((f) => f.hiddenAt).map((folder) => ({ folder })),
    ...(worktreeMap[projectId] ?? []).flatMap((w) =>
      (foldersByBase[folderListKey("worktree", w.id)] ?? [])
        .filter((f) => f.hiddenAt)
        .map((folder) => ({ folder, within: worktreeLabel(w) })),
    ),
  ];
  const menuActions: MenuActions = {
    close: () => setMenu(null),
    move: (source, delta) => move(scrollRef.current, source, delta),
    deleteWorktree: setPendingDelete,
    terminate: setPendingTerminateSession,
    archiveProject: (project, rect) => setPendingHideProject({ project, rect }),
    showArchived: setArchivedProjectId,
    changeIcon: setIconProject,
    focusProject: (p) => {
      setFocusProjectId(p.id);
      setFocusMode(null);
      navigate(`/project/${p.id}`);
    },
    archivedCount: (projectId) => (hiddenWorktreeMap[projectId]?.length ?? 0) + archivedFolders(projectId).length,
  };

  /** ↑/↓ move between rows, ⌥↑/↓ reorder the focused row, F2 renames it. */
  function handleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    // A row's buttons (and the menu they open) keep their own keys.
    if (target.closest("input, textarea, button, [role='menu']") || menu || plusMenu) return;
    const row = target.closest<HTMLElement>("[data-nav-row]");
    if (!row) return;
    if (e.key === "F2" && row.dataset.ren) {
      const [kind, id, pinned] = row.dataset.ren.split(":") as [RenameKind, string, string?];
      const w = worktreeById.get(id);
      const s = sessionById.get(id);
      const label = kind === "worktree" ? (w ? worktreeLabel(w) : "") : s ? sessionLabel(s) : "";
      e.preventDefault();
      startInlineRename(kind, id, label, pinned ? "pinned" : "tree");
      return;
    }
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    const delta = e.key === "ArrowUp" ? -1 : 1;
    e.preventDefault();
    if (e.altKey) {
      const holder = row.closest<HTMLElement>("[data-sb-source]");
      if (holder && !trimmedQuery) move(scrollRef.current, JSON.parse(holder.dataset.sbSource!), delta);
      return;
    }
    // Rows of a closing group are still in the DOM, but inert.
    const rows = [...(scrollRef.current?.querySelectorAll<HTMLElement>("[data-nav-row]") ?? [])].filter((r) => !r.closest("[inert]"));
    rows[rows.indexOf(row) + delta]?.focus();
  }

  function handleNewAgent() {
    closeDrawer();
    // A focused project names the place on a phone too.
    if (isMobile && !focusProject) {
      handleGlobalNewAgent(focusedSpace ? { spaceId: focusedSpace.id } : undefined);
      return;
    }
    if (focusedSpace) {
      void openNewAgentDraft(api, { base: { kind: "project", id: "", dir: "" }, spaceId: focusedSpace.id });
      return;
    }
    // A draft on screen stands for the place it was started from, so a second press stays there.
    const draft = draftOnScreenId ? useServerStore.getState().sessions.find((s) => s.id === draftOnScreenId) : undefined;
    const onScreen = (draft && draftBase(draft)) || parseBasePath(location.pathname, location.search);
    // The full screen, with a worktree on screen preselected. A folder opens a draft tab there instead.
    const worktree =
      onScreen?.kind === "worktree" && !onScreen.dir ? useServerStore.getState().worktrees.find((w) => w.id === onScreen.id) : undefined;
    // A focused project wins over what is on screen, except a folder of that same project: it stays filled in.
    const folder =
      onScreen?.dir &&
      (onScreen.kind === "project"
        ? onScreen.id === focusProject?.id
        : onScreen.kind === "worktree" &&
          useServerStore.getState().worktrees.find((w) => w.id === onScreen.id)?.projectId === focusProject?.id);
    const here = focusProject && !folder ? { kind: "project" as const, id: focusProject.id, dir: "" } : onScreen;
    if (worktree && (!focusProject || worktree.projectId === focusProject.id)) {
      void openNewAgentDraft(api, {
        base: { kind: "project", id: worktree.projectId, dir: "" },
        useWorktree: true,
        existingWorktreeId: worktree.id,
      });
    } else if (here && (here.kind === "project" || here.kind === "worktree")) void openNewAgentDraft(api, { base: here });
    else handleGlobalNewAgent();
  }

  const goHome = () => {
    clearWorkspaceSelection();
    setFocusProjectId(null);
    setFocusMode(null);
    closeDrawer();
  };

  const scopeName = mode === "space" ? focusedSpace!.name : mode === "focus" ? focusProject!.name : null;
  const pinnedItems = focusProject
    ? filteredPinnedItems.filter((x) => x.data.projectId === focusProject.id)
    : filteredPinnedItems;
  const showPinned = !bulkMode && pinnedItems.length > 0;
  const hasRecent =
    !recentHidden &&
    sessions.some(
      (s) =>
        s.type === "agent" &&
        s.state !== "drafting" &&
        (sessionStates[s.id] ?? s.state) !== "done" &&
        s.archivedAt == null &&
        (s.vibeId != null || (s.projectId != null && !projectById[s.projectId]?.hidden)) &&
        (!focusProject || s.projectId === focusProject.id) &&
        !(s.worktreeId && worktreeById.get(s.worktreeId)?.hiddenAt) &&
        !isSupersededSession(s, sessionById) &&
        (!trimmedQuery || matchText(sessionLabel(s))),
    );
  const quick =
    !bulkMode && (mode === "home" || mode === "focus") ? (
      <>
        {showPinned ? (
          <PinnedSection items={pinnedItems} open={pinnedOpen} onToggle={() => setPinnedOpen((v) => !v)} activity={wtActivity} />
        ) : null}
        {showPinned && hasRecent ? <div className="sidebar-section-divider" aria-hidden /> : null}
        {hasRecent ? <RecentSection projectId={focusProject?.id ?? null} /> : null}
        {showPinned || hasRecent ? <div className="sidebar-section-divider sb-quick-divider" aria-hidden /> : null}
      </>
    ) : null;

  const vibeNeeds = vibes.filter((v) => vibeRollup(v.id, sessions, sessionStates).needsYou > 0).length;

  const bulkTitle = bulkMode ? (
    <>
      <span className="sidebar-projects-heading__icon" aria-hidden>
        <FolderTree size={12} />
      </span>
      <span className="sidebar-projects-heading__title bulk-heading__title">
        Select<span className="bulk-heading__extra"> worktrees</span> to {bulkMode}
      </span>
      <button type="button" className="bulk-heading__esc" onClick={() => bulkExit()}>
        Esc
      </button>
    </>
  ) : null;

  const projectsHeading = (
    <>
      <div className="sidebar-projects-heading">
        <span className="sidebar-projects-heading__gutter" aria-hidden />
        {bulkMode ? (
          bulkTitle
        ) : (
          <>
            <span className="sidebar-projects-heading__icon" aria-hidden>
              <FolderTree size={12} />
            </span>
            <span className="sidebar-projects-heading__title">Projects</span>
            <BulkMenu
              leadingItems={(close) => (
                <>
                  {[
                    { label: "Show Recent", on: !recentHidden, run: () => setRecentHidden(!recentHidden) },
                    { label: "Hide done", on: hideInactiveWorktrees, run: toggleInactiveWorktreesFilter },
                  ].map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={item.on}
                      className={`menu-pop__item menu-pop__item--check${item.on ? " menu-pop__item--active" : ""}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        item.run();
                        close();
                      }}
                    >
                      <span className="menu-pop__check" aria-hidden>
                        {item.on ? <Check size={13} strokeWidth={2.5} /> : null}
                      </span>
                      {item.label}
                    </button>
                  ))}
                </>
              )}
            />
            <button
              type="button"
              className="icon-btn sidebar-projects-heading__add"
              title="New project"
              aria-label="New project"
              onClick={() => handleGlobalNewAgent({ newProject: true })}
            >
              <FolderPlus size={14} />
            </button>
          </>
        )}
      </div>
    </>
  );

  const newVibeButton = (
    <button
      type="button"
      className="icon-btn"
      aria-label="New Vibe"
      title="New Vibe"
      onClick={() => {
        closeDrawer();
        openAppDialog({ kind: "new-vibe" });
      }}
    >
      <Plus size={14} aria-hidden />
    </button>
  );

  return (
    <SidebarProvider value={ui}>
    <div
      data-sidebar-mode={mode}
      className={`left-sidebar sb ${collapsed && !panel.mounted ? "left-sidebar--collapsed" : ""}${rowLongPress.isTouch ? " left-sidebar--touch" : ""}`}
      style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}
    >
      {header}
      <div className="sb-cols">
      {!isMobile ? (
        <CollapsedProjectRail
          collapsed={collapsed}
          projects={topProjects}
          pinnedItems={orderedPinnedItems}
          workspaces={legacyWorkspaces}
          projectById={projectById}
          worktreeMap={worktreeMap}
          directSessionMap={directSessionMap}
          sessionMap={sessionMap}
          sessionStates={sessionStates}
          activeProjectId={mode === "home" || mode === "focus" ? (focusProject?.id ?? activeProjectId) : null}
          projectHref={railPath}
          onSelectProject={(p) => {
            setOpenProj((prev) => new Set(prev).add(p.id));
            if (!collapsed) {
              frame(parseBasePath(location.pathname, location.search), { kind: "project", id: p.id, dir: "" });
              setFocusProjectId(p.id);
              setFocusMode(null);
              navigate(railPath(p));
            }
          }}
          onSelectWorktree={(p, w) => selectWorktree(p.id, w)}
          onSelectSpace={(s) => {
            frame(parseBasePath(location.pathname, location.search), { kind: "space", id: s.id, dir: "" });
            setFocusProjectId(null);
            setFocusMode({ kind: "space", id: s.id });
            navigate(`/spaces/${s.id}`);
          }}
          onSelectVibe={() => {
            setFocusProjectId(null);
            setFocusMode({ kind: "vibes" });
          }}
          onNewSession={(project, rect) => setPlusMenu({ project, rect })}
          settingsTitle={settingsTitle}
          doctorDot={doctorDot}
          onHome={goHome}
          onProjectMenu={(project, rect) => setMenu({ kind: "project", project, rect })}
          onSpaceMenu={(spaceId, rect) => setMenu({ kind: "space", spaceId, rect })}
          onSessionMenu={(session, rect) => setMenu({ kind: "session", session, rect })}
          onWorktreeMenu={(worktree, rect) => setMenu({ kind: "worktree", worktree, rect })}
        />
      ) : null}
      {panel.mounted ? (
      <CollapseClosing.Provider value={collapsed}>
      <div
        ref={panelRef}
        className="sb-panel"
        style={panel.moving && !isMobile ? { flex: "none", width: `calc(${panelWidthPx}px - var(--border-width))` } : undefined}
      >
      <div
        ref={scrollRef}
        {...(bulkMode ? {} : rowLongPress.handlers)}
        onClickCapture={() => {
          listTapAtRef.current = performance.now();
        }}
        onKeyDownCapture={(e) => {
          // Rows open on Enter or Space without a click event.
          if (e.key === "Enter" || e.key === " ") listTapAtRef.current = performance.now();
        }}
        onKeyDown={handleKeyDown}
        className="left-sidebar__scroll scroll-stable"
        style={{ flex: 1, overflow: "auto" }}
      >
        <div style={{ overflow: "clip", padding: "var(--space-2)" }}>
        {mode === "home" ? (
          <div className="left-sidebar__brand">
            <span className="sb-crumb__home">Home</span>
            <div className="left-sidebar__brand-inner">
              <span className="left-sidebar__brand-name" aria-hidden>Vibe Station</span>
              <Logo size={11} />
              <span className="left-sidebar__brand-version" aria-hidden>v{pkgJson.version}</span>
              <a
                href="https://github.com/fastestdevalive/vibe-station"
                target="_blank"
                rel="noopener noreferrer"
                className="left-sidebar__brand-github"
                aria-label="View on GitHub"
                title="View on GitHub"
              >
                <Github size={12} />
              </a>
            </div>
          </div>
        ) : (
          <nav className="sb-crumb" aria-label="Sidebar location">
            <Link to="/" className="sb-crumb__home" title="Back to Home: every project" onClick={goHome}>
              Home
            </Link>
            <ChevronRight size={12} aria-hidden />
            <span className="sb-crumb__cur">{scopeName ?? "Vibes"}</span>
            {mode === "focus" ? (
              <button
                type="button"
                data-proj-menu-trigger
                className="icon-btn"
                aria-label="Project menu"
                onClick={(e) => ui.toggleMenu({ kind: "project", project: focusProject!, rect: e.currentTarget.getBoundingClientRect() })}
              >
                <MoreHorizontal size={16} />
              </button>
            ) : mode === "space" ? (
              <button
                type="button"
                data-space-menu-trigger
                className="icon-btn"
                aria-label="Space menu"
                onClick={(e) => ui.toggleMenu({ kind: "space", spaceId: focusedSpace!.id, rect: e.currentTarget.getBoundingClientRect() })}
              >
                <MoreHorizontal size={16} />
              </button>
            ) : (
              newVibeButton
            )}
          </nav>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
          {isMobile && mode === "home" ? (
            <Link to="/" className="left-sidebar__nav-item" aria-label="Home" onClick={goHome}>
              <Home size={16} />
              Home
            </Link>
          ) : null}
          {/* The Vibes list has no place to put an agent: "New vibe" and a Vibe's "New chat" cover it. */}
          <Collapse open={mode !== "vibes"}>
            <button type="button" className="left-sidebar__nav-item" aria-label="New agent" title="New agent" onClick={handleNewAgent}>
              <Plus size={16} aria-hidden />
              New agent
            </button>
          </Collapse>
          <label className="sidebar-search">
            <span className="sidebar-search__icon" aria-hidden>
              <MaterialSearchIcon size={16} />
            </span>
            <input
              type="text"
              className="sidebar-search__input"
              placeholder={scopeName ? `Search ${scopeName}` : "Search"}
              aria-label="Search sidebar"
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  handleSearchChange("");
                  e.currentTarget.blur();
                }
              }}
            />
            {searchQuery ? (
              <button
                type="button"
                className="sidebar-search__clear"
                aria-label="Clear search"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleSearchChange("")}
              >
                <X size={12} />
              </button>
            ) : null}
          </label>
        </div>
        {mode === "home" ? (
          <div className="sb-vibes">
            <div className="sidebar-projects-heading pinned-section__heading">
              <span className="sidebar-projects-heading__gutter" aria-hidden />
              <button
                type="button"
                className="tree-row__project-expand"
                style={{ flex: 1 }}
                aria-expanded={vibesOpen}
                aria-label={`${vibesOpen ? "Collapse" : "Expand"} Vibes`}
                title="Vibes: persistent agents with their own memory and folder"
                onClick={() => setVibesOpen((v) => !v)}
              >
                <span className="tree-row__chevron" aria-hidden>
                  <ChevronRight size={12} className="sb-chev" data-open={vibesOpen} />
                </span>
                <StatusBadge status={vibeNeeds ? "waiting_for_human" : "none"} size={14} surface="sidebar">
                  <Orbit size={14} aria-hidden />
                </StatusBadge>
                <span className="sidebar-projects-heading__title">Vibes</span>
                <span className="sb-count">{vibes.length}</span>
              </button>
              {newVibeButton}
            </div>
            <Collapse open={vibesOpen} instant={trimmedQuery.length > 0}>
              <VibesList vibes={orderedVibes} />
            </Collapse>
          </div>
        ) : null}
        <div className="sidebar-section-divider" aria-hidden />
        {draftError ? (
          <div className="sidebar-inline-error error-text" role="status">
            <span>{draftError}</span>
            <button type="button" className="icon-btn" aria-label="Dismiss error" onClick={() => setDraftError(null)}>×</button>
          </div>
        ) : null}
        {quick}
        {mode === "space" ? (
          focusedSpace!.members.length === 0 ? (
            <div className="sb-note">Empty. Drag agents, worktrees or folders here from any project.</div>
          ) : (
            <SpaceMembers space={focusedSpace!} />
          )
        ) : mode === "vibes" ? (
          <VibesList vibes={orderedVibes} />
        ) : mode === "focus" ? (
          <>
            {bulkMode ? (
              <>
                <div className="sidebar-projects-heading">
                  <span className="sidebar-projects-heading__gutter" aria-hidden />
                  {bulkTitle}
                </div>
                <div className="bulk-focus-all">
                  <BulkSelectAll ids={projectContent(focusProject!).worktrees.map((w) => w.id)} bulk={bulk} />
                </div>
              </>
            ) : null}
            <ProjectBody project={focusProject!} content={projectContent(focusProject!)} bulk={bulk} />
          </>
        ) : (
          <>
            {!bulkMode ? (
              <>
                <SpacesSection spaces={orderedSpaces} open={spacesOpen} onToggle={() => setSpacesOpen((v) => !v)} />
                {legacyWorkspaces.length > 0 ? (
                  <LegacyWorkspaces
                    docs={trimmedQuery ? legacyWorkspaces.filter((w) => matchText(w.name)) : legacyWorkspaces}
                    open={workspacesOpen}
                    onToggle={() => setWorkspacesOpen((v) => !v)}
                    onDelete={setPendingDeleteWorkspace}
                  />
                ) : null}
                <div className="sidebar-section-divider" aria-hidden />
              </>
            ) : null}
            {projectsHeading}
        {/* Tier 2 draft row (global new — no project chosen yet) — a top-level
            sibling to projects, rendered while a global draft is in the store. */}
        {globalDraft && (!trimmedQuery || matchText(draftLabel(globalDraft.draftPrompt)) || matchText(renderDraftText(globalDraft.draftPrompt))) ? (
          <div
            className="tree-row tree-row--project draft-row"
            data-active={location.pathname === "/draft/new"}
            style={{ position: "relative" }}
          >
            <Link to="/draft/new" className="wt-row__stretch-link" draggable={false} tabIndex={-1} />
            {/* Mirror the project main structure so icon+label expands and matches project rows. */}
            <div className="tree-row__project-main" style={{ pointerEvents: "none" }}>
              <span className="tree-row__project-chevron" aria-hidden>
                <Folder size={14} />
              </span>
              <span className="tree-row__label draft-row__label">{draftLabel(globalDraft.draftPrompt)}</span>
            </div>
            <div className="wt-row__trail draft-row__trail">
              <span className="draft-chip">Draft</span>
              <button
                type="button"
                className="draft-row__discard icon-btn"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setPendingDiscardDraft({ kind: "global" });
                }}
                title="Discard draft"
              >
                ×
              </button>
            </div>
          </div>
        ) : null}
            {visibleProjects.length === 0 ? (
              <div className="empty-state" style={{ padding: "var(--space-4)" }}>
                No projects yet.
              </div>
            ) : trimmedQuery && filteredTopLevelItems.length === 0 ? (
              <div className="empty-state" style={{ padding: "var(--space-4)" }}>
                No matching projects or sessions
              </div>
            ) : null}
            <SortableContext
              items={filteredTopLevelItems.map((item) => (item.kind === "global_draft" ? `tree:${item.id}` : `project:${item.id}`))}
              strategy={sidebarSortingStrategy}
            >
              {filteredTopLevelItems.map((item) =>
                item.kind === "global_draft" ? (
                  <GlobalDraftSessionRow
                    key={item.id}
                    session={item.data}
                    active={location.pathname === `/draft/${item.id}`}
                    onDiscard={() => setPendingDiscardDraft({ kind: "session", session: item.data })}
                  />
                ) : (
                  <ProjectRow key={item.id} project={item.data} content={projectContent(item.data)} bulk={bulk} />
                ),
              )}
            </SortableContext>
          </>
        )}
        </div>
      </div>
      {/* Bulk actions: plain flex children between the scroll area and the footer, so the progress tray
          survives route changes without a portal or absolute positioning. */}
      <BulkProgressTray api={api} />
      <BulkActionBar api={api} collapsed={false} />
      {/* The rail carries Settings on desktop; the phone drawer has no rail. */}
      {isMobile ? (
        <div className="left-sidebar__bottom-nav">
          <Link
            to="/settings"
            className={
              location.pathname === "/settings" || location.pathname.startsWith("/settings/")
                ? "left-sidebar__nav-item left-sidebar__nav-item--active"
                : "left-sidebar__nav-item"
            }
            aria-label={settingsTitle}
            title={settingsTitle}
            onClick={closeDrawer}
          >
            <span className="left-sidebar__nav-icon">
              <Settings size={16} aria-hidden />
              {doctorDot ? (
                <span
                  className={`left-sidebar__doctor-dot left-sidebar__doctor-dot--${doctorDot}`}
                  data-testid="settings-doctor-dot"
                  aria-hidden="true"
                />
              ) : null}
            </span>
            Settings
          </Link>
        </div>
      ) : null}
      </div>
      </CollapseClosing.Provider>
      ) : null}
      </div>
      {!panel.mounted ? (
        <>
          <BulkProgressTray api={api} />
          <BulkActionBar api={api} collapsed />
        </>
      ) : null}

      {/* Plus menu for project actions */}
      {plusMenu ? (
        <ProjectPlusMenu
          project={plusMenu.project}
          rect={plusMenu.rect}
          onNewWorktree={() => {
            const project = plusMenu.project;
            setPlusMenu(null);
            handleNewWorktree(project);
          }}
          onDirectAgent={() => {
            const project = plusMenu.project;
            setPlusMenu(null);
            handleNewDirectAgent(project);
          }}
          onFolder={() => {
            const project = plusMenu.project;
            setPlusMenu(null);
            if (isMobile) setMobileSidebarOpen(false);
            void openNewAgentDraft(api, { base: { kind: "project", id: project.id, dir: "" }, anotherFolder: true });
          }}
          onClose={() => setPlusMenu(null)}
        />
      ) : null}

      <RowMenus actions={menuActions} />
      {iconProject ? <ChangeIconDialog api={api} project={iconProject} onClose={() => setIconProject(null)} /> : null}

      <ArchivedDialog
        open={archivedProjectId !== null}
        projectName={projectById[archivedProjectId ?? ""]?.name ?? ""}
        worktrees={archivedProjectId ? (hiddenWorktreeMap[archivedProjectId] ?? []) : []}
        folders={archivedProjectId ? archivedFolders(archivedProjectId) : []}
        api={api}
        onClose={() => setArchivedProjectId(null)}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete worktree?"
        message={
          pendingDelete
            ? `Remove “${pendingDelete.branch}” from this workspace? Sessions attached to this worktree will be removed from the UI.`
            : ""
        }
        confirmLabel="Delete"
        onConfirm={() => void confirmDeleteWorktree()}
        onCancel={() => setPendingDelete(null)}
      />

      {pendingTerminateSession?.type === "terminal" ? (
        <TerminateTerminalDialog api={terminateApi} sessionId={pendingTerminateSession.id} onClose={() => setPendingTerminateSession(null)} />
      ) : pendingTerminateSession ? (
        <TerminateAgentDialog
          api={terminateApi}
          session={pendingTerminateSession}
          subagentCount={liveSubagents(pendingTerminateSession, sessions).length}
          onClose={() => setPendingTerminateSession(null)}
        />
      ) : null}

      <ConfirmDialog
        open={pendingDiscardDraft !== null}
        title="Discard draft?"
        message={
          pendingDiscardDraft
            ? pendingDiscardDraft.kind === "global"
              ? globalDraft?.draftPrompt?.trim()
                ? `Discard draft “${draftLabel(globalDraft.draftPrompt)}”? The draft prompt and settings will be removed.`
                : "Discard this draft? The draft prompt and settings will be removed."
              : pendingDiscardDraft.session.name?.trim() || pendingDiscardDraft.session.draftPrompt?.trim()
                ? `Discard draft “${pendingDiscardDraft.session.name?.trim() || draftLabel(pendingDiscardDraft.session.draftPrompt)}”? The draft prompt and settings will be removed.`
                : "Discard this draft? The draft prompt and settings will be removed."
            : ""
        }
        confirmLabel="Discard"
        onConfirm={handleConfirmDiscardDraft}
        onCancel={() => setPendingDiscardDraft(null)}
      />

      <ConfirmDialog
        open={pendingDeleteWorkspace !== null}
        title="Delete workspace?"
        message={
          pendingDeleteWorkspace
            ? `Remove the saved workspace “${pendingDeleteWorkspace.name}”? This can't be undone.`
            : ""
        }
        confirmLabel="Delete"
        onConfirm={confirmDeleteWorkspace}
        onCancel={() => setPendingDeleteWorkspace(null)}
      />

      {pendingHideProject ? (
        <HideProjectPopup
          pendingHideProject={pendingHideProject}
          onCancel={() => setPendingHideProject(null)}
          onConfirm={() => void confirmHideProject()}
        />
      ) : null}
    </div>
    </SidebarProvider>
  );
}

/** What a menu belongs to, so its trigger toggles it. */
function menuId(m: SidebarMenu): unknown {
  switch (m.kind) {
    case "session":
      return [m.kind, m.session.id, m.spaceId];
    case "worktree":
      return [m.kind, m.worktree.id];
    case "project":
      return [m.kind, m.project.id];
    case "folder":
      return [m.kind, folderKey(m.folder)];
    case "space":
      return [m.kind, m.spaceId];
    default:
      return [m.kind];
  }
}
