import { useDemoEnv } from "../../context/DemoEnv";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelHandle } from "react-resizable-panels";
import { useLayout } from "@/hooks/useLayout";
import { useMapToolsInset } from "@/components/map/useMapToolsInset";
import { holdViewport } from "@/components/map/motion/viewportHold";
import { useWorktreeFocusHint } from "@/hooks/useWorktreeFocusHint";
import { PaneFullscreenChrome, type PaneFullscreenPlacement } from "@/components/layout/PaneFullscreenChrome";
import { useWorkspaceStore, DEFAULT_WORKTREE_LAYOUT, effectiveToolTab, LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, contextKey } from "@/hooks/useStore";
import { ToolsRailColumn } from "@/components/layout/ToolsRailColumn";
import { useToolsPaneMachine, useToolsSlide } from "@/components/layout/useToolsSlide";
import { toolsHasContent, toolsListOpen } from "@/lib/toolsPaneView";
import { TopActionsProvider, createTopActionsStore } from "@/context/TopActionsContext";
import { TopActionsOwner } from "@/components/layout/TopActionsSlot";
import type { GroupZone } from "@/context/TopActionsContext";
import { ToolsFitContext, type ToolsFitValue } from "@/context/ToolsFitContext";
import { BackgroundMount } from "@/components/background/BackgroundMount";
import { ReconnectOverlay, useReconnecting } from "@/components/layout/OfflineOverlay";
import { SIDEBAR_RAIL_W } from "@/lib/layoutSizes";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import "@/styles/narrow.css";

interface LayoutProps {
  topBar?: ReactNode;
  /** Connection dot / toggle group; rendered once via `TopActionsOwner` (classic desktop only). */
  actionsGroup?: ReactNode;
  /** Whether this is classic per-worktree layout (no shared full-width top bar) */
  isClassicLayout?: boolean;
  /** Bottom region — global status bar. Passed as a node (not rendered here)
   *  so the generic Layout stays unaware of api/projects/worktrees. */
  globalStatusBar?: ReactNode;
  leftSidebar: ReactNode;
  /** When set, main area is this single pane (dashboard) instead of the IDE regions. */
  dashboardPane?: ReactNode;
  /** Center region — agent sessions. Required when `dashboardPane` is omitted. */
  agentPane?: ReactNode;
  /** Right region — tool panel (Files/Preview/Browser/Emulator/Artifacts).
   *  Pass `null` when the region is unavailable (e.g. direct sessions are
   *  terminal-only): the split is skipped regardless of stored visibility. */
  toolPanel?: ReactNode;
  /** Bottom region — terminal dock. Pass `null` when unavailable. */
  terminalDock?: ReactNode;
  /** Tiled/free-form workspace canvas — rendered instead of the classic agent/tools/
   *  terminal split when the active worktree's `layoutMode` is "workspace". */
  workspaceCanvas?: ReactNode;
  /** Every live agent/terminal/tools pane for the active context, permanently mounted
   *  once regardless of classic vs. workspace mode — see PaneHostLayer.tsx. Rendered
   *  unconditionally as an always-mounted sibling, never inside a conditional branch. */
  paneHostLayer?: ReactNode;
  /** Map overlay rendered inside the main column over the inert Tabs subtree. */
  mapLayer?: ReactNode;
  /** Whether the Map view is currently open. */
  mapOpen?: boolean;
  /** A map is on screen: open, or still on its way out. */
  mapShown?: boolean;
  leftColumnPx: number;
  /** Whether the desktop sidebar is collapsed to its icon rail (hides the drag handle). */
  leftSidebarCollapsed?: boolean;
  /** Closes the narrow-window overlaid sidebar when clicking outside it. */
  onOverlaySidebarClose?: () => void;
  /** Commits a new desktop sidebar width (px) once a drag ends. Omit to disable dragging. */
  onLeftSidebarResize?: (px: number) => void;
  isMobile: boolean;
  mobileSidebarOpen: boolean;
  onMobileSidebarClose: () => void;
}

