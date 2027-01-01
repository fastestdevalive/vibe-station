import { useArtifactsSync } from "@/components/artifacts/useArtifactsSync";
import { useCommentsSync } from "@/components/comments/data/useCommentsSync";
import "@/components/media/comments/videoJump";
import { useVcsSync } from "@/components/vcs/useVcsSync";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useMatch, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useDemoEnv } from "../context/DemoEnv";
import { api } from "@/api";
import { Layout } from "@/components/layout/Layout";
import { GlobalStatusBar } from "@/components/layout/GlobalStatusBar";
import { TopBar } from "@/components/layout/TopBar";
import { useCommentCount } from "@/components/comments/data/commentSelectors";
import { LeftSidebar } from "@/components/layout/LeftSidebar";
import { KeyboardShortcutsDialog } from "@/components/layout/KeyboardShortcutsDialog";
import { AppDialogs } from "@/components/AppDialogs";
import { TabsStrip } from "@/components/layout/TabsStrip";
import { TerminalPane } from "@/components/layout/TerminalPane";
import { AgentPaneSlot } from "@/components/layout/AgentPaneSlot";
import { ToolPanel } from "@/components/layout/ToolPanel";
import { DeviceDialogs } from "@/components/devices/DeviceDialogs";
import { DeviceStopConfirm } from "@/components/devices/DeviceStopConfirm";
import { DeviceSurface } from "@/components/devices/DeviceSurface";
import { DashboardPanel } from "@/components/layout/DashboardPanel";
import { ProjectHomeTab } from "@/components/layout/ProjectHomeTab";
import { SettingsPanel } from "@/components/settings/SettingsPanel";
import { PaneOutletProvider, PaneOutlet } from "@/components/layout/paneOutlets";
import { PaneHostLayer, type PaneKey } from "@/components/layout/PaneHostLayer";
import { WorkspaceCanvas } from "@/components/layout/WorkspaceCanvas";
import { useWorkspaceStore, removeTileFromCanvas, contextKey, isVibeContext } from "@/hooks/useStore";
import { useLayout } from "@/hooks/useLayout";
import { useServerStore } from "@/hooks/useServerStore";
import { useServerSync } from "@/hooks/useServerSync";
import { useDashboardLayoutSync } from "@/hooks/useDashboardLayoutSync";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useEventTargets } from "@/context/DemoEnv";
import { sessionDir } from "@/lib/sessionDir";
import { registerCommand, runCommand } from "@/lib/commands";
import { SIDEBAR_RAIL_W } from "@/lib/layoutSizes";
import { matchShortcut } from "@/lib/shortcuts";
import { useWorkspaceUrlSync } from "@/hooks/useWorkspaceUrlSync";
import { useProjectWorkspaceUrlSync } from "@/hooks/useProjectWorkspaceUrlSync";
import { useWorkspaceKeyboardShortcuts } from "@/hooks/useWorkspaceKeyboardShortcuts";
import { worktreePrStatus } from "@/lib/statusColor";
import { sessionLabel } from "@/lib/sessionLabel";
import { projectTabIds, resolveSupersededChain } from "@/lib/sessionVisibility";
import { QuickOpen } from "@/components/dialogs/QuickOpen";
import { AppDndProvider } from "@/components/dnd/AppDndProvider";
import { DraftComposer } from "@/components/draft/DraftComposer";
import { navigateWithPromotion, usePromotionHold } from "@/components/draft/promotionTransition";
import { UpdateLayer } from "@/components/update/UpdateLayer";
import { BaseWorkspace, basePaneKeys } from "@/components/layout/BaseWorkspace";
import { BaseDashboard } from "@/components/dashboard/BaseDashboard";
import { useBaseBridge, useBaseGuard } from "@/components/layout/useBaseBridge";
import { SpaceDashboard } from "@/components/spaces/SpaceDashboard";
import { useSpaceIntegration } from "@/components/spaces/useSpaceIntegration";
import { VibePage } from "@/components/vibes/VibePage";
import { VibesPage } from "@/components/vibes/VibesPage";
import { useBaseLayoutSync } from "@/hooks/useBaseLayoutSync";
import { openNewAgentDraft, createProjectWorktreeDraft, draftHomePath } from "@/lib/projectDraft";
import { showToast } from "@/lib/toast";
import { baseKey, isSessionTab } from "@/lib/baseLayout";
import { toolsContextFor } from "@/lib/toolsContext";
import { useSpaceContext } from "@/components/layout/useSpaceContext";
import { baseOfSession, parseBasePath, pathForBase } from "@/lib/baseRoutes";
import { setToolsBase } from "@/lib/toolsPaneView";
import { activeTabOf, focusedGroupId, useBaseView, useBaseWindow } from "@/store/baseLayoutStore";
import { mapKeyForBase, useMapViewStore, type MapReturnTo } from "@/store/mapViewStore";
import { LazyMapLayer } from "@/components/map/loadMapLayer";
import { openAgent, selectAgentInAddress, selectFromOutside } from "@/components/map/mapNavigation";
import "@/styles/map.css";
import { useMapFlight } from "@/components/map/motion/FlyLayer";
import { mergeMapPaneKeys } from "@/components/map/mapPaneKeys";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { settingsSectionLabelFor } from "@/components/settings/settingsSections";