export function Layout({
  topBar,
  actionsGroup,
  isClassicLayout = false,
  globalStatusBar,
  leftSidebar,
  dashboardPane,
  agentPane,
  toolPanel,
  terminalDock,
  workspaceCanvas,
  paneHostLayer,
  mapLayer,
  mapOpen = false,
  mapShown = mapOpen,
  leftColumnPx,
  leftSidebarCollapsed,
  onOverlaySidebarClose,
  onLeftSidebarResize,
  isMobile,
  mobileSidebarOpen,
  onMobileSidebarClose,
}: LayoutProps) {
  const env = useDemoEnv();
  const {
    toolPanelVisible,
    terminalDockVisible,
    toolSplitOrientation,
    toolSplitOrientationUserSet,
    toolPanelTab,
    // ⚠️ `layoutMode` here is the per-worktree pane-arrangement mode
    // ("classic" | "workspace") from useLayout()/WorktreeLayout — unrelated to
    // TopBar's page-routing `layoutMode` prop. Alias it to avoid collisions.
    layoutMode: paneLayoutMode,
  } = useLayout();

  // On mobile, default to vertical (tools above, chat below) unless the user
  // has explicitly toggled the orientation themselves.
  const effectiveOrientation =
    !toolSplitOrientationUserSet && isMobile ? "vertical" : toolSplitOrientation;

  // Registry of actions hosts (TopActionsContext). Created once and handed to BOTH returns'
  // providers so `div.app-shell` keeps its tree position across dashboard <-> worktree
  // navigation (the sidebar must not remount). The context value is this stable store.
  const [topActionsStore] = useState(createTopActionsStore);

  // Live width while dragging the sidebar's right-edge handle; null when not dragging.
  // Kept local (not round-tripped through the store) so drag motion is jank-free —
  // the store (and its localStorage write) is only updated once, on mouseup.
  const [dragWidth, setDragWidth] = useState<number | null>(null);

  function startSidebarResize(e: React.PointerEvent) {
    if (!onLeftSidebarResize) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = leftColumnPx;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    if (!env.demo) {
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);

    function clamp(px: number) {
      // Column widths: the panel's bounds plus the always-visible rail.
      return Math.min(LEFT_SIDEBAR_MAX_WIDTH + SIDEBAR_RAIL_W, Math.max(LEFT_SIDEBAR_MIN_WIDTH + SIDEBAR_RAIL_W, px));
    }
    function onMove(ev: PointerEvent) {
      setDragWidth(clamp(startWidth + (ev.clientX - startX)));
    }
    function onUp(ev: PointerEvent) {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (!env.demo) {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    }
      onLeftSidebarResize?.(clamp(startWidth + (ev.clientX - startX)));
      setDragWidth(null);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  // Must be called unconditionally — before any early returns — to satisfy Rules of Hooks.
  // Tells the daemon which worktree just became the opened one (PR/diffstat
  // pollers refresh it sooner). Mount-only: no feature logic lives here.
  useWorktreeFocusHint();
  const reconnecting = useReconnecting();
  const paneFullscreen = useWorkspaceStore((s) => s.workspacePaneFullscreen);
  const setPaneFullscreen = useWorkspaceStore((s) => s.setWorkspacePaneFullscreen);
  // Collapse/expand/re-orient animation is ONLY for an explicit toggle action
  // (toggleToolPanel / toggleTerminalDock / toggleToolSplitOrientation raise
  // this hint for ~300ms). Deliberately NOT derived from `toolsInSplit`/
  // `effectiveOrientation`/`dockInSplit` changing: a worktree switch flips
  // those same values whenever the destination's persisted layout differs,
  // and must snap instantly — see `layoutTransitionHint` in useStore.ts.
  const layoutHint = useWorkspaceStore((s) => s.layoutTransitionHint);
  const animateSplit = layoutHint === "split";

  // `null` slots mean the region is unavailable in this mode (direct sessions
  // are terminal-only) — treat them as hidden no matter what the persisted
  // per-worktree layout says (activeWorktreeId is null there, so the DEFAULT
  // layout would otherwise apply).
  const hasToolPanel = toolPanel != null;
  const hasTerminalDock = terminalDock != null;
  const showToolPanel = toolPanelVisible && hasToolPanel;
  const showTerminalDock = terminalDockVisible && hasTerminalDock;

  // Drop a stale fullscreen if the region it targets is no longer visible.
  useEffect(() => {
    if (paneFullscreen === "tools" && !showToolPanel) setPaneFullscreen(null);
    if (paneFullscreen === "terminal" && !showTerminalDock) setPaneFullscreen(null);
  }, [paneFullscreen, showToolPanel, showTerminalDock, setPaneFullscreen]);

  // toolsInSplit / toolsPanelRef / its effect must all be before any early return
  // to satisfy Rules of Hooks — the hook count must be identical on every render
  // regardless of which branch (dashboard vs. agent view) is taken.
  const toolsInSplit = showToolPanel && paneFullscreen !== "tools";
  const toolsPanelRef = useRef<ImperativePanelHandle>(null);
  // Tools pane machine (M12, `toolsPaneMachine.ts`): what the window's tools pane shows (the same store rule its
  // ToolPanel renders), so the change and what it animates are decided in this one render. A toggled close keeps the
  // pane (its fit, rail and chip zone) until its slide has reached zero (`holdPane`); `toolsShown` is that state.
  const toolsCtx = useWorkspaceStore(contextKey);
  const toolsCtxKey = toolsCtx ?? "__none__";
  const toolsList = useWorkspaceStore((s) => toolsListOpen(s, toolsCtxKey, toolPanelTab));
  const toolsContent = useWorkspaceStore((s) => toolsHasContent(s, toolsCtxKey, toolPanelTab));
  const toolsDock = useWorkspaceStore((s) =>
    (s.layoutByWorktree[toolsCtxKey] ?? DEFAULT_WORKTREE_LAYOUT).masterDetailVertical ? "stacked" : "side",
  );
  const toolsPane = useToolsPaneMachine(
    {
      open: showToolPanel,
      list: toolsList,
      content: toolsContent,
      dock: toolsDock,
      key: `${toolsCtx}|${effectiveToolTab(toolPanelTab)}`,
      frame: `${effectiveOrientation}|${isMobile}|${paneFullscreen === "tools"}|${paneLayoutMode}|${dashboardPane == null}`,
    },
    layoutHint === "split" || layoutHint === "files" ? layoutHint : null,
  );
  const toolsClosing = toolsPane.motion.holdPane;
  const toolsShown = toolsInSplit || toolsClosing;
  // A phone browser without `moveBefore` (WebKit) reloads an iframe whose node moves, and closing the pane would
  // move the ToolPanel to the pane host's offscreen holder. There, once shown, it stays in its collapsed Panel.
  const keptToolsRef = useRef<string | null | undefined>(undefined); // undefined: never shown (a null context is a context)
  if (toolsShown) keptToolsRef.current = toolsCtx;
  const keepToolsMounted =
    isMobile && !showToolPanel && keptToolsRef.current === toolsCtx && !("moveBefore" in Element.prototype);
  const renderTools = toolsShown || keepToolsMounted;
  const toolsPanelStyle = !toolsShown && keepToolsMounted ? ({ visibility: "hidden" } as const) : undefined;
  const layoutRef = useRef<HTMLDivElement>(null);
  useMapToolsInset(layoutRef, mapShown);
  // Also re-applied when the top PanelGroup appears (dashboard -> regions return) or switches context (its
  // `autoSaveId`): a context with no saved layout mounts at the tools Panel's `defaultSize` (60), and when
  // `toolsInSplit` was already false before (e.g. on `/draft/*`, where no group exists) nothing else would collapse it.
  // The library can re-run its own layout pass AFTER that collapse (panel (re)registration recomputes the default
  // or autosaved layout; StrictMode's effect replay does it on every mount), seen as [0,100] -> [60,40] within a
  // millisecond: the chat then sat in the left 40% with an empty right side until a reload. So the tools Panel's
  // `onResize` is the guard: whenever the library gives it a size while the pane is closed, it is collapsed again
  // (in a microtask, not re-entrantly inside the library's callback loop, and flushed so the fix commits before
  // the next paint instead of a scheduled render a frame later). Collapsing (not a 0
  // `defaultSize`, cf. the dock below) keeps 60 as the size the first open restores.
  const topGroupKey = dashboardPane == null && hasToolPanel ? (toolsCtx ?? "__none__") : null;
  const toolsInSplitRef = useRef(toolsInSplit);
  useLayoutEffect(() => {
    toolsInSplitRef.current = toolsInSplit;
  }, [toolsInSplit]);
  // Opening always lands on a usable size: the size this orientation's pane had before it was collapsed (the
  // library's `expandToSizes`, persisted under the stable Panel id) or the default 60, never a stale collapsed one.
  const toolsSaveIdRef = useRef("");
  toolsSaveIdRef.current = `vs-ide-top-${topGroupKey ?? "__none__"}-${effectiveOrientation}`;
  const openToolsPanel = useCallback(() => {
    const h = toolsPanelRef.current;
    if (!h || h.getSize() > 0) return;
    h.expand(savedToolsExpandSize(toolsSaveIdRef.current) ?? TOOLS_DEFAULT_SIZE);
  }, []);
  // The guard runs both ways. Closed: a size from the library is collapsed again. Open: a collapsed size (the
  // library reloads the new orientation's SAVED layout a commit after our expand on a split flip, and that layout
  // was saved while the pane was closed) is expanded again, unless the user is dragging the handle.
  const keepToolsClosed = useCallback(
    (size: number) => {
      if (toolsInSplitRef.current) {
        if (size > 0) return;
        queueMicrotask(() => {
          if (toolsInSplitRef.current && !document.querySelector(".resize-handle[data-resize-handle-active]")) {
            flushSync(() => openToolsPanel());
          }
        });
        return;
      }
      if (size <= 0) return;
      queueMicrotask(() => {
        if (!toolsInSplitRef.current) flushSync(() => toolsPanelRef.current?.collapse());
      });
    },
    [openToolsPanel],
  );
  useEffect(() => {
    if (toolsInSplit) openToolsPanel();
    else toolsPanelRef.current?.collapse();
  }, [toolsInSplit, effectiveOrientation, topGroupKey, openToolsPanel]);

  // Tools pane fit (ToolsFitContext): with nothing in its content column, the window's ToolPanel reports the pixels
  // it shows along the split axis and the tools Panel takes exactly that, as a STYLE override on top of the library's
  // layout. Never `resize()`: that would be autosaved over the user's split; dropping the override restores it as is.
  const canvasMode = paneLayoutMode === "workspace" && workspaceCanvas != null;
  const fitAxis =
    dashboardPane == null && toolsShown && !canvasMode ? (effectiveOrientation === "vertical" ? "h" : "w") : null;
  const [reportedFit, setReportedFit] = useState<number | null>(null);
  const toolsDispatch = toolsPane.dispatch;
  const onToolsDrag = useCallback(
    (on: boolean) => {
      // The map beside it waits for the drag to end before it re-measures.
      holdViewport("tools-drag", on);
      toolsDispatch({ type: on ? "DRAG_START" : "DRAG_END" });
    },
    [toolsDispatch],
  );
  const toolsFit = useMemo<ToolsFitValue>(
    () => ({ axis: fitAxis, report: setReportedFit, motion: toolsPane.motion, onDrag: onToolsDrag }),
    [fitAxis, toolsPane.motion, onToolsDrag],
  );
  const fitPx = fitAxis != null ? reportedFit : null;
  useToolsSlide(layoutRef, toolsPanelRef, openToolsPanel, toolsPane, {
    inSplit: toolsInSplit,
    fitPx,
    rail: showToolPanel && !isMobile && !canvasMode,
    map: mapShown,
    vertical: effectiveOrientation === "vertical",
  });

  // Terminal dock ↔ collapsed via the imperative ref, same reasoning as the
  // tools panel above: `topRow` (which holds the agent pane's live
  // TerminalPane) must stay at ONE stable React tree position regardless of
  // whether the dock is shown, or toggling the dock (⌘/Ctrl+Shift+Z, the
  // dock's close button) unmounts+remounts the agent pane's terminal — see
  // docs/agent-guide/workspace-layout.md "Terminal — never unmount TerminalPane during UI transitions".
  const dockInSplit = showTerminalDock;
  const dockPanelRef = useRef<ImperativePanelHandle>(null);
  useEffect(() => {
    if (dockInSplit) {
      dockPanelRef.current?.expand();
    } else {
      dockPanelRef.current?.collapse();
    }
  }, [dockInSplit]);

  // On mobile, always render the explicit top bar (classic = false) so the left
  // sidebar drawer toggle is accessible in all cases and panes don't overlap.
  const classic = isClassicLayout && !isMobile;

  const sidebarInner = (
    <div
      className="pane-left-inner"
      style={{
        height: "100%",
        overflow: "auto",
        // Lighter tone of the standard 3-tier hierarchy (sidebar, top bar,
        // bottom bar > secondary tree panels > main content) — see tokens.css.
        // `--wp-sidebar-bg` is only set while a wallpaper is on; unset keeps today's value.
        background: "var(--wp-sidebar-bg, var(--bg-sidebar))",
      }}
    >
      {leftSidebar}
    </div>
  );

  // A narrow window draws the opened panel over the main column instead of squeezing the panes (styles/narrow.css).
  const narrow = useMediaQuery("(max-width: 1099px)");
  const overlaySidebar = narrow && !isMobile && !leftSidebarCollapsed;

  const sidebarDesktop = (
    <div
      className="pane-left"
      data-dragging={dragWidth !== null || undefined}
      data-offline={reconnecting || undefined}
      data-overlay={overlaySidebar || undefined}
      style={{
        width: dragWidth ?? leftColumnPx,
        // Overlaid: the column still takes only the rail's width, so the main column does not resize.
        ...(overlaySidebar ? { marginRight: SIDEBAR_RAIL_W - (dragWidth ?? leftColumnPx) } : {}),
        flexShrink: 0,
        borderRight: "var(--border-width) solid var(--border-default)",
        overflow: "hidden",
        position: "relative",
      }}
    >
      {sidebarInner}
      {onLeftSidebarResize && !leftSidebarCollapsed ? (
        <div
          className="pane-left-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          data-dragging={dragWidth !== null}
          onPointerDown={startSidebarResize}
        />
      ) : null}
    </div>
  );

  const sidebarMobile = (
    <>
      {mobileSidebarOpen ? (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-label="Close sidebar"
          onClick={onMobileSidebarClose}
        />
      ) : null}
      <aside
        className={`pane-left pane-left--mobile ${mobileSidebarOpen ? "pane-left--open" : ""}`}
        aria-hidden={!mobileSidebarOpen}
      >
        {sidebarInner}
      </aside>
    </>
  );

  // On desktop the sidebar runs the full height to the screen edge and the global
  // status bar sits under the main column only (to its right). The wrapper is
  // rendered in both modes so the main column keeps one tree position when the
  // viewport crosses the mobile breakpoint; on mobile the bar stays full-width
  // below everything (the sidebar there is an overlay).
  // With a tools pane in `main`, it stays usable beside the map: only what is marked `map-under` (the agent area and
  // the terminal dock) is hidden and inert. Otherwise the whole column is.
  const mainWithStatusBar = (main: ReactNode, liveTools = false) => (
    <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div className="main-stack">
        <div
          className={`main-stack__tabs${liveTools ? "" : " map-under"}`}
          data-live-tools={liveTools || undefined}
          inert={mapOpen && !liveTools}
          style={mapOpen && !liveTools ? { isolation: "isolate" } : undefined}
        >
          {main}
        </div>
        {mapLayer}
        {/* The map lies over the column that says so in Tabs: one notice, over whichever is showing. */}
        {reconnecting && !isMobile && mapOpen ? <ReconnectOverlay /> : null}
      </div>
      {!isMobile ? globalStatusBar : null}
    </div>
  );

  if (dashboardPane != null) {
    return (
      <TopActionsProvider store={topActionsStore}>
      <ToolsFitContext.Provider value={toolsFit}>
      <div className="app-shell">
        {topBar}
        <div
          id="workspace-layout"
          className="layout-main"
          data-mode="dashboard"
          data-map={mapOpen || undefined}
          style={{ position: "relative" }}
        >
          {isMobile ? sidebarMobile : sidebarDesktop}
          {mainWithStatusBar(
            <div
              className="pane pane-dashboard"
              style={{ position: "relative", overflow: "hidden", background: "var(--wp-main-bg, var(--bg-primary))", flex: 1, minHeight: 0 }}
            >
              {dashboardPane}
              {reconnecting && !isMobile && !mapOpen ? <ReconnectOverlay /> : null}
            </div>,
          )}
          {/* A draft page on desktop has no top bar: the chip floats over its breadcrumb, as in the workspace. */}
          {classic && actionsGroup ? <TopActionsOwner zones={mapOpen ? ["map"] : ["agent"]}>{actionsGroup}</TopActionsOwner> : null}
          {overlaySidebar ? (
            <button
              type="button"
              className="sidebar-backdrop sidebar-backdrop--narrow"
              aria-label="Close sidebar"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={onOverlaySidebarClose}
            />
          ) : null}
        </div>
        {/* Slot of the regions return's `fullscreenOverlay`: keeps `paneHostLayer` at the SAME child index (3)
            in both returns, so going dashboard <-> worktree never remounts live agent/terminal panes. */}
        {null}
        {paneHostLayer}
        {isMobile ? globalStatusBar : null}
        {/* LAST child: the whole-window wallpaper paints at z-index:-1 behind every panel.
            Appending it changes no earlier sibling's tree position (docs/agent-guide/workspace-layout.md "Terminal"). */}
        <BackgroundMount />
      </div>
      </ToolsFitContext.Provider>
      </TopActionsProvider>
    );
  }

  if (agentPane === undefined || toolPanel === undefined || terminalDock === undefined) {
    throw new Error("Layout: agentPane, toolPanel, and terminalDock are required when dashboardPane is omitted.");
  }

  // Key persisted panel sizes on the worktree, or — for direct sessions, which
  // have no worktree — the direct context (project) id. Matches how useLayout
  // keys region visibility, so each context keeps its own split sizes instead
  // of every direct session sharing one "__none__" bucket.
  const wt = toolsCtx ?? "__none__";

  // Canvas mode is `workspace` WITH a canvas node. A project route can be in workspace mode
  // with no canvas and renders the classic split, so `paneLayoutMode` alone is not enough.
  // The desktop window rail is a trailing SIBLING of the main column (never a wrapper of `topRow`),
  // rendered only while the tools pane is shown. Removing/adding a trailing child never changes the
  // main column's tree position, so the agent PanelGroup / TerminalPane never remount (R92).
  // Phones have no window rail: each ToolPanel carries its own right-edge rail.
  // The actions chip (connection dot, toggle) is the LAST child of `#workspace-layout` (absolute top-right; never
  // re-parented, so it never remounts or moves); the rail's head cell is only a spacer under it.
  const showRail = (showToolPanel || toolsClosing) && !isMobile && !canvasMode;

  function wrap(node: ReactNode, placement: PaneFullscreenPlacement = "panel") {
    return <PaneFullscreenChrome placement={placement}>{node}</PaneFullscreenChrome>;
  }

  // The agent pane and terminal dock both contain a live xterm that must never
  // remount on a fullscreen toggle (a remount kills + recreates the PTY stream
  // and leaves a ghost — see docs/agent-guide/workspace-layout.md). So they always render in their slot;
  // fullscreen only swaps the wrapper class to position:fixed (covers the
  // viewport, escaping Panel's overflow:hidden). The tool panel holds no PTY,
  // so it can safely use the duplicate-in-overlay pattern.
  function regionWrapper(node: ReactNode, fullscreen: boolean) {
    return (
      <div
        className={fullscreen ? "map-under pane-viewport-fullscreen" : "map-under"}
        inert={mapOpen}
        style={fullscreen ? undefined : { flex: 1, height: "100%", minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}
      >
        {wrap(node, fullscreen ? "viewport" : "panel")}
      </div>
    );
  }

  const agentFullscreen = paneFullscreen === "agent";
  const terminalFullscreen = paneFullscreen === "terminal";

  const liveTools = hasToolPanel && !(paneLayoutMode === "workspace" && workspaceCanvas != null);

  const agentWrapper = () => regionWrapper(agentPane, agentFullscreen);
  const dockWrapper = () => regionWrapper(terminalDock, terminalFullscreen);

  function wrapTools(placement: PaneFullscreenPlacement = "panel") {
    return wrap(toolPanel, placement);
  }

  // Agent pane ↔ tool panel split: horizontal (side by side) or vertical
  // (stacked). In vertical orientation, the tool panel goes on top of the agent pane.
  const vertical = effectiveOrientation === "vertical";
  // The fit: exactly `fitPx` along the axis (the agent Panel, flex-basis 0, takes the rest), capped so the agent keeps
  // its 20% minimum. 0 = nothing to show (desktop list closed): only the window rail remains.
  const toolsFitStyle =
    fitPx != null
      ? { flexGrow: 0, flexShrink: 0, flexBasis: `${fitPx}px`, [vertical ? "maxHeight" : "maxWidth"]: "80%" }
      : toolsPanelStyle;
  const splitHandleShown = toolsShown && fitPx == null;

  // When a tool panel is available, always keep the PanelGroup in the tree so the
  // agent panel (and its TerminalPane) stays at a stable React tree position. The
  // tools panel is collapsed/expanded via the imperative ref instead of being added
  // to / removed from the tree — this prevents the agent from remounting on toggle.
  // When no tool panel is available, render the agent directly (no PanelGroup needed).
  const topRow = hasToolPanel ? (
    <PanelGroup
      direction={vertical ? "vertical" : "horizontal"}
      autoSaveId={`vs-ide-top-${wt}-${effectiveOrientation}`}
      data-animate-collapse={animateSplit || undefined}
      style={{ width: "100%", height: "100%" }}
    >
      {[
        vertical ? (
          <Panel
            ref={toolsPanelRef}
            collapsible
            collapsedSize={0}
            defaultSize={TOOLS_DEFAULT_SIZE}
            minSize={20}
            key="tools"
            id="vs-tools"
            className="tools-split-panel"
            order={1}
            style={toolsFitStyle}
            onResize={keepToolsClosed}
          >
            {renderTools ? wrapTools("panel") : null}
          </Panel>
        ) : (
          <Panel defaultSize={40} minSize={20} key="agent" id="vs-agent" order={1}>
            {agentWrapper()}
          </Panel>
        ),
        <PanelResizeHandle
          className={`resize-handle tools-split-handle ${vertical ? "resize-handle--row" : "resize-handle--col"}`}
          key="handle"
          onDragging={onToolsDrag}
          style={splitHandleShown ? undefined : { display: "none" }}
        />,
        vertical ? (
          <Panel defaultSize={40} minSize={20} key="agent" id="vs-agent" order={2}>
            {agentWrapper()}
          </Panel>
        ) : (
          <Panel
            ref={toolsPanelRef}
            collapsible
            collapsedSize={0}
            defaultSize={TOOLS_DEFAULT_SIZE}
            minSize={20}
            key="tools"
            id="vs-tools"
            className="tools-split-panel"
            order={2}
            style={toolsFitStyle}
            onResize={keepToolsClosed}
          >
            {renderTools ? wrapTools("panel") : null}
          </Panel>
        ),
      ]}
    </PanelGroup>
  ) : (
    agentWrapper()
  );

  // When a terminal dock is available for this route, always keep the
  // PanelGroup in the tree (mirroring the tools-panel fix above) so `topRow`
  // never changes React tree depth when the dock is shown/hidden. Unlike the
  // tools panel, the dock's own content (`dockWrapper()`, which holds a live
  // TerminalPane / PTY) must ALSO stay mounted at all times — collapsing to
  // size 0 hides it visually without tearing down its stream, whereas
  // conditionally rendering `null` here would kill+recreate that PTY too.
  const classicMainColumnInner = hasTerminalDock ? (
    <PanelGroup
      direction="vertical"
      autoSaveId={`vs-ide-dock-${wt}`}
      data-animate-collapse={animateSplit || undefined}
      style={{ width: "100%", height: "100%" }}
    >
      <Panel defaultSize={68} minSize={20} order={1}>
        {topRow}
      </Panel>
      <PanelResizeHandle
        className="resize-handle resize-handle--row map-under"
        disabled={mapOpen}
        style={dockInSplit ? undefined : { display: "none" }}
      />
      <Panel
        ref={dockPanelRef}
        collapsible
        collapsedSize={0}
        // Declarative, not just imperative: a brand-new worktree has no
        // saved `autoSaveId` layout yet, so this literal is what actually
        // renders on first mount. `32` unconditionally meant the dock's
        // Panel always mounted EXPANDED — including for a new session that
        // should start with the dock closed — and the imperative
        // `dockPanelRef.current?.collapse()` effect above raced the
        // panel's own ref registration on mount and could lose, leaving
        // the terminal dock open with no way to retry (its effect's dep
        // array, `[dockInSplit]`, never changes again once mount has
        // passed). Matching the initial render to the actual target state
        // removes the race entirely; the imperative effect still runs for
        // every SUBSEQUENT toggle.
        defaultSize={dockInSplit ? 32 : 0}
        minSize={12}
        order={2}
      >
        {dockWrapper()}
      </Panel>
    </PanelGroup>
  ) : (
    topRow
  );

  const mainColumnInner = canvasMode ? workspaceCanvas : classicMainColumnInner;

  // Which hosts may reserve the actions chip's width (first zone with a registered host wins).
  // No zone in any fullscreen (the row shows only "Exit fullscreen").
  const toolsHosts = (showToolPanel || toolsClosing) && fitPx !== 0;
  const zones: GroupZone[] = mapOpen
    ? paneFullscreen === "tools"
      ? []
      : toolsHosts
        ? ["tools", "map"]
        : ["map"]
    : paneFullscreen != null
      ? []
      : canvasMode
        ? ["canvas"]
        : toolsHosts
          ? ["tools", "agent"]
          : ["agent"];

  const mainColumn = (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        position: "relative",
      }}
    >
      {mainColumnInner}
      {reconnecting && !isMobile && !mapOpen ? <ReconnectOverlay /> : null}
    </div>
  );

  // Classic-mode-only — matching `mainColumnInner`'s own condition above, not
  // just `paneLayoutMode`, since a direct-session route can have
  // `paneLayoutMode === "workspace"` with no `workspaceCanvas` (falls back to
  // the classic column there too). In workspace/canvas mode the canvas tile
  // owns the `tools:<worktreeId>` pane; rendering this overlay too would
  // mount a second outlet for the same pane key and leave one of them an
  // empty ghost window.
  const fullscreenOverlay =
    !canvasMode && paneFullscreen === "tools" && hasToolPanel ? (
      <div
        className={`pane-viewport-fullscreen${showRail ? " pane-viewport-fullscreen--keep-rail" : ""}`}
        key="viewport-fs-tools"
      >
        {wrapTools("viewport")}
      </div>
    ) : null;

  return (
    <TopActionsProvider store={topActionsStore}>
    <ToolsFitContext.Provider value={toolsFit}>
    <div className="app-shell">
      {!classic ? topBar : null}
      <div
        id="workspace-layout"
        ref={layoutRef}
        className="layout-main"
        data-ide="regions"
        data-rail={showRail || undefined}
        data-map={mapOpen || undefined}
        data-pane-fullscreen={!mapOpen || paneFullscreen === "tools" ? (paneFullscreen ?? undefined) : undefined}
        style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "row", position: "relative" }}
      >
        {isMobile ? sidebarMobile : sidebarDesktop}
        {mainWithStatusBar(mainColumn, liveTools)}
        {showRail ? <ToolsRailColumn contextId={wt} /> : null}
        {overlaySidebar ? (
          <button
            type="button"
            className="sidebar-backdrop sidebar-backdrop--narrow"
            aria-label="Close sidebar"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={onOverlaySidebarClose}
          />
        ) : null}
        {/* LAST child: appending it changes no earlier sibling's tree position. One absolute top-right chip, never
            re-parented, so it never remounts, moves or hides while the tools pane / rail / list animate. */}
        {classic && actionsGroup ? (
          <TopActionsOwner zones={zones}>{actionsGroup}</TopActionsOwner>
        ) : null}
      </div>
      {fullscreenOverlay}
      {paneHostLayer}
      {isMobile ? globalStatusBar : null}
      {/* LAST child — same wallpaper layer as the dashboard return (Decision 5). */}
      <BackgroundMount />
    </div>
    </ToolsFitContext.Provider>
    </TopActionsProvider>
  );
}

/** The tools Panel's default share of the top split (percent). */
const TOOLS_DEFAULT_SIZE = 60;

/**
 * The size the library saved for the tools Panel (id `vs-tools`) to expand back to, under `autoSaveId`, or null.
 * Read-only and tolerant: the library's own localStorage entry (`react-resizable-panels:<id>`); anything unexpected
 * is ignored and the default is used.
 */
export function savedToolsExpandSize(autoSaveId: string): number | null {
  try {
    const raw = localStorage.getItem(`react-resizable-panels:${autoSaveId}`);
    if (!raw) return null;
    const state = JSON.parse(raw) as Record<string, { expandToSizes?: Record<string, unknown> }>;
    for (const entry of Object.values(state)) {
      const v = entry?.expandToSizes?.["vs-tools"];
      if (typeof v === "number" && v >= 20 && v <= 80) return v;
    }
  } catch {
    // unreadable storage: use the default
  }
  return null;
}