export function Workspace() {
  const env = useDemoEnv();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const params = useParams<{ projectId?: string; sessionId?: string; directSessionId?: string; workspaceId?: string; draftSessionId?: string }>();
  const isMobile = useIsMobile();
  const isDashboard = location.pathname === "/";
  const isProjectView = location.pathname.startsWith("/project/");
  const projectId = isProjectView ? (params.projectId ?? null) : null;
  const isSettings = location.pathname === "/settings" || location.pathname.startsWith("/settings/");
  // Draft route — /draft/new (Tier 2, no server record yet) or /draft/:id
  // (Tier 1, a server-persisted drafting session).
  const isDraft = location.pathname.startsWith("/draft/");
  const subagentMatch = useMatch("/draft/subagent/:parentSessionId");
  const subagentParentId = subagentMatch?.params.parentSessionId ?? null;
  const draftSessionId = isDraft && !subagentParentId ? (params.draftSessionId ?? null) : null;
  const settingsSectionId = isSettings ? (location.pathname.split("/")[2] ?? null) : null;
  const settingsSectionLabel = settingsSectionId ? settingsSectionLabelFor(settingsSectionId) : undefined;
  const isDirectSession = location.pathname.startsWith("/session/");
  // Detached-workspace view (agent-interaction-workspaces/04-workspaces Phase 3,
  // Decision 4) — a saved WorkspaceDoc's own route, independent of any worktree.
  const isWorkspaceView = location.pathname.startsWith("/workspaces/");
  // `/session/:id` is now a pure redirect (R4 / 4.9) to the project workspace, so
  // it is treated as a full-width pane — a benign transient render before the
  // redirect effect fires — never the old standalone direct-session layout.
  // The place on screen (project, worktree, folder, space or Vibe), from the URL.
  const parsedBase = parseBasePath(location.pathname, location.search);
  const parsedBaseKey = parsedBase ? baseKey(parsedBase) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const base = useMemo(() => parsedBase, [parsedBaseKey]);
  const baseSessionId = base ? decodeURIComponent(location.pathname.split("/")[3] ?? "") || null : null;
  const isVibeList = location.pathname === "/vibes";
  const vibeId = base?.kind === "vibe" ? base.id : null;
  const spaceId = base?.kind === "space" ? base.id : null;
  /** Desktop views of a base are splits of tabs; phones keep their layout. */
  const desktopBase = !isMobile && base ? base : null;
  const isFullWidthPane =
    isDashboard || isSettings || isDraft || isDirectSession || isVibeList || (!!vibeId && isMobile) || (!!spaceId && isMobile);

  // Server data lives in `useServerStore`, populated and refreshed by
  // `useServerSync` (initial fetch + ws:open + WS patch reducers). Reading
  // the snapshot here keeps the existing prop API for TopBar etc. intact
  // and gives us the `bundleLoaded` boundary used by URL sync.
  useServerSync(api);
  useDashboardLayoutSync(api);
  useArtifactsSync(api);
  useCommentsSync(api);
  useVcsSync(api);
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const bundleLoaded = useServerStore((s) => s.loaded);

  const activeWorktreeId = useWorkspaceStore((s) => s.activeWorktreeId);
  const activeSessionId = useWorkspaceStore((s) => s.activeSessionId);
  const toolsBadgeScope = useWorkspaceStore(contextKey) ?? "__none__";
  // Unsent comments count on the top-bar tools toggle while tools are hidden (same scope as Layout's `wt`).
  const toolsToggleCount = useCommentCount(toolsBadgeScope === "__none__" ? null : toolsBadgeScope);
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  // `session.state` (not `.lifecycleState`) — see AgentPaneSlot.tsx:74-80 for why:
  // the live WS handlers only patch `.state`, so `.lifecycleState` goes stale.
  // A tab draft being promoted stays on screen until the promotion transition switches it (draft -> live motion).
  const promotionHeld = usePromotionHold(activeSession?.id);
  const activeSessionIsDrafting = activeSession?.state === "drafting" || promotionHeld;
  // The held tab draft went live: switch the slot through the promotion transition. The switch itself is the hold's
  // release (in the transition's update callback), so the navigation here has nothing more to do.
  const activeSessionLeftDrafting = promotionHeld && !!activeSession && activeSession.state !== "drafting";
  useEffect(() => {
    if (activeSessionLeftDrafting && activeSessionId) navigateWithPromotion(activeSessionId, () => {}, "flip");
  }, [activeSessionLeftDrafting, activeSessionId]);
  const collapsedByUser = useWorkspaceStore((s) => s.leftSidebarCollapsed);
  // A narrow window folds the panel to the rail for this window only; the saved choice is left alone.
  const narrowWindow = useMediaQuery("(max-width: 1099px)") && !isMobile;
  const sidebarNarrowFolded = useWorkspaceStore((s) => s.sidebarNarrowFolded);
  const setSidebarNarrowFolded = useWorkspaceStore((s) => s.setSidebarNarrowFolded);
  useEffect(() => {
    setSidebarNarrowFolded(narrowWindow);
  }, [narrowWindow, setSidebarNarrowFolded]);
  const leftSidebarCollapsed = narrowWindow ? sidebarNarrowFolded : collapsedByUser;
  const toggleLeftSidebarCollapsed = useCallback(() => {
    const s = useWorkspaceStore.getState();
    if (narrowWindow) s.setSidebarNarrowFolded(!s.sidebarNarrowFolded);
    else s.toggleLeftSidebarCollapsed();
  }, [narrowWindow]);
  useEffect(() => registerCommand("hidePanel", { run: toggleLeftSidebarCollapsed }), [toggleLeftSidebarCollapsed]);
  useEffect(() => {
    if (!narrowWindow || sidebarNarrowFolded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Do not steal Esc from open menus, popovers, or dialogs.
      if (
        document.querySelector(
          "[role='menu'], [role='dialog'], [role='alertdialog'], [role='listbox'], .menu-pop, [data-project-plus-menu], [data-sess-menu-panel], [data-wt-menu-panel]",
        )
      ) {
        return;
      }
      e.preventDefault();
      setSidebarNarrowFolded(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [narrowWindow, sidebarNarrowFolded, setSidebarNarrowFolded]);
  const leftSidebarWidthPx = useWorkspaceStore((s) => s.leftSidebarWidthPx);
  const setLeftSidebarWidthPx = useWorkspaceStore((s) => s.setLeftSidebarWidthPx);
  const mobileSidebarOpen = useWorkspaceStore((s) => s.mobileSidebarOpen);
  const setMobileSidebarOpen = useWorkspaceStore((s) => s.setMobileSidebarOpen);

  // Layout.tsx reads its own `layoutMode` (aliased there as `paneLayoutMode`) to
  // decide whether to render `workspaceCanvas`; this route needs the same
  // flag too, to tell `ToolPanel` when it's currently live inside a
  // workspace-canvas tile (see `hidePanelControls`).
  const { layoutMode: paneLayoutMode, canvasToolbarVisible } = useLayout();

  // Quick Open: null = closed, else what it opens with ("" or ">").
  const [quickOpen, setQuickOpenQuery] = useState<string | null>(null);
  const setQuickOpen = useCallback((v: boolean | ((open: boolean) => boolean)) => {
    setQuickOpenQuery((cur) => ((typeof v === "function" ? v(cur !== null) : v) ? (cur ?? "") : null));
  }, []);
  useEffect(() => {
    const offs = [
      registerCommand("quickOpen", { run: () => setQuickOpen((open) => !open) }),
      registerCommand("commandPalette", { run: () => setQuickOpenQuery(">") }),
    ];
    return () => offs.forEach((off) => off());
  }, [setQuickOpen]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const goTo = useCallback((to: string) => navigate(to), [navigate]);

  // Derive direct session context from URL
  const directSession = useMemo(() => {
    if (!isDirectSession || !params.directSessionId) return null;
    return sessions.find((s) => s.id === params.directSessionId) ?? null;
  }, [isDirectSession, params.directSessionId, sessions]);

  const directSessionProject = useMemo(() => {
    if (!directSession) return null;
    return projects.find((p) => p.id === directSession.projectId) ?? null;
  }, [directSession, projects]);

  // Derive the detached workspace being viewed, if any (Phase 3a.4). `workspaceDocs`
  // is client-only persisted state (zustand `persist`, hydrated synchronously from
  // localStorage) — no `bundleLoaded` gate needed the way directSession's redirect
  // effect below needs one for server-fetched `sessions`.
  const workspaceDocs = useWorkspaceStore((s) => s.workspaceDocs);
  const viewedWorkspace = useMemo(() => {
    if (!isWorkspaceView || !params.workspaceId) return null;
    return workspaceDocs[params.workspaceId] ?? null;
  }, [isWorkspaceView, params.workspaceId, workspaceDocs]);

  // Current worktree + its owning project, for the new-worktree/new-agent
  // shortcuts below — same lookup pattern as `directSessionProject` above.
  const activeWorktree = useMemo(
    () => worktrees.find((w) => w.id === activeWorktreeId) ?? null,
    [worktrees, activeWorktreeId],
  );
  const activeWorktreeProject = useMemo(
    () => (activeWorktree ? (projects.find((p) => p.id === activeWorktree.projectId) ?? null) : null),
    [activeWorktree, projects],
  );

  // Stable identities so `useWorkspaceKeyboardShortcuts`'s effect (keyed on
  // these) doesn't tear down and re-add its `keydown` listener on every
  // unrelated re-render of this route. Both shortcuts now open the instant
  // draft flow (create a drafting session and navigate to its composer) —
  // the old modal dialogs are gone.
  const openNewWorktreeShortcut = useCallback(() => {
    if (!activeWorktreeProject) return;
    void createProjectWorktreeDraft(api, activeWorktreeProject.id)
      .then((s) => navigate(`/draft/${s.id}`))
      .catch(() => {
        /* surface later */
      });
  }, [activeWorktreeProject, navigate]);
  const openNewAgentShortcut = useCallback(() => {
    if (!activeWorktree) return;
    void api
      .createDraftSession({
        target: "worktree",
        worktreeId: activeWorktree.id,
        type: "agent",
        draftConfig: { entryPoint: "tab" },
      })
      .then((s) => {
        useServerStore.getState().applySessionCreated(s);
        navigate(`/draft/${s.id}`);
      })
      .catch(() => {
        /* surface later */
      });
  }, [activeWorktree, navigate]);

  // Navigate to a just-created agent. The draft→worktree/direct-session jump
  // is a SPA navigation, so `useWorkspaceUrlSync`'s read effect (which only
  // consumes URL params on first load) will NOT pick up the new id — we have to
  // select it in the store ourselves. For a worktree, `setActiveWorktree`
  // sets activeWorktreeId; for a direct session, `createDirectSession` has
  // already registered the session, so we navigate straight to the project
  // workspace tab (`/project/:projectId/:id`).
  const handleAgentCreated = useCallback(
    (result: { worktreeId?: string; sessionId?: string; spaceId?: string }) => {
      // A promoted draft can already be on its target (the stale-draft redirect ran first, inside the same
      // promotion transition): replace instead of pushing a duplicate history entry. Read at call time, not from a
      // render-time `location`, since this can run queued behind that redirect.
      const go = (path: string) => navigate(path, window.location.pathname === path ? { replace: true } : undefined);
      const made = useServerStore.getState().sessions.find((s) => s.id === result.sessionId);
      if (made) selectFromOutside(made, null, result.spaceId ? { inSpace: result.spaceId } : undefined);
      if (result.spaceId && result.sessionId && useServerStore.getState().sessions.some((s) => s.id === result.sessionId)) {
        go(pathForBase({ kind: "space", id: result.spaceId, dir: "" }, result.sessionId));
        return;
      }
      if (result.worktreeId) {
        const serverStore = useServerStore.getState();
        const wt = serverStore.worktrees.find((w) => w.id === result.worktreeId);
        if (wt) {
          const wtSessions = serverStore.sessions.filter((s) => s.worktreeId === wt.id);
          useWorkspaceStore.getState().setActiveWorktree(wt.projectId, wt.id, wtSessions);
          // `setActiveWorktree` picks its own default session (last-used → main
          // → first agent), which is NOT necessarily the one the user just
          // started/promoted — e.g. Tier 1 `startDraft` promotes a specific
          // draft session, and `setActiveWorktree`'s idempotency guard no-ops
          // if we're already on that worktree with a stale activeSessionId.
          // Force the freshly-started session to be the active one when we
          // already know it (the draft session for Tier 1; the main session for
          // Tier 2 once its `session:created` WS event has landed — otherwise
          // TabsStrip picks it up).
          if (result.sessionId && serverStore.sessions.some((s) => s.id === result.sessionId)) {
            useWorkspaceStore.getState().setActiveSession(result.sessionId);
          }
        } else {
          // Every start path applies the response's worktree before calling this, so this is unexpected: URL sync
          // can't select a worktree it can't see. Log so it's visible.
          console.warn(`[workspace] created worktree ${result.worktreeId} not yet in store`);
        }
        const started = useServerStore.getState().sessions.find((s) => s.id === result.sessionId);
        const dir = started?.worktreeId === result.worktreeId ? sessionDir(started) : "";
        go(pathForBase({ kind: "worktree", id: result.worktreeId, dir }));
      } else if (result.sessionId) {
        // A direct (worktree-less) session — land it in the project workspace.
        // `createDirectSession` has already registered it in the server store,
        // so look up its projectId and navigate to the project workspace tab.
        // If it isn't in the store yet, fall back to `/session/:id` — whose
        // R4 redirect effect (:283) resolves to `/project/:pid/:id` once the
        // session IS a direct agent, or bounces to `/` otherwise (it does NOT
        // wait for the session to land).
        const created = useServerStore.getState().sessions.find(
          (s) => s.id === result.sessionId,
        );
        const home = created ? baseOfSession(created) : null;
        if (created && home) {
          go(pathForBase(home, created.id));
        } else {
          go(`/session/${result.sessionId}`);
        }
      }
    },
    [navigate],
  );

  // Desktop base views map URL <-> store <-> tabs in `useBaseBridge` (Dashboard first: no agent is auto-picked).
  useWorkspaceUrlSync(bundleLoaded && !desktopBase, worktrees, sessions);
  useProjectWorkspaceUrlSync(isProjectView && isMobile, bundleLoaded, sessions, projects);
  useBaseLayoutSync(api, desktopBase);
  useSpaceIntegration(api);
  const { peek } = useBaseBridge(api, desktopBase, baseSessionId, bundleLoaded && !isMobile);
  useBaseGuard(base);
  useEffect(() => {
    setToolsBase(desktopBase);
    return () => setToolsBase(null);
  }, [desktopBase]);
  const baseView = useBaseView(desktopBase);
  const baseWindow = useBaseWindow(desktopBase);
  const focusedTab = baseView ? activeTabOf(baseView, baseWindow, focusedGroupId(baseView, baseWindow)) : null;
  const focusedPaneKey = isSessionTab(focusedTab) ? focusedTab.id : null;
  const spaceContext = useSpaceContext(desktopBase, sessions);
  const toolsCtx = desktopBase ? (toolsContextFor(desktopBase, focusedTab, sessions, spaceContext)?.id ?? null) : null;

  const placeKey = base ? baseKey(base) : null;
  const mapOpen = useMapViewStore((s) => (placeKey ? s.viewByPlace[placeKey] === "map" : false));
  const mapKey = base ? mapKeyForBase(base, worktrees) : null;
  const selectedMapAgentId = useMapViewStore((s) => (mapKey ? (s.selectedByMap[mapKey] ?? null) : null));
  const resolvedMapAgentId = selectedMapAgentId ? resolveSupersededChain(selectedMapAgentId, sessions) : null;
  const heldPanes = useMapViewStore((s) => s.heldPanes);
  const returnTo = useMapViewStore((s) => s.returnTo);
  const mapSelectedKey: PaneKey | null = mapOpen && resolvedMapAgentId ? `agent:${resolvedMapAgentId}` : null;
  const { mapBase, leaving: mapLeaving, flyLayer } = useMapFlight(base, mapOpen);

  // Once, when a link is opened: its address may name the agent to show beside the map. Not on a reload, because
  // picking agents on the map leaves the address alone, so it can name another one than was on screen.
  const addressReadRef = useRef(false);
  useEffect(() => {
    // `/session/:id` is sent on to its project's address first.
    if (!bundleLoaded || addressReadRef.current || isDirectSession) return;
    addressReadRef.current = true;
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (params.sessionId && nav?.type !== "reload") selectAgentInAddress(location.pathname, location.search, params.sessionId);
  }, [bundleLoaded, isDirectSession, params.sessionId, location.pathname, location.search]);

  useEffect(() => {
    useMapViewStore.getState().pruneHeldPanes(sessions);
  }, [sessions]);

  const spaceList = useSpacesStore((s) => (s.loaded ? s.spaces : null));
  const vibeList = useVibesStore((s) => (s.loaded ? s.vibes : null));
  useEffect(() => {
    if (!bundleLoaded) return;
    const ids = (list: { id: string }[]) => new Set(list.map((x) => x.id));
    useMapViewStore.getState().pruneViews({
      project: ids(projects),
      worktree: ids(worktrees),
      ...(spaceList ? { space: ids(spaceList) } : {}),
      ...(vibeList ? { vibe: ids(vibeList) } : {}),
    });
  }, [bundleLoaded, projects, worktrees, spaceList, vibeList]);

  useEffect(() => {
    if (!mapOpen || !resolvedMapAgentId) return;
    const s = sessions.find((x) => x.id === resolvedMapAgentId);
    if (s && s.state !== "drafting") {
      useMapViewStore.getState().holdPane(resolvedMapAgentId);
    }
  }, [mapOpen, resolvedMapAgentId, sessions]);

  const openAgentId = desktopBase
    ? (focusedTab?.kind === "agent" ? focusedTab.sessionId : null)
    : activeSessionId;
  const sawReturnAgentRef = useRef<MapReturnTo | null>(null);
  useEffect(() => {
    if (!returnTo) {
      sawReturnAgentRef.current = null;
      return;
    }
    // Home and Settings are no place: going there ends the way back.
    if (!placeKey) {
      useMapViewStore.getState().setReturnTo(null);
      return;
    }
    if (!mapOpen && placeKey === returnTo.leftAt) {
      if (openAgentId === returnTo.agentId) {
        sawReturnAgentRef.current = returnTo;
      } else if (sawReturnAgentRef.current === returnTo && openAgentId !== null) {
        useMapViewStore.getState().setReturnTo(null);
      }
    }
  }, [returnTo, mapOpen, placeKey, openAgentId]);
  // Quick Open + pane shortcuts work in both worktree and direct-session modes
  // (direct sessions browse the project base dir); only full-width panes (and
  // the detached workspace view, which has no single owning worktree/project
  // to scope a file search to) opt out.
  const shortcutsEnabled = !isFullWidthPane && !isWorkspaceView;
  // ⌘P / ⇧⌘P work on every page; the other chords only where there is a layout to act on.
  const { win } = useEventTargets();
  useEffect(() => {
    if (shortcutsEnabled) return;
    const onKey = (e: KeyboardEvent) => {
      const id = matchShortcut(e);
      if ((id === "quickOpen" || id === "commandPalette") && runCommand(id)) e.preventDefault();
    };
    win.addEventListener("keydown", onKey);
    return () => win.removeEventListener("keydown", onKey);
  }, [win, shortcutsEnabled]);
  useWorkspaceKeyboardShortcuts(
    setQuickOpen,
    shortcutsEnabled,
    paneLayoutMode === "workspace" && !desktopBase,
    activeWorktreeProject ? openNewWorktreeShortcut : undefined,
    desktopBase
      ? () => void openNewAgentDraft(api, { base: desktopBase, ...(spaceId ? { spaceId } : {}) })
      : activeWorktree
        ? openNewAgentShortcut
        : undefined,
  );

  // Clear worktree context when entering direct session mode (mutual exclusion)
  useEffect(() => {
    if (!isDirectSession || !bundleLoaded) return;
    const s = useWorkspaceStore.getState();
    if (s.activeWorktreeId || s.activeSessionId) {
      useWorkspaceStore.setState({
        activeWorktreeId: null,
        activeSessionId: null,
        activeFilePath: null,
      });
    }
  }, [isDirectSession, bundleLoaded]);

  // Same mutual exclusion for the detached workspace view — it isn't "owned"
  // by any single worktree (that's the whole point of Phase 3), so clear any
  // leftover worktree/direct-session context on entry.
  useEffect(() => {
    if (!isWorkspaceView) return;
    const s = useWorkspaceStore.getState();
    if (s.activeWorktreeId || s.activeSessionId) {
      useWorkspaceStore.setState({
        activeWorktreeId: null,
        activeSessionId: null,
        activeFilePath: null,
      });
    }
  }, [isWorkspaceView]);

  // A Vibe is a tools-pane context of its own (its working folder): bound while it is on screen.
  // A desktop space binds it from its focused tab instead (`useBaseBridge`).
  useEffect(() => {
    if (spaceId && !isMobile) return;
    useWorkspaceStore.getState().setActiveVibeContext(vibeId);
  }, [vibeId, spaceId, isMobile]);

  // Bind the direct-session layout context (project id) so the tool panel /
  // terminal dock toggles persist per project, and the Files tree + terminals
  // resolve to the project base dir. Cleared when leaving direct-session mode.
  // Project view is owned by useProjectWorkspaceUrlSync (Decision 9) — guard
  // off here, but keep `isProjectView` in deps so leaving project view (to `/`
  // or `/settings`) still re-triggers the effect and clears the stale context.
  useEffect(() => {
    if (isProjectView || spaceId) return;
    const pid = isDirectSession ? (directSessionProject?.id ?? null) : null;
    if (useWorkspaceStore.getState().activeDirectContextId !== pid) {
      useWorkspaceStore.getState().setActiveDirectContext(pid);
    }
  }, [isDirectSession, directSessionProject, isProjectView, spaceId]);

  // R4 / 4.9 — `/session/:id` is now a pure redirect into the project workspace.
  // When `bundleLoaded` and `params.directSessionId` resolves to a direct agent
  // (worktreeId === null && type === "agent"), go to `/project/:projectId/:id`;
  // a worktree-attached session (or a missing id) falls back to `/`.
  useEffect(() => {
    if (!isDirectSession || !bundleLoaded) return;
    const id = params.directSessionId;
    if (!id) return;
    const s = sessions.find((x) => x.id === id);
    const home = s ? baseOfSession(s) : null;
    if (s && home?.kind === "vibe") {
      navigate(pathForBase(home, s.id), { replace: true });
    } else if (s && s.worktreeId === null && s.type === "agent" && s.projectId) {
      navigate(pathForBase(home!, s.id), { replace: true });
    } else {
      navigate("/", { replace: true });
    }
  }, [isDirectSession, bundleLoaded, params.directSessionId, sessions, navigate]);

  // Redirect to dashboard if the workspace doc no longer exists (deleted, or a
  // stale/invalid id in the URL — Risk #8, Phase 3c.3). Mirrors the direct-
  // session pattern above; no `bundleLoaded` gate since `workspaceDocs` isn't
  // server-fetched.
  useEffect(() => {
    if (!isWorkspaceView) return;
    if (params.workspaceId && !viewedWorkspace) {
      navigate("/", { replace: true });
    }
  }, [isWorkspaceView, params.workspaceId, viewedWorkspace, navigate]);

  // CUJ 7 — stale draft route: navigating (e.g. back button) to /draft/:id
  // where the session exists but is no longer in the "drafting" state should
  // redirect to the now-live session (or dashboard if it's gone entirely).
  const notFoundTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isDraft || !draftSessionId || !bundleLoaded) {
      if (notFoundTimerRef.current) { clearTimeout(notFoundTimerRef.current); notFoundTimerRef.current = null; }
      return;
    }
    const s = sessions.find((x) => x.id === draftSessionId);
    if (!s) {
      // Give the WS session:created event 600ms to arrive before declaring the session dead.
      if (!notFoundTimerRef.current) {
        notFoundTimerRef.current = setTimeout(() => {
          notFoundTimerRef.current = null;
          navigate("/", { replace: true });
        }, 600);
      }
      return;
    }
    if (notFoundTimerRef.current) { clearTimeout(notFoundTimerRef.current); notFoundTimerRef.current = null; }
    // `s.state` (not `.lifecycleState`) — see AgentPaneSlot.tsx:74-80 for why:
    // `.lifecycleState` is only set on the initial fetch, never patched live.
    if (s.state === "drafting") return;
    // A draft this tab just started lands through the promotion transition (same target, same order).
    const home = baseOfSession(s);
    navigateWithPromotion(
      s.id,
      () => {
        // A worktree opens on the tab the window left it on, so only the folder is named.
        if (home) navigate(pathForBase(home, home.kind === "worktree" ? undefined : s.id), { replace: true });
        else navigate("/", { replace: true });
      },
      "redirect",
    );
  }, [isDraft, draftSessionId, bundleLoaded, sessions, navigate]);

  useEffect(() => {
    return () => { if (notFoundTimerRef.current) clearTimeout(notFoundTimerRef.current); };
  }, []);

  // Subscribed, not read once: the name arrives after a hard reload and changes on rename.
  const titleVibeName = useVibesStore((s) => s.vibes.find((v) => v.id === vibeId)?.name);
  const titleSpaceName = useSpacesStore((s) => s.spaces.find((sp) => sp.id === spaceId)?.name);

  // Update browser tab title to reflect current context
  useEffect(() => {
    if (isSettings) {
      if (!env.demo) document.title = "Settings — Vibe Station";
    } else if (isWorkspaceView && viewedWorkspace) {
      if (!env.demo) document.title = `${viewedWorkspace.name} — Vibe Station`;
    } else if (isVibeList || vibeId || spaceId) {
      const name = vibeId ? titleVibeName : spaceId ? titleSpaceName : "Vibes";
      if (!env.demo) document.title = name ? `${name} — Vibe Station` : "Vibe Station";
    } else if (isProjectView) {
      // Project workspace — title shows the project's name regardless of which
      // tab (Project or a direct agent) is active (R3).
      const proj = projects.find((p) => p.id === projectId);
      if (!env.demo) document.title = proj ? `${proj.name} — Vibe Station` : "Vibe Station";
    } else if (isDashboard || !activeWorktreeId) {
      if (!env.demo) document.title = "Vibe Station";
    } else {
      const wt = worktrees.find((w) => w.id === activeWorktreeId);
      if (!env.demo) document.title = wt ? `${wt.branch} — Vibe Station` : "Vibe Station";
    }
  }, [
    env.demo,
    activeWorktreeId,
    worktrees,
    isDashboard,
    isSettings,
    isWorkspaceView,
    viewedWorkspace,
    isProjectView,
    projectId,
    projects,
    isVibeList,
    vibeId,
    spaceId,
    titleVibeName,
    titleSpaceName,
  ]);

  // Open the WS eagerly so the ConnectionStatus pill reflects daemon health
  // even before the first session subscription. The api client owns reconnects.
  useEffect(() => {
    api.startConnection();
  }, []);

  // Drop persisted selections that no longer exist on the daemon (e.g. the
  // worktree was deleted between sessions). Runs once the server bundle has
  // landed so it has fresh data to validate against; without this the
  // FilePreviewPane fires a doomed getFile() with a stale path on remount.
  //
  // Direct sessions are exempt: they have NO worktree by design (the mutual
  // exclusion effect above nulls activeWorktreeId), so every check below reads
  // "no worktree" as "worktree deleted" and wipes activeFilePath — clearing the
  // user's open file. This effect re-runs whenever the `sessions` array identity
  // changes, and applySessionUpdated rebuilds that array on EVERY session:state
  // for ANY session, so an unrelated agent going idle elsewhere was enough to
  // clear the file seconds after opening it. Direct-session staleness is already
  // owned by the redirect effect above ("Redirect to dashboard if direct session
  // not found"), so there is nothing for this effect to validate here.
  useEffect(() => {
    // A space or Vibe may focus an agent with no worktree: nothing here to validate.
    if (!bundleLoaded || isDirectSession || isProjectView || spaceId || vibeId) return;
    const s = useWorkspaceStore.getState();
    const activeWt = s.activeWorktreeId
      ? worktrees.find((w) => w.id === s.activeWorktreeId)
      : undefined;
    const wtStillExists = !!activeWt;
    // The active worktree's project may have been hidden (this tab, another tab,
    // or via a deep-link to a hidden project's worktree — url-sync sets it active
    // from the unfiltered list and has no hidden check, so the gate lives here).
    const activeProjectHidden =
      !!activeWt && projects.some((p) => p.id === activeWt.projectId && p.hidden);
    const sessStillExists =
      s.activeSessionId && sessions.some((ss) => ss.id === s.activeSessionId);
    if (!wtStillExists || activeProjectHidden) {
      useWorkspaceStore.setState({
        activeProjectId: null,
        activeWorktreeId: null,
        activeSessionId: null,
        activeFilePath: null,
      });
      // A hidden-project worktree is no longer browseable — leave the now-empty
      // /worktree/:id route for the dashboard.
      if (activeProjectHidden && location.pathname.startsWith("/worktree")) {
        navigate("/", { replace: true });
      }
    } else if (!sessStillExists) {
      useWorkspaceStore.setState({ activeSessionId: null });
    }
  }, [bundleLoaded, isDirectSession, isProjectView, spaceId, vibeId, worktrees, sessions, projects, location.pathname, navigate]);

  useEffect(() => {
    if (!isMobile && mobileSidebarOpen) {
      setMobileSidebarOpen(false);
    }
  }, [isMobile, mobileSidebarOpen, setMobileSidebarOpen]);


  const activeTerminalSessionId = useWorkspaceStore((s) => s.activeTerminalSessionId);

  // Every live pane (agent/terminal/tools) of the page on screen is mounted
  // ONCE via the single <PaneHostLayer> below, whatever the page kind and
  // whether classic or workspace mode is on, so a mode toggle or a tab switch
  // never remounts a live TerminalPane/AgentPaneSlot (ghost-PTY-stream bug, see
  // docs/agent-guide/workspace-layout.md).
  const worktreeAgentSessions = useMemo(
    () => sessions.filter((s) => s.worktreeId === activeWorktreeId && s.type === "agent"),
    [sessions, activeWorktreeId],
  );
  const worktreeTerminalSessions = useMemo(
    () => sessions.filter((s) => s.worktreeId === activeWorktreeId && s.type === "terminal"),
    [sessions, activeWorktreeId],
  );
  const contextKeyAgentSessions = useMemo(
    () => sessions.filter((s) => s.worktreeId === viewedWorkspace?.contextKey && s.type === "agent"),
    [sessions, viewedWorkspace],
  );
  const contextKeyTerminalSessions = useMemo(
    () => sessions.filter((s) => s.worktreeId === viewedWorkspace?.contextKey && s.type === "terminal"),
    [sessions, viewedWorkspace],
  );
  // A worktree's classic per-worktree canvas placement is ALWAYS its own
  // transient scratch canvas (it never binds to a saved WorkspaceDoc — see
  // WorkspaceCanvas.tsx's module doc), so the base of its pane-key set is its
  // own sessions + tools.
  //
  // Plus any FOREIGN tile its scratch canvas happens to carry: a child agent
  // auto-inserted next to its spawning parent (`parentSessionId`, useServerSync)
  // can belong to a different worktree entirely (`vst worktree create`). Those
  // tiles render live content only if their pane is mounted here — otherwise
  // they're empty ghost windows. Mirrors `detachedWorkspacePaneKeys` below.
  // Select only `tiles`, not the whole canvas: `freeRects`/`tree` change on
  // every drag/resize frame but never affect which panes should be mounted,
  // and `updateScratchCanvas` preserves the `tiles` array reference when a
  // patch doesn't touch it — subscribing to the whole object would re-render
  // this route (and everything under it) on every mousemove of a drag.
  const activeScratchCanvasTiles = useWorkspaceStore(
    (s) => (activeWorktreeId ? (s.layoutByWorktree[activeWorktreeId]?.scratchCanvas?.tiles ?? null) : null),
  );
  const worktreePaneKeys = useMemo<PaneKey[]>(() => {
    if (!activeWorktreeId || isDirectSession) return [];
    const keys: PaneKey[] = [];
    const seen = new Set<string>();
    const push = (k: PaneKey) => {
      if (seen.has(k)) return;
      seen.add(k);
      keys.push(k);
    };
    for (const s of worktreeAgentSessions) {
      // A draft renders its composer, not a pane. A canvas tile does show one, so it stays a candidate there.
      if (s.state !== "drafting" || paneLayoutMode === "workspace") push(`agent:${s.id}`);
    }
    for (const s of worktreeTerminalSessions) push(`terminal:${s.id}`);
    push(`tools:${activeWorktreeId}`);
    for (const tile of activeScratchCanvasTiles ?? []) {
      if (tile.kind === "tools") {
        const twt = tile.worktreeId ?? activeWorktreeId;
        if (worktrees.some((w) => w.id === twt)) push(`tools:${twt}`);
      } else if (tile.sessionId && sessions.some((s) => s.id === tile.sessionId)) {
        push(`${tile.kind}:${tile.sessionId}`);
      }
    }
    return keys;
  }, [
    activeWorktreeId,
    isDirectSession,
    worktreeAgentSessions,
    worktreeTerminalSessions,
    activeScratchCanvasTiles,
    paneLayoutMode,
    sessions,
    worktrees,
  ]);
  // Whether ToolPanel instances rendered via this pane-key registry are
  // CURRENTLY live inside a workspace-canvas tile (either the classic
  // per-worktree canvas, or the detached /workspaces/:id view — both use
  // this same `renderPane`) rather than the classic docked tool
  // panel — see `ToolPanel`'s `hidePanelControls` prop. The project workspace has no canvas.
  // Desktop base views have no canvas whatever `layoutMode` says.
  const inWorkspaceCanvas = isWorkspaceView || (!isProjectView && !desktopBase && paneLayoutMode === "workspace");
  const renderPane = useCallback(
    (key: PaneKey): ReactNode => {
      if (key.startsWith("agent:")) {
        const id = key.slice("agent:".length);
        const paneSession = sessions.find((s) => s.id === id);
        // D20 — resolve the branch from the SESSION's own worktree, not the
        // route's `activeWorktreeId`: `renderPane` also serves
        // a detached workspace doc's cross-worktree pane set (see
        // `detachedWorkspacePaneKeys` below), so a pane's session can belong
        // to a different worktree than whatever is "active".
        const paneBranch = paneSession?.worktreeId
          ? worktrees.find((w) => w.id === paneSession.worktreeId)?.branch ?? null
          : null;
        // A direct agent has no worktree, so both are null (it can never show a PR).
        // BLOCKING-2 — resolve the PR from the pane SESSION's own worktree
        // (its `isMain` session), not `paneSession.pr` directly: the daemon
        // only ever writes `pr` to a worktree's `isMain` session, so a
        // sibling agent's pane would otherwise never show the branch's PR.
        const panePr = paneSession?.worktreeId
          ? worktreePrStatus(
              sessions.filter((s) => s.worktreeId === paneSession.worktreeId),
              paneBranch ?? "",
            )
          : null;
        return (
          <AgentPaneSlot
            api={api}
            sessionId={id}
            session={paneSession}
            branch={paneBranch}
            pr={panePr}
            canvasMode={inWorkspaceCanvas || (mapOpen ? key !== mapSelectedKey : !!desktopBase && key !== focusedPaneKey)}
            obscured={mapOpen && key !== mapSelectedKey}
          />
        );
      }
      if (key.startsWith("terminal:")) {
        const id = key.slice("terminal:".length);
        // A plain terminal tile must never steal focus in canvas mode either
        // — same reasoning as AgentPaneSlot's `focusOnMount={!canvasMode}`
        // just above (59d44a7 added that for agent panes but missed this
        // sibling path, since a plain terminal session renders TerminalPane
        // directly rather than through AgentPaneSlot).
        return (
          <TerminalPane
            api={api}
            sessionId={id}
            session={sessions.find((s) => s.id === id)}
            focusOnMount={!inWorkspaceCanvas && (mapOpen ? false : !desktopBase || key === focusedPaneKey)}
            themed={false}
          />
        );
      }
      const wtId = key.slice("tools:".length);
      if (projects.some((p) => p.id === wtId) || wtId === projectId) {
        return <ToolPanel api={api} worktreeId={wtId} scope="project" onOpenQuickOpen={() => setQuickOpen(true)} />;
      }
      if (isVibeContext(wtId)) {
        return <ToolPanel api={api} worktreeId={wtId} scope="vibe" />;
      }
      const onCloseToolsTile = inWorkspaceCanvas
        ? () => {
            const store = useWorkspaceStore.getState();
            let canvas;
            if (isWorkspaceView && viewedWorkspace) {
              canvas = store.workspaceDocs[viewedWorkspace.id] ?? null;
            } else if (wtId) {
              canvas = store.layoutByWorktree[wtId]?.scratchCanvas ?? null;
            }
            if (!canvas) return;
            const existing = canvas.tiles.find(
              (t: { kind: string; worktreeId?: string }) =>
                t.kind === "tools" && (t.worktreeId ?? wtId) === wtId,
            );
            if (!existing) return;
            const next = removeTileFromCanvas(canvas, existing.id);
            if (isWorkspaceView && viewedWorkspace) {
              store.updateWorkspaceDoc(viewedWorkspace.id, next);
            } else if (wtId) {
              store.updateScratchCanvas(wtId, next);
            }
          }
        : undefined;
      return (
        <ToolPanel
          api={api}
          worktreeId={wtId}
          baseBranch={worktrees.find((w) => w.id === wtId)?.baseBranch}
          branch={worktrees.find((w) => w.id === wtId)?.branch}
          hidePanelControls={inWorkspaceCanvas}
          onOpenQuickOpen={() => setQuickOpen(true)}
          onClose={onCloseToolsTile}
        />
      );
    },
    [sessions, worktrees, projects, projectId, inWorkspaceCanvas, isWorkspaceView, viewedWorkspace, desktopBase, focusedPaneKey, mapOpen, mapSelectedKey],
  );

  // Detached workspace view (Phase 3c): the viewed doc's own pane set, derived
  // straight from its tiles, WITHOUT requiring an `activeWorktreeId` (there
  // isn't one — this route has no owning worktree; a worktree's own classic
  // canvas placement is always its own scratch canvas, never a saved doc —
  // see WorkspaceCanvas.tsx's module doc). Drawn by `renderPane`, which
  // is generic over the `agent:`/`terminal:`/`tools:` key prefixes.
  const detachedWorkspacePaneKeys = useMemo<PaneKey[]>(() => {
    if (!viewedWorkspace) return [];
    const keys: PaneKey[] = [];
    const seen = new Set<string>();
    const push = (k: PaneKey) => {
      if (seen.has(k)) return;
      seen.add(k);
      keys.push(k);
    };
    for (const tile of viewedWorkspace.tiles) {
      if (tile.kind === "tools") {
        const twt = tile.worktreeId ?? viewedWorkspace.contextKey;
        if (worktrees.some((w) => w.id === twt)) push(`tools:${twt}`);
      } else if (tile.sessionId && sessions.some((s) => s.id === tile.sessionId)) {
        push(`${tile.kind}:${tile.sessionId}`);
      }
    }
    return keys;
  }, [viewedWorkspace, sessions, worktrees]);
  const detachedWorkspaceCanvas = viewedWorkspace ? (
    <WorkspaceCanvas
      worktreeId={viewedWorkspace.contextKey}
      agentSessions={contextKeyAgentSessions}
      terminalSessions={contextKeyTerminalSessions}
      hasTools
      toolPanelVisible
      terminalDockVisible
      allSessions={sessions}
      worktrees={worktrees}
      projects={projects}
      detachedWorkspaceId={viewedWorkspace.id}
      canvasToolbarVisible
    />
  ) : null;

  const agentPane = (
    <div className="pane-stack">
      <TabsStrip api={api} worktreeId={activeWorktreeId} kind="agent" />
      {/* The live AgentPaneSlot is portaled in via <PaneOutlet> from the
          shared PaneHostLayer above — never rendered directly here — so it
          stays mounted across a classic <-> workspace layoutMode toggle. */}
      {activeSessionId ? (
        activeSessionIsDrafting ? (
          <DraftComposer
            key={activeSessionId}
            api={api}
            draftSessionId={activeSessionId}
            onStarted={(result) => {
              useWorkspaceStore.setState({ activeSessionId: null });
              handleAgentCreated(result);
            }}
            onDiscard={async () => {
              try {
                await api.terminateSession(activeSessionId);
              } catch {
                /* ignore */
              }
              useWorkspaceStore.setState({ activeSessionId: null });
            }}
          />
        ) : (
          <PaneOutlet paneKey={`agent:${activeSessionId}`} />
        )
      ) : (
        <div className="empty-state">No agent session</div>
      )}
    </div>
  );

  const terminalDock = (
    <div className="pane-stack">
      <TabsStrip api={api} worktreeId={activeWorktreeId} kind="terminal" />
      {activeTerminalSessionId ? (
        <PaneOutlet paneKey={`terminal:${activeTerminalSessionId}`} />
      ) : (
        <div className="empty-state">No terminal session</div>
      )}
    </div>
  );

  const worktreeToolPanel = activeWorktreeId ? (
    <PaneOutlet paneKey={`tools:${activeWorktreeId}`} />
  ) : (
    <ToolPanel api={api} worktreeId={null} />
  );

  const workspaceCanvas =
    activeWorktreeId && !isDirectSession ? (
      <WorkspaceCanvas
        worktreeId={activeWorktreeId}
        agentSessions={worktreeAgentSessions}
        terminalSessions={worktreeTerminalSessions}
        hasTools
        // Canvas mode: every pane is its own tile, so the classic docked
        // panel's visibility flags no longer mean "hide this region" — they'd
        // just blank a tile's content with nothing left to un-hide it from
        // (the TopBar buttons that used to control these are now disabled/
        // repurposed for canvas mode, see TopBar.tsx). Force both true, same
        // as the detached workspace-view canvas above.
        toolPanelVisible
        terminalDockVisible
        allSessions={sessions}
        worktrees={worktrees}
        projects={projects}
        canvasToolbarVisible={canvasToolbarVisible}
      />
    ) : null;

  // Project workspace (Decision 2): the project's own pane set — one
  // `agent:<id>` per OPEN direct-agent tab (that still exists — a session
  // terminated elsewhere must not leave a stale pane key), one
  // `terminal:<id>` per project terminal, plus one shared `tools:<projectId>`.
  const projectPaneKeys = useMemo<PaneKey[]>(() => {
    if (!isProjectView || !projectId) return [];
    const keys: PaneKey[] = [];
    const seen = new Set<string>();
    const push = (k: PaneKey) => {
      if (seen.has(k)) return;
      seen.add(k);
      keys.push(k);
    };
    for (const id of projectTabIds(projectId, sessions)) {
      // Item 3 Fix D — a drafting session renders via the `DraftComposer`
      // branch below, not the offscreen pane-host mechanism; leaving it out
      // of `projectPaneKeys` stops an `AgentPaneSlot` from mounting for it.
      const s = sessions.find((sess) => sess.id === id);
      if (s && s.state !== "drafting") push(`agent:${id}`);
    }
    for (const s of sessions) {
      if (s.type === "terminal" && s.projectId === projectId && s.worktreeId === null) push(`terminal:${s.id}`);
    }
    push(`tools:${projectId}`);
    return keys;
  }, [isProjectView, projectId, sessions]);

  const isPhoneSpace = !!spaceId && isMobile;
  const rawPaneKeys = useMemo<PaneKey[]>(() => {
    if (isWorkspaceView) return detachedWorkspacePaneKeys;
    if (desktopBase && baseView) return basePaneKeys(baseView, sessions, toolsCtx, peek);
    if (isPhoneSpace) return [];
    if (isProjectView) return projectPaneKeys;
    return worktreePaneKeys;
  }, [
    isWorkspaceView,
    detachedWorkspacePaneKeys,
    desktopBase,
    baseView,
    sessions,
    toolsCtx,
    peek,
    isPhoneSpace,
    isProjectView,
    projectPaneKeys,
    worktreePaneKeys,
  ]);

  const paneKeys = useMemo(
    () =>
      mergeMapPaneKeys(rawPaneKeys, {
        mapOpen,
        selectedAgentId: resolvedMapAgentId,
        heldPanes,
        sessions,
      }),
    [rawPaneKeys, mapOpen, resolvedMapAgentId, heldPanes, sessions],
  );

  // The ONE host layer, for every page kind. Both `Layout` returns keep it at the same child index.
  const paneHostLayer = (
    <PaneHostLayer
      paneKeys={paneKeys}
      renderPane={renderPane}
      // Panes no longer remount on a tab switch, so their focus-on-mount has to be asked for. Canvas tiles never take it.
      refocusOnShow={
        mapOpen
          ? (key) => key === mapSelectedKey
          : desktopBase
            ? (key) => key === focusedPaneKey
            : !inWorkspaceCanvas
      }
    />
  );

  // Project workspace pane: the project-scoped agent TabsStrip (which itself
  // renders a real, pinned, non-closeable "Overview" tab first — PRD R1 /
  // Resolved design question #3) plus this pane's content, which mirrors
  // whichever tab is active: the ProjectHomeTab when the pinned Overview tab is
  // active (activeSessionId === null) or the matching `agent:<id>` pane
  // otherwise (Decision 7 — routed through agentPane/toolPanel/terminalDock/
  // paneHostLayer, never dashboardPane, so the shared tools pane and the
  // terminal dock stay at stable tree positions across every switch).
  const projectAgentPane = isProjectView && projectId ? (
    <div className="pane-stack">
      <TabsStrip api={api} worktreeId={projectId} kind="agent" scope="project" />
      {activeSessionId ? (
        activeSessionIsDrafting ? (
          // Item 3 Fix C — mirrors the worktree pane's drafting branch above
          // (`:653-670`), so a draft opened via the project-scope "+" (or
          // ProjectHomeTab's "New direct agent") renders its composer instead
          // of a broken `PaneOutlet` pointed at a session with no live pane.
          <DraftComposer
            key={activeSessionId}
            api={api}
            draftSessionId={activeSessionId}
            onStarted={(result) => {
              // Unlike the worktree branch, do NOT null `activeSessionId`
              // first — a "tab" draft start promotes the SAME session id in
              // place, so `handleAgentCreated` navigates to
              // `/project/:pid/:id` (a no-op on the current URL); nulling it
              // first would bounce the URL through `/project/:pid` first.
              handleAgentCreated(result);
            }}
            onDiscard={async () => {
              try {
                await api.terminateSession(activeSessionId);
              } catch {
                /* ignore */
              }
              // The `session:deleted` handler re-selects a neighbor.
            }}
          />
        ) : (
          <PaneOutlet paneKey={`agent:${activeSessionId}`} />
        )
      ) : (
        (() => {
          const project = projects.find((p) => p.id === projectId);
          if (!project) return <div className="empty-state">Project not found</div>;
          if (base?.kind === "project" && base.dir) return <BaseDashboard api={api} base={base} />;
          return (
            <ProjectHomeTab
              key={project.id}
              api={api}
              project={project}
              sessions={sessions}
              worktrees={worktrees.filter((w) => w.projectId === projectId)}
            />
          );
        })()
      )}
    </div>
  ) : null;
  const projectToolPanel = isProjectView && projectId ? (
    <PaneOutlet paneKey={`tools:${projectId}`} />
  ) : null;
  const projectTerminalDock = isProjectView && projectId ? (
    <div className="pane-stack">
      <TabsStrip api={api} worktreeId={projectId} kind="terminal" scope="project" />
      {activeTerminalSessionId ? (
        <PaneOutlet paneKey={`terminal:${activeTerminalSessionId}`} />
      ) : (
        <TerminalPane api={api} sessionId={null} themed={false} />
      )}
    </div>
  ) : null;

  // Title of the pages drawn with the dashboard bar (default "Dashboard").
  const vibeName = useVibesStore((s) => s.vibes.find((v) => v.id === vibeId)?.name);
  const spaceName = useSpacesStore((s) => s.spaces.find((sp) => sp.id === spaceId)?.name);
  const placeName = vibeId ? (vibeName ?? "Vibe") : spaceId ? (spaceName ?? "Space") : undefined;
  const pageTitle = isDraft
    ? subagentParentId
      ? "New subagent"
      : "New agent"
    : isVibeList
      ? "Vibes"
      : (vibeId || spaceId) && isMobile
        ? placeName
        : undefined;

  // Compute layout mode for TopBar
  const layoutMode = isSettings
    ? "settings"
    : isDashboard || isDraft || isDirectSession || isVibeList || (vibeId && isMobile) || (spaceId && isMobile)
      ? "dashboard"
      : isProjectView
        ? "project-workspace"
        : isWorkspaceView
          ? "workspace-view"
          : "workspace";

  // A desktop draft page with a breadcrumb has no top bar of its own: the breadcrumb is the top row, like an agent's.
  const draftWhere = useServerStore((s) => {
    const id = subagentParentId ?? draftSessionId;
    return isDraft && id ? s.sessions.find((x) => x.id === id) : undefined;
  });
  // Not loaded yet (or just discarded) counts as placed, so the old top bar doesn't flash in and out.
  const draftTopRow =
    !isMobile &&
    isDraft &&
    !!(subagentParentId ?? draftSessionId) &&
    (!!subagentParentId || !draftWhere || !!draftWhere.projectId || !!draftWhere.worktreeId);
  // The sidebar header names this draft's place, never the last project that happened to be active.
  const draftPlaceName = draftTopRow
    ? (projects.find((p) => p.id === draftWhere?.projectId)?.name ??
      (subagentParentId ? "New subagent" : "New agent"))
    : undefined;
  const isClassicLayout = draftTopRow || (!isMobile && (layoutMode === "workspace" || layoutMode === "project-workspace"));
  // On the macOS Tauri shell the classic-layout sidebar header sits under the
  // traffic lights (70px inset), so the collapsed rail must be wide enough to
  // still show the toggle to their right (78 + 28 button + 8 padding).
  const isMacTauri = typeof document !== "undefined" && document.body?.dataset.tauriOs === "macos";
  const collapsedPx = isMacTauri && isClassicLayout ? 114 : 52;
  // The stored width is the panel's; the column also holds the always-visible rail.
  const leftColumnPx = isMobile ? 280 : leftSidebarCollapsed ? collapsedPx : leftSidebarWidthPx + SIDEBAR_RAIL_W;
  // One Quick Open for the whole route, searching the files of whatever is on screen.
  // A phone's Vibe is full-width, but its files view has open files to jump in.
  const phoneVibeFiles = isMobile && searchParams.get("browse") === "files" ? vibeId : null;
  const quickOpenContext = desktopBase ? toolsCtx : isProjectView ? projectId : (phoneVibeFiles ?? (isFullWidthPane || isWorkspaceView ? null : activeWorktreeId));
  const hasTools = !desktopBase || toolsCtx !== null;
  const focusedSession = isSessionTab(focusedTab) ? (sessions.find((s) => s.id === focusedTab.sessionId) ?? null) : null;


  return (
    <PaneOutletProvider>
    <div className="workspace-route">
      <QuickOpen
        api={api}
        worktreeId={quickOpenContext}
        scope={
          quickOpenContext && isVibeContext(quickOpenContext)
            ? "vibe"
            : projects.some((p) => p.id === quickOpenContext)
              ? "project"
              : "worktree"
        }
        base={desktopBase}
        open={quickOpen !== null}
        initialQuery={quickOpen ?? ""}
        onClose={() => setQuickOpen(false)}
        onNavigate={goTo}
      />
      <KeyboardShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <AppDialogs api={api} />
      <AppDndProvider>
      <Layout
        isClassicLayout={isClassicLayout}
        actionsGroup={
          isClassicLayout ? (
            <TopBar
              variant="floating"
              layoutMode={layoutMode}
              projects={projects}
              viewedWorkspaceName={viewedWorkspace?.name}
              dashboardTitle={pageTitle}
              placeName={placeName}
              hasTools={hasTools}
              isMobile={isMobile}
              onToggleLeftSidebar={() => {
                if (isMobile) setMobileSidebarOpen(!mobileSidebarOpen);
                else toggleLeftSidebarCollapsed();
              }}
              leftSidebarCollapsed={leftSidebarCollapsed}
              mobileSidebarOpen={mobileSidebarOpen}
              onOpenQuickOpen={() => setQuickOpen(true)}
              onOpenShortcuts={() => setShortcutsOpen(true)}
              toolsToggleCount={toolsToggleCount}
            />
          ) : undefined
        }
        topBar={
          !isClassicLayout ? (
            <TopBar
              layoutMode={layoutMode}
              projects={projects}
              viewedWorkspaceName={viewedWorkspace?.name}
              dashboardTitle={pageTitle}
              placeName={placeName}
              hasTools={hasTools}
              isMobile={isMobile}
              onToggleLeftSidebar={() => {
                if (isMobile) setMobileSidebarOpen(!mobileSidebarOpen);
                else toggleLeftSidebarCollapsed();
              }}
              leftSidebarCollapsed={leftSidebarCollapsed}
              mobileSidebarOpen={mobileSidebarOpen}
              onOpenQuickOpen={() => setQuickOpen(true)}
              onOpenShortcuts={() => setShortcutsOpen(true)}
              settingsSectionLabel={isMobile ? settingsSectionLabel : undefined}
              onSettingsBack={isMobile && settingsSectionId ? () => navigate("/settings", { replace: true }) : undefined}
              toolsToggleCount={toolsToggleCount}
            />
          ) : undefined
        }
        globalStatusBar={
          <GlobalStatusBar
            api={api}
            projects={projects}
            worktrees={worktrees}
            base={base}
            focused={focusedSession}
            vibeList={isVibeList}
          />
        }
        leftSidebar={
          <LeftSidebar
            api={api}
            collapsed={!isMobile && leftSidebarCollapsed}
            isMobile={isMobile}
            header={
              isClassicLayout ? (
                <TopBar
                  variant="sidebar-header"
                  layoutMode={draftTopRow ? "workspace" : layoutMode}
                  projects={projects}
                  viewedWorkspaceName={viewedWorkspace?.name}
                  dashboardTitle={pageTitle}
                  placeName={draftPlaceName ?? placeName}
                  isMobile={isMobile}
                  onToggleLeftSidebar={() => {
                    if (isMobile) setMobileSidebarOpen(!mobileSidebarOpen);
                    else toggleLeftSidebarCollapsed();
                  }}
                  leftSidebarCollapsed={leftSidebarCollapsed}
                  mobileSidebarOpen={mobileSidebarOpen}
                  onOpenQuickOpen={() => setQuickOpen(true)}
                />
              ) : undefined
            }
            onWorktreeSelected={(wtId) => {
              if (isMobile) setMobileSidebarOpen(false);
              const elsewhere = isDashboard || isSettings || isDirectSession || isWorkspaceView || isDraft || isProjectView;
              const otherBase = !!base && !(base.kind === "worktree" && base.id === wtId);
              if (elsewhere || isVibeList || otherBase) navigate(`/worktree/${wtId}`);
            }}
          />
        }
        dashboardPane={
          isDashboard ? (
            <DashboardPanel api={api} />
          ) : isSettings ? (
            <SettingsPanel api={api} />
          ) : isVibeList ? (
            <VibesPage api={api} />
          ) : vibeId && isMobile ? (
            <VibePage api={api} vibeId={vibeId} {...(baseSessionId ? { sessionId: baseSessionId } : {})} />
          ) : spaceId && isMobile ? (
            <SpaceDashboard api={api} spaceId={spaceId} />
          ) : isDraft ? (
            // Full-pane DraftComposer for /draft/* routes — rendered directly
            // (not via the pane portal system): a draft is a config form with
            // no live agent stream, so portaling it adds complexity with zero
            // benefit (Decision 4).
            <DraftComposer
              key={subagentParentId ? `subagent:${subagentParentId}` : (draftSessionId ?? `new:${location.key}`)}
              api={api}
              draftSessionId={draftSessionId}
              {...(subagentParentId ? { target: { kind: "subagent" as const, parentSessionId: subagentParentId } } : {})}
              onStarted={(result) => {
                if (subagentParentId && result.sessionId) {
                  const parent = useServerStore.getState().sessions.find((x) => x.id === subagentParentId);
                  const created = useServerStore.getState().sessions.find((x) => x.id === result.sessionId);
                  if (created && parent) {
                    showToast(`Started ${sessionLabel(created)} under ${sessionLabel(parent)}.`);
                  }
                  openAgent(result.sessionId);
                  return;
                }
                handleAgentCreated(result);
              }}
              onDiscard={async () => {
                if (subagentParentId) {
                  openAgent(subagentParentId);
                  return;
                }
                // Read before terminating: the record is what says where it came from.
                const home = draftHomePath(useServerStore.getState().sessions.find((s) => s.id === draftSessionId));
                if (draftSessionId) {
                  try {
                    await api.terminateSession(draftSessionId);
                  } catch {
                    /* ignore */
                  }
                }
                navigate(home, { replace: true });
              }}
            />
          ) : isWorkspaceView ? (
            // Rendered via the `dashboardPane` slot (full-bleed, no classic
            // agent/tools/terminal three-pane machinery) since this view has
            // no single owning worktree to key that machinery's persisted
            // sizes/visibility off of — see Layout.tsx's dashboard branch.
            (detachedWorkspaceCanvas ?? <div className="workspace-canvas workspace-canvas--loading" />)
          ) : isDirectSession ? (
            // Transient only: `/session/:id` is a pure redirect to the project
            // workspace (R4 / 4.9), so this placeholder renders for at most a
            // tick before the redirect effect navigates away.
            <div className="empty-state">Redirecting…</div>
          ) : undefined
        }
        leftColumnPx={leftColumnPx}
        leftSidebarCollapsed={leftSidebarCollapsed}
        onOverlaySidebarClose={() => setSidebarNarrowFolded(true)}
        onLeftSidebarResize={(px) => setLeftSidebarWidthPx(px - SIDEBAR_RAIL_W)}
        isMobile={isMobile}
        mobileSidebarOpen={mobileSidebarOpen}
        onMobileSidebarClose={() => setMobileSidebarOpen(false)}
        mapOpen={mapOpen}
        mapShown={!!mapBase}
        mapLayer={
          <>
            {mapBase ? <LazyMapLayer api={api} base={mapBase} isMobile={isMobile} leaving={mapLeaving} /> : null}
            {flyLayer}
          </>
        }
        {...(isWorkspaceView
          ? // Detached workspace view: rendered via `dashboardPane` above, which
            // doesn't read agentPane/toolPanel/terminalDock/workspaceCanvas at
            // all (Layout.tsx returns early once `dashboardPane` is set) — the
            // only prop that branch still needs from here is `paneHostLayer`,
            // so the viewed doc's tiles have somewhere to portal their live
            // panes into.
            { paneHostLayer }
          : isFullWidthPane
            ? isPhoneSpace
              ? { paneHostLayer }
              : {}
            : desktopBase
              ? {
                  agentPane: (
                    <BaseWorkspace
                      key={baseKey(desktopBase)}
                      api={api}
                      base={desktopBase}
                      peek={peek}
                      onAgentCreated={handleAgentCreated}
                    />
                  ),
                  toolPanel: toolsCtx ? (
                    <PaneOutlet paneKey={`tools:${toolsCtx}`} />
                  ) : (
                    <ToolPanel api={api} worktreeId={null} />
                  ),
                  // The terminal is one of the splits.
                  terminalDock: null,
                  paneHostLayer,
                }
              : isProjectView
              ? {
                  // Project workspace (Decision 7): routed through the classic
                  // agentPane/toolPanel/terminalDock/paneHostLayer machinery —
                  // never dashboardPane — so the shared `tools:<projectId>`
                  // pane and the terminal dock's TerminalPane stay at stable
                  // tree positions across every Project↔agent tab switch.
                  agentPane: projectAgentPane,
                  toolPanel: projectToolPanel,
                  terminalDock: projectTerminalDock,
                  paneHostLayer,
                }
              : {
                  agentPane,
                  toolPanel: worktreeToolPanel,
                  terminalDock,
                  workspaceCanvas,
                  paneHostLayer,
                })}
      />
      </AppDndProvider>
      <UpdateLayer api={api} />
      <DeviceSurface api={api} />
      <DeviceStopConfirm api={api} />
      <DeviceDialogs api={api} />
    </div>
    </PaneOutletProvider>
  );
}
