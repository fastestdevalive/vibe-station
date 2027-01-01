import { openBrowserInSplits, type BrowserOpenIntent, sameAddress } from "@/lib/openBrowser";
import {
  currentUrl,
  EMPTY_NAV,
  loadBrowserNavs,
  normalizeInputUrl,
  openEntry,
  revisitNav,
  saveBrowserNavs,
  type BrowserNav,
} from "@/lib/browserNav";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { api } from "@/api";
import { useVibesStore } from "@/store/vibesStore";
import type { DiffScope, FileScope, Session, SessionState, CompareBase } from "@/api/types";
import type { LspFailure } from "@/lib/lspApi";
import { findLeafId, insertPane, removePane, type LayoutNode } from "@/lib/tiling";
import { pickFirstDirectAgent, pickNextDirectAgent, pickWorktreeAgent, projectTabIds } from "@/lib/sessionVisibility";
import { randomId } from "@/lib/uuid";
import { LAYOUT_TRANSITION_HINT_MS } from "@/lib/layoutTransition";
import type { Machine } from "@/api/types";
import type { AppDialogRequest } from "@/lib/appDialogs";
import type { CommandId } from "@/lib/commands";
import type { Chord } from "@/lib/shortcuts";

/** sessionStorage keys of the per-window sidebar state (M10). */
const SIDEBAR_FOCUS_KEY = "vst:sidebarFocusProject";
const SIDEBAR_FOLD_KEY = "vst:sidebarNarrowFolded";

function readWindowValue(key: string): string | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeWindowValue(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Storage blocked: the value stays in memory for this window.
  }
}

/** Tools hosted by the right-side tool panel (one visible at a time). */
export type ToolTab = "files" | "browser" | "devices" | "artifacts" | "vcs" | "search";

export const TOOL_TABS: ToolTab[] = ["files", "browser", "devices", "artifacts", "vcs", "search"];

/**
 * The tab a panel actually renders: legacy/removed tabs fold into Files (Decision 9: Search is a Files
 * mode, Artifacts is a Files list mode). Browser and Devices are real tabs and render themselves. The ONE
 * place this rule lives.
 */
export function effectiveToolTab(tab: ToolTab): ToolTab {
  return tab === "search" || tab === "artifacts" ? "files" : tab;
}

/**
 * Per-worktree workspace layout.
 *
 * The IDE has three regions: the agent pane (center, always present), the
 * right-side tool panel (Files/Devices/Artifacts — one tool visible at a time),
 * and the bottom terminal dock (terminal sessions). The agent pane is never
 * collapsed; the tool panel and terminal dock are. The Files tool is
 * master-detail (tree + preview); Devices hosts the web browser +
 * emulators/devices as sub-tabs; Artifacts is master-detail (list + preview).
 */
/** Agent pane ↔ tool panel split orientation (terminal dock stays at the bottom). */
export type ToolSplitOrientation = "horizontal" | "vertical";

/**
 * Which layout transition an EXPLICIT user toggle just asked for — see
 * `WorkspaceState.layoutTransitionHint`.
 * - `"split"`: the agent/tools/terminal-dock PanelGroups in Layout.tsx.
 * - `"files"`: the Files side-panel overlay's content padding in FilesPanel.tsx.
 */
export type LayoutTransitionHint = "split" | "files";

/** Re-exported: the hint window lives in `lib/layoutTransition.ts` (no store import). */
export { LAYOUT_TRANSITION_HINT_MS };

/**
 * A jump-to-line target. `column`/`endColumn` (0-based UTF-16, end exclusive)
 * pin the exact range a definition/reference points at, so CodeView marks THAT
 * occurrence (not the first `indexOf` of `matchText`) and scrolls it into view
 * horizontally. `seq` is a per-jump nonce: re-clicking the same row after
 * scrolling away is a NEW jump and must re-scroll, even though path+line are
 * unchanged.
 */
export type LineTarget = {
  worktreeId: string;
  path: string;
  line: number;
  matchText: string | null;
  column?: number | null;
  endColumn?: number | null;
  /** Inclusive end of a line range (`path:10-20`); `line` is the start. */
  endLine?: number;
  seq?: number;
};

/**
 * `activeFilePath` is a single global slot, but tabs are per context. When a
 * context becomes active while the slot still holds a file that is NOT one
 * of that context's tabs (left behind by another project/worktree), return
 * the patch that restores the context's own active tab — else null (L7:
 * otherwise the preview shows "File not found" and polls a path that doesn't
 * exist there).
 */
export function reconcileActiveFileForContext(
  s: Pick<WorkspaceState, "activeFilePath" | "openFileTabsByWorktree" | "activeFileTabIdxByWorktree">,
  contextId: string,
): Pick<WorkspaceState, "activeFilePath" | "peekFile" | "pendingLineTarget"> | null {
  const ownTabs = s.openFileTabsByWorktree[contextId] ?? [];
  if (s.activeFilePath == null || ownTabs.includes(s.activeFilePath)) return null;
  const ownIdx = s.activeFileTabIdxByWorktree[contextId] ?? -1;
  return {
    activeFilePath: ownIdx >= 0 ? (ownTabs[ownIdx] ?? null) : null,
    peekFile: null,
    pendingLineTarget: null,
  };
}

/** The context the tools pane and open files belong to: a Vibe, a worktree, or a direct agent's project. */
export function contextKey(s: {
  activeVibeContextId?: string | null;
  activeWorktreeId: string | null;
  activeDirectContextId: string | null;
}): string | null {
  return s.activeVibeContextId ?? s.activeWorktreeId ?? s.activeDirectContextId;
}

/** A Vibe is a Vibe whether or not it is the one on screen. */
export function isVibeContext(id: string): boolean {
  return useWorkspaceStore.getState().activeVibeContextId === id || useVibesStore.getState().vibes.some((v) => v.id === id);
}

/** Which file routes serve context `id`. */
function scopeOfContext(s: { activeVibeContextId: string | null; activeWorktreeId: string | null }, id: string | null): FileScope {
  if (id != null && (s.activeVibeContextId === id || isVibeContext(id))) return "vibe";
  return s.activeWorktreeId === id ? "worktree" : "project";
}

let jumpSeq = 0;
/** Monotonic nonce for `LineTarget.seq`. */
export function nextJumpSeq(): number {
  jumpSeq += 1;
  return jumpSeq;
}

export type PeekFileValue = LineTarget & {
  source: "search" | "definition" | "references" | "outline";
  external?: { token: string; displayPath: string };
};

export type PeekEntry =
  | { kind: "peek"; value: PeekFileValue }
  | { kind: "committed"; worktreeId: string; path: string; line: number | null };

export interface WorktreeLayout {
  toolPanelVisible: boolean;
  toolPanelTab: ToolTab;
  terminalDockVisible: boolean;
  /** "horizontal" = agent | tools side by side; "vertical" = agent / tools stacked. */
  toolSplitOrientation: ToolSplitOrientation;
  /** Set to true once the user has explicitly toggled the split orientation. */
  toolSplitOrientationUserSet?: boolean;
  /** "classic" = today's fixed split; "workspace" = tiled/free-form canvas of live panes. */
  layoutMode: "classic" | "workspace";
  /** Which saved WorkspaceDoc (below) is currently loaded for this worktree, if any. */
  activeWorkspaceId: string | null;
  /**
   * The TRANSIENT canvas for this worktree — what the top bar's classic↔workspace
   * toggle drops you into when no saved workspace is selected. Same geometry
   * payload as a WorkspaceDoc, but it is NOT a WorkspaceDoc: it has no name, never
   * appears in the sidebar's Workspaces list, and is scoped to this worktree's own
   * panes only (no cross-worktree tiles). Persisted only incidentally, because
   * `layoutByWorktree` is persisted — "Save as workspace" is what promotes it into
   * a real, named, cross-context WorkspaceDoc.
   */
  scratchCanvas: CanvasGeometry | null;
  /**
   * Whether the workspace-canvas toolbar (mode toggle / doc name / save /
   * add tile — portaled into TopBar via WORKSPACE_CANVAS_TOOLBAR_KEY, see
   * paneOutlets.tsx) is currently disclosed under the crumb in the classic
   * per-worktree canvas view. Defaults true (the toolbar IS the canvas's
   * primary UI — hiding it by default would make canvas mode look broken on
   * first use). Only meaningful for that placement; the detached
   * `/workspaces/:id` view always shows its toolbar regardless of this flag.
   */
  canvasToolbarVisible: boolean;
  /** Whether the master-detail split in the tools pane (Files/VCS/Artifacts) is
   *  vertical (tree on top, preview below) vs horizontal (side by side). Shared
   *  across all three tool tabs for a given worktree. */
  masterDetailVertical?: boolean;
}

export const DEFAULT_WORKTREE_LAYOUT: WorktreeLayout = {
  // A context with no saved layout (a new worktree, a project's direct agents) starts with the tools pane
  // closed; the user opens it. Creating an agent never changes an existing context's layout.
  toolPanelVisible: false,
  toolPanelTab: "files",
  terminalDockVisible: false,
  toolSplitOrientation: "horizontal",
  layoutMode: "classic",
  activeWorkspaceId: null,
  scratchCanvas: null,
  canvasToolbarVisible: true,
  masterDetailVertical: false,
};

export type TileKind = "agent" | "terminal" | "tools";

export interface TileSpec {
  id: string;
  kind: TileKind;
  /** For "agent"/"terminal" tiles: the underlying session id. Undefined for "tools". */
  sessionId?: string;
  /**
   * Owning worktree for a CROSS-CONTEXT tile (a saved workspace can host panes
   * from other worktrees/projects). Undefined means "the worktree this canvas is
   * being viewed in" — every tile on a transient canvas, and every same-worktree
   * tile, leaves it undefined. Load-bearing for "tools" tiles, whose pane key is
   * `tools:${worktreeId}`; carried on agent/terminal tiles too, for grouping/labels.
   */
  worktreeId?: string;
}

export interface FreeRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /**
   * Free-mode stacking order (higher = nearer the viewer). Optional: tiles
   * predating this field, and tiles that have never been focused, fall back to
   * 0. Tapping a tile raises it to `max(all z) + 1` — a per-tile number rather
   * than an array reorder, so raising one tile never reshuffles the others
   * relative to each other (macOS/Windows window behaviour). Meaningless in
   * "tiled" mode, where tiles never overlap.
   */
  z?: number;
}

/**
 * The pure geometry payload of a canvas — everything WorkspaceCanvas reads and
 * writes while you drag/resize/add/remove tiles. Shared verbatim by the saved
 * `WorkspaceDoc` (below) and the transient `WorktreeLayout.scratchCanvas`, so the
 * canvas component can run against either backing store unchanged.
 */
export interface CanvasGeometry {
  mode: "tiled" | "free";
  tiles: TileSpec[];
  /** Tiling-mode layout tree (see lib/tiling.ts). Null when mode is "free" or canvas is empty. */
  tree: LayoutNode | null;
  /** Free-mode per-tile rects, keyed by TileSpec.id. Empty/unused when mode is "tiled". */
  freeRects: Record<string, FreeRect>;
}

/** A saved, named workspace layout — a tiled or free-form arrangement of tiles. */
export interface WorkspaceDoc extends CanvasGeometry {
  id: string;
  name: string;
  /**
   * worktreeId this workspace was originally created in. Provenance/display
   * only (e.g. a future "created in ‹name›" hint) — a saved workspace is
   * detached from its creating worktree (Phase 3, agent-interaction-
   * workspaces/04-workspaces): the sidebar's Workspaces section lists every
   * doc globally and this field is no longer read as an ownership/filter
   * gate anywhere. Kept (not removed) to avoid a field-removal migration —
   * every existing stored doc already has a valid value.
   */
  contextKey: string;
}

/** IDE viewport fullscreen for the agent pane, tool panel, or terminal dock (not persisted). */
export type WorkspacePaneFullscreen = "agent" | "tools" | "terminal";

/** Draggable-resize bounds for the desktop left sidebar (px). */
export const LEFT_SIDEBAR_MIN_WIDTH = 180;
export const LEFT_SIDEBAR_MAX_WIDTH = 480;

export function clampLeftSidebarWidth(px: number): number {
  return Math.min(LEFT_SIDEBAR_MAX_WIDTH, Math.max(LEFT_SIDEBAR_MIN_WIDTH, Math.round(px)));
}

export type FilesLeftPaneMode = "tree" | "search" | "outline" | "references" | "artifacts";

/** Whether the tools pane's files left pane is open. References mode shows it
 *  even with the file tree hidden (`revealReferences` doesn't flip the
 *  persisted `fileTreeVisible`), so every open/close site must use this one
 *  predicate — and `closeFilesLeftPane` — or the panel can't be closed. */
export function isFilesLeftPaneOpen(fileTreeVisible: boolean, mode: FilesLeftPaneMode): boolean {
  return fileTreeVisible || mode === "references";
}

export type PendingReferencesQuery = {
  worktreeId: string;
  path: string;
  line: number;
  character: number;
  symbol: string;
  /** Set when the symbol lives in an EXTERNAL file (opened via go-to-definition
   *  into e.g. node_modules or a system path). When present, the references
   *  fetch must build an `LspFileRef { kind: "external", token }` instead of a
   *  workspace-path request (which path-confinement would rightly reject). */
  external?: { token: string; displayPath: string };
  /** Why the panel is being opened. `"no-definition"`: go-to-definition
   *  resolved nothing — the panel shows "Couldn't resolve" (with a
   *  degraded-server reason when known) and does NOT auto-fetch references,
   *  which would only report a misleading "no references". Default
   *  `"references"`. */
  intent?: "references" | "no-definition";
  /** The language server's latched failure, when go-to-definition already
   *  knows the server never ran — the panel opens straight in S17 instead
   *  of "{server} found no definition" (which would be false). */
  failure?: LspFailure | null;
};

/** A one-shot request to run a text search in a context's Search panel. */
export type PendingTextSearch = { contextId: string; text: string };
export interface WorkspaceState {
  /** Per-worktree layout state. Falls back to DEFAULT_WORKTREE_LAYOUT. */
  layoutByWorktree: Record<string, WorktreeLayout>;
  activeProjectId: string | null;
  activeWorktreeId: string | null;
  /**
   * Layout context for a direct session (no worktree): the project id. Direct
   * sessions reuse the per-context layout map keyed by this id, so tool-panel /
   * terminal-dock toggles work just like a worktree. Null outside direct sessions.
   */
  activeDirectContextId: string | null;
  /** The Vibe on screen, the third kind of tools-pane context. Not persisted: the URL restores it. */
  activeVibeContextId: string | null;
  /** Active *agent* session (drives the agent pane + file preview). */
  activeSessionId: string | null;
  /** Active *terminal* session shown in the bottom terminal dock. */
  activeTerminalSessionId: string | null;
  activeFilePath: string | null;
  /**
   * A committed "jump to line" target (from `setActiveFilePathAtLine`) — carries
   * its own `worktreeId`/`path` (mirrors `peekFile`'s shape) so FilePreviewPane
   * can tell whether it still applies to the file currently on screen without a
   * separate path-tracking ref. Deliberately NOT auto-cleared once scrolled-to
   * (a `lastScrolledKeyRef` in FilePreviewPane prevents re-scrolling, not this
   * field) — the target/match-text highlight stays visible for as long as the
   * user is looking at that exact file, matching `peekFile`'s persistence.
   * Explicitly cleared by the same commit/context-switch actions that clear
   * `peekFile` (B1), so an unrelated later navigation can't resurrect a stale
   * highlight. Single global slot, not per-worktree, same as `peekFile`.
   */
  pendingLineTarget: LineTarget | null;
  /**
   * Live "peek" preview state — a file/line the user has arrowed onto in a search
   * results list but NOT committed to a tab. Distinct from `activeFilePath`/
   * `pendingLineTarget` (committed state). Single global slot, not per-worktree;
   * `worktreeId` is the same resolved context id FilePreviewPane's `worktreeId`
   * prop uses. Explicitly cleared by the commit/context-switch actions in B1/B3;
   * deliberately NOT persisted (excluded from `partialize` — see B3 note there).
   */
  peekFile: PeekFileValue | null;
  /** Back navigation stack of peek or committed preview entries, keyed by layout key. */
  backStack: Record<string, PeekEntry[]>;
  /** Forward navigation stack of peek or committed preview entries, keyed by layout key. */
  forwardStack: Record<string, PeekEntry[]>;
  /** Open file tabs per worktree/direct-context (keyed by layout key). */
  openFileTabsByWorktree: Record<string, string[]>;
  /** Active tab index per worktree/direct-context; -1 means none active. */
  activeFileTabIdxByWorktree: Record<string, number>;
  /**
   * Which flat/tree list currently owns arrow-key focus (e.g. "file-tree",
   * "changed-file-list"). Not persisted — transient UI focus. Set on
   * pointerdown/focus of a pane's root; not consumed by anything yet (Decision
   * 2) — it's the hook point future global-hotkey/arrow-key conflict
   * resolution needs so two roving-nav lists never fight over the same
   * keydown.
   */
  focusedPane: string | null;
  /** Non-persisted: which commit is open in the VCS panel, keyed by worktreeId.
   *  A selected submodule commit also carries the submodule path so the commit
   *  view can resolve it. */
  vcsSelectedCommitByWorktree: Record<string, { sha: string; submodule?: string } | null>;
  /** Non-persisted: whether the VCS commit view's changed-file sidebar is
   *  visible, keyed by worktreeId. Scoped to the commit-open case and
   *  independent of the Files rail-mode's own `fileTreeVisible`. */
  vcsSidebarVisibleByWorktree: Record<string, boolean>;
  /** The Devices list is open beside the rail (desktop splits). One flag: the devices are the machine's, not a worktree's. */
  devicesListVisible: boolean;
  /** Last opened file path per worktree (persisted). */
  lastFileByWorktree: Record<string, string>;
  /** Preview scroll position keyed by `${worktreeId}:${filePath}` (persisted).
   *  Virtual mode saves `{lineIndex, offsetInRow}`; non-virtual saves a pixel scrollTop. */
  fileScrollByKey: Record<string, number | { lineIndex: number; offsetInRow: number }>;
  showDotFiles: boolean;
  /** Live session.state mirror for WS + list payloads */
  sessionStates: Record<string, SessionState>;
  /** Last selected agent tab per worktree (persisted) */
  lastSessionByWorktree: Record<string, string>;
  /** The agent last shown in each project, wherever it lives (project rail tile). */
  lastAgentByProject: Record<string, string>;
  rememberProjectAgent: (projectId: string, sessionId: string) => void;
  /** Last selected terminal tab per worktree (persisted) */
  lastTerminalByWorktree: Record<string, string>;
  diffScopeByWorktree: Record<string, DiffScope>;
  /** Inline vs. side-by-side diff layout preference (diff-view-shortcuts
   *  Decision 1). Global, in-memory-only — deliberately excluded from
   *  `partialize` below so it never reaches `localStorage`; persists across
   *  files for the browser session only (PRD Resolved Q6). */
  diffLayoutMode: "inline" | "side-by-side";
  /** Local/branch scope for the PLAIN tree's per-file status badges (Files
   *  header selector while browsing the tree, diff mode off) — kept separate
   *  from `diffScopeByWorktree` so selecting a scope while tree-browsing
   *  never flips the "Changes" flat-list / full-diff-preview mode on; that
   *  mode is controlled exclusively by the "Changes" toggle. */
  treeScopeByWorktree: Record<string, "local" | "branch">;
  /** Which fork point the Files tool's `branch` views use (persisted). Read it through `useFilesCompareBase`. */
  compareBaseByWorktree: Record<string, CompareBase>;
  /** Which left-pane mode the Files tool shows per worktree/direct-context:
   *  "tree" (default), "search", "references", "outline" or "artifacts". Keyed by the same resolved context id as
   *  `layoutKey` (`contextKey`) — NOT a bare
   *  activeWorktreeId, which is null for direct sessions (B5). */
  filesLeftPaneMode: Record<string, FilesLeftPaneMode>;
  /** Left-pane width (in pixels) for the Files tool overlay, per worktree/direct-context. Defaults to 240. */
  filesLeftPaneWidthByWorktree: Record<string, number>;
  /** Left-pane height (in pixels) for the Files tool stacked overlay, per worktree/direct-context. Defaults to 240. */
  filesLeftPaneHeightByWorktree: Record<string, number>;
  /** Persisted size of any OTHER docked list (VCS commits, ...), keyed `${contextId}|${sizeKey}`. The Files list keeps
   *  its own fields above (never renamed or repurposed). A missing entry means the list's own default. */
  listSizeByContext: Record<string, { w?: number; h?: number }>;
  /** Pending references query handed from hover tooltip's "Find references" button to ReferencesPanel */
  pendingReferencesQuery: PendingReferencesQuery | null;
  /** Consumed (read-once) by the matching context's SearchPanel. */
  pendingTextSearch: PendingTextSearch | null;
  /** Browser tool history per context id; mirrored to `sessionStorage`. */
  browserByContext: Record<string, BrowserNav>;
  /** A report to show Rendered (agent open); consumed by its preview pane. Not persisted. */
  pendingRender: { scopeId: string; path: string; seq: number } | null;
  /** Monotonic "focus the search query input" request counter, PER resolved
   *  context id (worktree id or direct-session project id) — a canvas can
   *  have multiple tools tiles (and so multiple mounted SearchPanels) open
   *  simultaneously; keying by context id means Mod+Shift+F focuses only
   *  the panel for the context it was actually invoked in, not every
   *  mounted panel across every tile. Bumped by the Mod+Shift+F shortcut
   *  (Phase 3.7/B4c) so the always-mounted SearchPanel can focus its input
   *  even when it is already in search mode (a bare mode-transition effect
   *  wouldn't fire, since the mode doesn't change). */
  searchFocusSeq: Record<string, number>;
  previewFontScale: number;
  /** Per-worktree preview font scale for the tools pane (Files/VCS/Artifacts).
   *  Falls back to the global `previewFontScale` when a worktree has no entry. */
  previewFontScaleByWorktree: Record<string, number>;
  /** Whether the Files tool shows its file-tree column (persisted, view pref). */
  fileTreeVisible: boolean;
  terminalFontScale: number;
  /** xterm line height multiplier: 1 = Compact (native-terminal feel), 1.1 = Relaxed. */
  terminalLineHeight: 1 | 1.1;
  setTerminalLineHeight: (v: 1 | 1.1) => void;
  leftSidebarCollapsed: boolean;
  /** Desktop left sidebar width in px when expanded (persisted, drag-resizable). */
  leftSidebarWidthPx: number;
  /** Hide worktrees whose agent sessions are all explicitly marked done (not exited) */
  hideInactiveWorktrees: boolean;
  /** SIDEBAR reads, DATA's settings write (persisted): what clicking a project row in Home does. */
  projectClickBehaviour: "dashboard" | "focus";
  setProjectClickBehaviour: (v: "dashboard" | "focus") => void;
  /** CHROME reads, DATA's settings write (persisted): where `vst .` opens. */
  cliOpenTarget: "new" | "this";
  setCliOpenTarget: (v: "new" | "this") => void;
  /** SIDEBAR (persisted): Recent section length, and whether it is hidden. */
  recentCount: 5 | 10 | "all";
  setRecentCount: (v: 5 | 10 | "all") => void;
  recentHidden: boolean;
  setRecentHidden: (v: boolean) => void;
  /** DATA (persisted): rebound chords; read by `lib/shortcuts.ts`. null resets to the default. */
  shortcutOverrides: Partial<Record<CommandId, Chord>>;
  setShortcutOverride: (id: CommandId, chord: Chord | null) => void;
  /** SIDEBAR (per window, sessionStorage): project the sidebar is focused on; null = Home. */
  sidebarFocusProjectId: string | null;
  setSidebarFocusProject: (projectId: string | null) => void;
  /** CHROME (per window, sessionStorage): sidebar folded because the window is narrow. */
  sidebarNarrowFolded: boolean;
  setSidebarNarrowFolded: (v: boolean) => void;
  /** The daemon machine's identity (server sync; not persisted). null until known / old daemon. */
  machine: Machine | null;
  setMachine: (machine: Machine | null) => void;
  /** COMPOSER / SPACES / VIBES: the open app dialog (not persisted); use `lib/appDialogs.ts`. */
  appDialog: AppDialogRequest | null;
  setAppDialog: (dialog: AppDialogRequest | null) => void;
  /** Show the colored border around agent panes/workspace tiles keyed to
   *  interaction state (waiting_for_human red) plus the orthogonal PR axis
   *  (open blue, merged green — see resolveStatusClass in statusColor.ts).
   *  Client-side view preference (persisted); does not affect the sidebar's
   *  StatusDot, which always shows. Defaults on. */
  showAgentStatusBorders: boolean;
  /** Whether agent panes' xterm follows the app theme's ANSI palette. Client-
   *  side view preference (persisted); does not affect the standalone
   *  terminal dock/tile (Ctrl/Cmd+Shift+Z), which never themes regardless.
   *  Defaults on. */
  themeAgentTerminals: boolean;
  mobileSidebarOpen: boolean;
  /** Transient attach state between openSession and session:opened */
  sessionAttachState: Record<string, "pending" | "attached">;
  /** A region maximized over the full viewport (sidebar + top bar area). */
  workspacePaneFullscreen: WorkspacePaneFullscreen | null;
  /**
   * Transient "animate this layout change" signal. Set ONLY by the explicit
   * toggle actions themselves (`toggleToolPanel`, `toggleTerminalDock`,
   * `toggleToolSplitOrientation` → "split"; `toggleFileTree`,
   * `setMasterDetailVertical` → "files") and auto-cleared after
   * `LAYOUT_TRANSITION_HINT_MS`; also force-cleared by every context switch
   * (`setActiveWorktree`/`setActiveDirectContext`/`selectProject`).
   *
   * Layout.tsx gates its transitions on THIS (the split's collapse animation, and the toggle intent the tools
   * pane machine `toolsPaneMachine.ts` reads), never on a
   * change in the derived layout values (`toolsInSplit`, orientation,
   * `isPanelOpen`, `masterDetailVertical`, panel width…): a worktree switch
   * can flip those exact same values (the destination has a different
   * persisted layout) and must snap, not animate. Two earlier fixes that
   * watched the derived values in a useEffect were wrong for that reason.
   * Driving the flag from the action (the cause) instead of the values (the
   * effect) means a worktree switch — which never calls these actions — can
   * never animate. Not persisted.
   */
  layoutTransitionHint: LayoutTransitionHint | null;
  setWorkspacePaneFullscreen: (next: WorkspacePaneFullscreen | null) => void;
  /** Toggle the right-side tool panel. */
  toggleToolPanel: () => void;
  /** Select a tool tab, making the panel visible. */
  setToolPanelTab: (tab: ToolTab) => void;
  /** Toggle the bottom terminal dock. */
  toggleTerminalDock: () => void;
  /** Hide `key`'s bottom terminal dock (a worktree id, or the direct-session project id); no-op when it is already hidden (idempotent, unlike the toggle). */
  closeTerminalDock: (key: string) => void;
  /** Flip the agent pane ↔ tool panel split between horizontal and vertical.
   *  Pass the current *effective* orientation so mobile's implicit override is
   *  respected — without it the first press on mobile is a no-op. */
  toggleToolSplitOrientation: (effectiveOrientation?: ToolSplitOrientation) => void;
  /** Show/hide the workspace-canvas toolbar's disclosure under the crumb (classic per-worktree canvas placement only). */
  toggleCanvasToolbar: () => void;
  /**
   * Canvas-mode equivalent of `toggleToolPanel`: instead of toggling content
   * visibility inside an already-placed Tools tile, adds/removes the Tools
   * tile itself on the active worktree's canvas (saved doc if one is active,
   * else the transient scratch canvas). No-op if no canvas exists yet.
   */
  toggleWorktreeToolsTile: () => void;
  setActiveWorktree: (projectId: string, worktreeId: string, sessions?: Session[]) => void;
  /** Set (or clear with null) the direct-session layout context (project id). */
  setActiveDirectContext: (projectId: string | null) => void;
  setActiveVibeContext: (vibeId: string | null) => void;
  /** Select a project as the active context (Decision 6) — drives the
   *  single-project-filtered `/project/:id` dashboard. Clears any worktree/
   *  session selection. */
  selectProject: (projectId: string) => void;
  /** Set the active agent session, or null to mean "Project tab is active" (Decision 1). */
  setActiveSession: (sessionId: string | null) => void;
  setActiveTerminalSession: (sessionId: string) => void;
  setActiveFile: (path: string | null, opts?: { skipHistory?: boolean }) => void;
  /** Open path in a new tab, or switch to it if already open (Ctrl+P / agent intent). Updates lastFileByWorktree. */
  openFileTabNew: (worktreeId: string, path: string, opts?: { scope?: FileScope; activate?: boolean }) => void;
  /** Open path in a new tab and set the pending line/match-text target to scroll to + highlight (search/navigation intent). */
  setActiveFilePathAtLine: (
    worktreeId: string,
    path: string,
    line: number,
    matchText?: string,
    opts?: { scope?: FileScope; activate?: boolean; endLine?: number }
  ) => void;
  /** Clear the pending line-jump target (e.g. a fresh unrelated navigation should drop a stale highlight). */
  clearPendingLineTarget: () => void;
  /** Set the live peek preview (search-result arrow focus, not committed). */
  setPeekFile: (peek: PeekFileValue | null) => void;
  /** Clear the live peek preview. */
  clearPeekFile: (opts?: { ifSource?: "search" | "definition" | "references" | "outline" }) => void;
  /** Push a navigation jump into history and update preview or active tab. */
  pushJump: (next: {
    worktreeId: string;
    path: string;
    line: number;
    matchText: string | null;
    /** 0-based UTF-16 column range of the target token on `line`. */
    column?: number | null;
    endColumn?: number | null;
    source: "search" | "definition" | "references" | "outline";
    external?: { token: string; displayPath: string };
    coalesce?: boolean;
  }) => void;
  /** Navigate back in the file preview history. */
  navigateBack: (key: string) => void;
  /** Navigate forward in the file preview history. */
  navigateForward: (key: string) => void;
  /** Close the tab at index idx; adjacent tab becomes active. Updates lastFileByWorktree. */
  closeFileTab: (worktreeId: string, idx: number) => void;
  /** Close every file tab for the worktree/project key and clear the daemon's durable set (one request). */
  closeAllFileTabs: (worktreeId: string, scope: FileScope) => void;
  /** Switch to existing tab at index idx. Updates lastFileByWorktree. */
  setActiveFileTabIdx: (worktreeId: string, idx: number) => void;
  /** Set (or clear with null) which flat/tree list owns arrow-key focus. */
  setFocusedPane: (id: string | null) => void;
  /** Set (or clear with null) which commit is open in the VCS panel for a worktree. */
  setVcsSelectedCommit: (worktreeId: string, sha: string | null, submodule?: string) => void;
  /** Set whether the VCS commit view's changed-file sidebar is visible for a worktree. */
  setVcsSidebarVisible: (worktreeId: string, visible: boolean) => void;
  setDevicesListVisible: (visible: boolean) => void;
  setFileScroll: (worktreeId: string, filePath: string, scrollTop: number | { lineIndex: number; offsetInRow: number }) => void;
  setDiffScopeForWorktree: (worktreeId: string, scope: DiffScope) => void;
  /** Session-only inline/side-by-side diff layout preference (Decision 1). */
  setDiffLayoutMode: (mode: "inline" | "side-by-side") => void;
  setTreeScopeForWorktree: (worktreeId: string, scope: "local" | "branch") => void;
  setCompareBaseForWorktree: (worktreeId: string, compareBase: CompareBase) => void;
  /** Set the Files tool's left-pane mode for the given resolved context id. */
  setFilesLeftPaneMode: (worktreeId: string, mode: FilesLeftPaneMode) => void;
  /** Close the files left pane: hide the tree and leave references mode (see
   *  `isFilesLeftPaneOpen`). */
  closeFilesLeftPane: (worktreeId: string) => void;
  /** Set the Files tool's left-pane overlay width (in pixels) for the given resolved context id. */
  setFilesLeftPaneWidth: (worktreeId: string, width: number) => void;
  /** Set the Files tool's left-pane stacked overlay height (in pixels) for the given resolved context id. */
  setFilesLeftPaneHeight: (worktreeId: string, height: number) => void;
  /** Writes a non-Files docked list's width and/or height (merged into its `${wt}|${key}` entry). */
  setListSize: (worktreeId: string, key: string, patch: { w?: number; h?: number }) => void;
  /** Set or clear the pending references query */
  setPendingReferencesQuery: (query: PendingReferencesQuery | null) => void;
  /** Reveal the References panel: sets toolPanelVisible, toolPanelTab="files",
   *  fileTreeVisible=true, filesLeftPaneMode="references", and sets pendingReferencesQuery.
   *  Respects workspace canvas layout mode. */
  revealReferences: (layoutKey: string, query: PendingReferencesQuery) => void;
  /** Make a context's tools pane visible on `tab` (panel flags, canvas tools tile,
   *  fullscreen clear, phone sidebar closed). Keyed by the LINK's context, never
   *  the active one. Bumps `revealSeq` so `WorkspaceCanvas` exits a covering tile fullscreen. */
  revealToolsPane: (contextId: string, tab: ToolTab) => void;
  /** Bumped by `revealToolsPane`; not persisted. */
  revealSeq: number;
  /** The latest time something (a file, a tool tab, a browser page) was brought to the front in a context, by
   *  anyone (the user, an agent, a migration), even when it was already shown. `revealToolsPane` alone doesn't
   *  count. Not persisted. */
  lastContentOpen: { contextId: string; seq: number } | null;
  /** Context of the latest `revealToolsPane` (for the canvas fullscreen exit). */
  revealContextId: string | null;
  /** Folder reveal request for a context's file tree (link taps); consumed by `FileTreeSidebar`. Not persisted. */
  pendingTreeReveal: { contextId: string; path: string; seq: number } | null;
  /** Ask a context's tree to expand and highlight `path` (root-relative; "" = just show the tree). Switches the
   *  context's files rail to the tree and its diff scope to "none" (the Changes list has no folders).
   *  `visible: false` records the request without flipping the global `fileTreeVisible`. */
  requestTreeReveal: (contextId: string, path: string, opts?: { visible?: boolean }) => void;
  clearTreeReveal: () => void;
  /** Saved-workspace tile focus request (a tapped session/worktree id whose tile is in the doc); consumed by
   *  that doc's `WorkspaceCanvas`, which scrolls the tile into view and flashes it. Not persisted. */
  pendingTileFocus: { docId: string; tileId: string; seq: number } | null;
  requestTileFocus: (docId: string, tileId: string) => void;
  clearTileFocus: () => void;
  /** Bump `searchFocusSeq` for one context id, to request that context's search query input be focused. */
  requestSearchFocus: (contextId: string) => void;
  /** Switch a context's files rail to Search and run a text search for `text`. */
  revealTextSearch: (contextId: string, text: string) => void;
  clearPendingTextSearch: () => void;
  /**
   * Open `url` for `contextId` (default: active context): in a split's page tab when splits are on screen
   * (`lib/openBrowser.ts`), else in the tools pane's Browser panel.
   */
  openBrowserUrl: (url: string, contextId?: string | null, intent?: BrowserOpenIntent) => void;
  /** Forget the histories of closed page tabs. */
  dropBrowserNavs: (keys: string[]) => void;
  updateBrowserNav: (contextId: string, update: (nav: BrowserNav) => BrowserNav) => void;
  /** Ask the preview of this file to switch to Rendered. */
  requestRender: (scopeId: string, path: string) => void;
  clearPendingRender: (seq: number) => void;
  bumpPreviewFont: (delta: number) => void;
  /** Reset the global preview font scale to 1. */
  resetPreviewFont: () => void;
  /** Reset a worktree's preview font scale to 1. */
  resetPreviewFontForWorktree: (worktreeId: string) => void;
  /** Bump the preview font scale for a specific worktree's tools pane. */
  bumpPreviewFontForWorktree: (worktreeId: string, delta: number) => void;
  /** Toggle the master-detail split orientation for a specific worktree's tools pane. */
  setMasterDetailVertical: (worktreeId: string, vertical: boolean) => void;
  /** Show/hide the Files tool's file-tree column. */
  toggleFileTree: () => void;
  bumpTerminalFont: (delta: number) => void;
  resetTerminalFont: () => void;
  toggleLeftSidebarCollapsed: () => void;
  setLeftSidebarWidthPx: (px: number) => void;
  setMobileSidebarOpen: (open: boolean) => void;
  toggleInactiveWorktreesFilter: () => void;
  toggleAgentStatusBorders: () => void;
  toggleThemeAgentTerminals: () => void;
  clearWorkspaceSelection: () => void;
  toggleDotFiles: () => void;
  patchSessionState: (sessionId: string, state: SessionState) => void;
  syncSessionsFromApi: (sessions: Session[], opts?: { prune?: boolean }) => void;
  markSessionAttachPending: (sessionId: string) => void;
  markSessionAttached: (sessionId: string) => void;
  clearSessionAttach: (sessionId: string) => void;

  /**
   * Drag-reorder state: scopeKey -> ordered list of item ids.
   *
   * As of Part 03 Phase 2, regular (unpinned) per-worktree/per-project scopes
   * (`tabs:*`, `worktrees:${projectId}`, `direct:${projectId}`) are ordered by
   * the server's real numeric `sortOrder` column instead — see
   * `computeNewSortOrder` below. This map now ONLY holds the pinned sub-lists,
   * which stay on the old local-only mechanism because the server's
   * `sortOrder` column is scoped per-worktree/per-project and cannot express a
   * cross-project pinned order (see plan Decision 1 exception):
   *   - `pinned-all` — the combined pinned list of worktrees and direct
   *     sessions (their own reorderable scope, independent of pin recency — see LeftSidebar).
   * Missing/unknown ids (id not yet dragged) are appended in their natural
   * order by callers — this map only needs to hold the ids the user has
   * actually dragged. The merge helper for this (formerly `applySortOrder`,
   * exported from here) now lives privately in `LeftSidebar.tsx`, the only
   * remaining consumer, since it's scoped to the pinned sub-lists only.
   */
  sortOrders: Record<string, string[]>;
  setSortOrder: (scopeKey: string, orderedIds: string[]) => void;

  /** Saved workspace layouts, keyed by WorkspaceDoc.id. */
  workspaceDocs: Record<string, WorkspaceDoc>;
  /** Display order of workspace ids for a given scope key (e.g. `workspaces:${worktreeId}`) — mirrors the existing `sortOrders` client-only-reorder pattern (see line 142/395). */
  workspaceOrder: Record<string, string[]>;
  createWorkspace: (contextKey: string, name: string, mode: "tiled" | "free") => string;
  renameWorkspace: (id: string, name: string) => void;
  deleteWorkspace: (id: string) => void;
  updateWorkspaceDoc: (id: string, patch: Partial<Omit<WorkspaceDoc, "id" | "contextKey">>) => void;
  /**
   * Insert a new tile into a saved WorkspaceDoc, splitting off its last tile
   * (same split-target+side model as `WorkspaceCanvas.tsx`'s "Add tile"
   * picker, Decision 8 — single insert implementation, not a parallel one).
   * A no-op if `docId` doesn't resolve to a doc. Used by both the manual
   * "Add tile" flow and the Phase 4c `session:created` auto-insert listener.
   */
  insertTileIntoWorkspaceDoc: (
    docId: string,
    kind: TileKind,
    sessionId?: string,
    tileWorktreeId?: string,
  ) => void;
  /**
   * `insertTileIntoWorkspaceDoc`'s scratch-canvas twin — insert into
   * `layoutByWorktree[worktreeId].scratchCanvas`. A no-op if that worktree has
   * no scratch canvas yet (nothing to insert next to; the seed effect in
   * WorkspaceCanvas will build one from live panes when the canvas is opened).
   *
   * `tileWorktreeId` MAY differ from `worktreeId`: a child agent spawned into a
   * NEW worktree (`vst worktree create`) still auto-inserts next to its parent's
   * tile, in the parent's canvas. That deliberately relaxes the scratch canvas's
   * "single-worktree only" convention for auto-inserted children, using the
   * same cross-worktree tile rendering saved workspaces already support.
   */
  insertTileIntoScratchCanvas: (
    worktreeId: string,
    kind: TileKind,
    sessionId?: string,
    tileWorktreeId?: string,
  ) => void;
  /**
   * Removes every `tools` tile targeting `worktreeId` from every scratch canvas
   * and every saved workspace doc. The worktree-deletion counterpart to
   * `removeTilesForSession` — tools tiles carry no `sessionId`, so the
   * session-keyed sweep can never reach them.
   */
  removeToolsTilesForWorktree: (worktreeId: string) => void;
  /**
   * Repoint every tile (scratch canvas + every saved workspace doc)
   * referencing `fromSessionId` to `toSessionId` — a reset's replacement
   * taking the archived session's exact place, same tile id/position.
   * Also swaps the id in every project's open direct-agent tab set and, unless
   * `followSelection` is false (a reconnect refresh resolving an old chain —
   * the user may be deliberately viewing the archived session), follows
   * `activeSessionId`/`lastSessionByWorktree`. A no-op (identity-preserving) for canvases with no matching tile.
   */
  relinkSessionTiles: (
    fromSessionId: string,
    toSessionId: string,
    opts?: { followSelection?: boolean },
  ) => void;
  /**
   * Removes every tile (scratch canvas + every saved workspace doc)
   * referencing `sessionId` — the explicit-deletion counterpart to
   * `relinkSessionTiles` above (a session that's gone for good, not
   * superseded by a replacement). Also clears `activeSessionId`/
   * `activeTerminalSessionId` and any `lastSessionByWorktree`/
   * `lastTerminalByWorktree` entry equal to `sessionId` — the same
   * reactive-sync-gap bug class as `setActiveWorktree`'s exited-session
   * fallback fix, cheap to fix alongside the tile cleanup this action
   * already does. A no-op (identity-preserving) when nothing matched.
   *
   * When `activeSessionId` is cleared because it pointed at the deleted
   * session, `remainingSessions` (the deleted session's worktree's other
   * sessions, if the caller has them) is used to fall back to that
   * worktree's main-slot agent session — same fallback shape as
   * `setActiveWorktree`'s main-slot step — rather than leaving the pane bare.
   *
   * For a DELETED DIRECT agent (`activeWorktreeId == null`), `remainingSessions`
   * holds the same-project direct sessions (post-deletion) and `closed` carries
   * the deleted `Session` object; the fallback re-selects the neighbor in tab
   * order (`pickNextDirectAgent`) instead of the worktree main-slot rule. When
   * `closed` is absent (a reconnect safety-net call that has no post-deletion
   * Session), the direct fallback degrades to `pickFirstDirectAgent`.
   */
  removeTilesForSession: (sessionId: string, remainingSessions?: Session[], closed?: Session) => void;
  reorderWorkspace: (scopeKey: string, orderedIds: string[]) => void;
  setActiveWorkspace: (worktreeId: string, workspaceId: string | null) => void;
  setLayoutMode: (worktreeId: string, mode: "classic" | "workspace") => void;
  /** Create-or-patch this worktree's transient (unsaved) canvas geometry. */
  updateScratchCanvas: (worktreeId: string, patch: Partial<CanvasGeometry>) => void;
  /** Drop the transient canvas (e.g. after "Save as workspace" promoted it). */
  clearScratchCanvas: (worktreeId: string) => void;
}

/** Starting point for a freshly-entered transient canvas. */
export const EMPTY_CANVAS_GEOMETRY: CanvasGeometry = {
  mode: "free",
  tiles: [],
  tree: null,
  freeRects: {},
};

/**
 * Pure tile-insert core, shared by BOTH `WorkspaceCanvas.tsx`'s "Add tile"
 * picker (manual) and `insertTileIntoWorkspaceDoc` below (Phase 4c's
 * `session:created` auto-insert) — agent-interaction-workspaces/04-workspaces
 * Decision 8: one implementation, not two divergent ones, so a manually- and
 * an auto-inserted tile behave identically. Splits off the canvas's LAST
 * tile (side "right") in tiled mode; cascades a new free-rect in free mode.
 * Returns a NEW `CanvasGeometry`-shaped patch — never mutates `canvas`.
 *
 * `sameWorktreeId`: the tile's own `worktreeId` is only stamped when it
 * differs from this — keeps same-context tiles byte-identical to the
 * pre-cross-context tile shape (pass the viewed worktreeId for the scratch-
 * canvas case, or the doc's own `contextKey` for a saved-doc case).
 */
export function insertTileIntoCanvas(
  canvas: CanvasGeometry,
  kind: TileKind,
  sessionId?: string,
  tileWorktreeId?: string,
  sameWorktreeId?: string,
): CanvasGeometry {
  const id = randomId();
  const tile: TileSpec = { id, kind, sessionId };
  if (tileWorktreeId && tileWorktreeId !== sameWorktreeId) tile.worktreeId = tileWorktreeId;
  const nextTiles = [...canvas.tiles, tile];
  if (canvas.mode === "tiled") {
    let nextTree: LayoutNode | null;
    if (!canvas.tree || canvas.tiles.length === 0) {
      nextTree = insertPane(null, null, "right", id);
    } else {
      const lastTileId = canvas.tiles[canvas.tiles.length - 1]!.id;
      const targetLeafId = findLeafId(canvas.tree, lastTileId);
      nextTree = insertPane(canvas.tree, targetLeafId, "right", id);
    }
    return { ...canvas, tiles: nextTiles, tree: nextTree };
  }
  const cascade = canvas.tiles.length;
  const rect: FreeRect = { x: 6 + (cascade % 5) * 5, y: 6 + (cascade % 5) * 5, w: 42, h: 42 };
  return { ...canvas, tiles: nextTiles, freeRects: { ...canvas.freeRects, [id]: rect } };
}

/**
 * Pure tile-remove core — the inverse of `insertTileIntoCanvas` above, and the
 * single implementation shared by `WorkspaceCanvas.tsx`'s tile-close button
 * and the store's `toggleWorktreeToolsTile` action, so both stay in sync on
 * tree/free-rect cleanup instead of drifting into two divergent removals.
 * Returns a NEW `CanvasGeometry` — never mutates `canvas`. Callers that track
 * a fullscreen-tile id locally (WorkspaceCanvas's `fullscreenTileId` state)
 * are responsible for reconciling it themselves afterwards — this function
 * has no way to reach component-local React state.
 */
export function removeTileFromCanvas(canvas: CanvasGeometry, tileId: string): CanvasGeometry {
  const nextTiles = canvas.tiles.filter((t) => t.id !== tileId);
  const nextFreeRects = { ...canvas.freeRects };
  delete nextFreeRects[tileId];
  // Prune the layout tree UNCONDITIONALLY, not just in "tiled" mode: a canvas
  // in "free" mode can still carry a tree (from a previous tiled session), and
  // `tiles`/`tree` are expected to stay mutually consistent regardless of
  // current mode — anything that reads `tree` (e.g. `insertTileIntoCanvas`'s
  // `findLeafId` lookup) shouldn't have to special-case "mode was free when
  // this tile was removed" to avoid resolving a leaf for an already-gone tile.
  const leafId = findLeafId(canvas.tree, tileId);
  const nextTree = leafId ? removePane(canvas.tree, leafId) : canvas.tree;
  return { ...canvas, tiles: nextTiles, freeRects: nextFreeRects, tree: nextTree };
}

/**
 * Repoint every tile referencing `fromSessionId` to `toSessionId` — same tile
 * id, same position/geometry, just a different session behind it (a reset's
 * replacement taking the archived session's exact place). Returns the SAME
 * `canvas` reference when nothing matched, so callers can skip a `set()` for
 * canvases this reset didn't touch.
 */
export function relinkSessionInCanvas(
  canvas: CanvasGeometry,
  fromSessionId: string,
  toSessionId: string,
): CanvasGeometry {
  if (!canvas.tiles.some((t) => t.sessionId === fromSessionId)) return canvas;
  return {
    ...canvas,
    tiles: canvas.tiles.map((t) => (t.sessionId === fromSessionId ? { ...t, sessionId: toSessionId } : t)),
  };
}

/**
 * Removes every tile referencing `sessionId` from `canvas` — the
 * explicit-deletion counterpart to `relinkSessionInCanvas` above. Returns
 * the SAME `canvas` reference when nothing matched, mirroring
 * `relinkSessionInCanvas`'s no-op shape so callers can skip a `set()` for
 * canvases this deletion didn't touch.
 */
export function removeTilesForSessionInCanvas(canvas: CanvasGeometry, sessionId: string): CanvasGeometry {
  const matching = canvas.tiles.filter((t) => t.sessionId === sessionId);
  if (matching.length === 0) return canvas;
  let next = canvas;
  for (const tile of matching) {
    next = removeTileFromCanvas(next, tile.id);
  }
  return next;
}

/**
 * Every {oldId, finalId} pair still needing a relink, from a flat sessions
 * list. Walks multi-hop chains (a double reset while offline produces
 * A.supersededBy=B, B.supersededBy=C) to the FINAL live id — relinking to an
 * intermediate hop that is itself archived would just move the bug.
 */
export function resolveSupersededChains(
  sessions: Array<{ id: string; supersededBy?: string | null }>,
): Array<{ oldId: string; finalId: string }> {
  const supersededBy = new Map(
    sessions.filter((s) => s.supersededBy != null).map((s) => [s.id, s.supersededBy as string]),
  );
  const result: Array<{ oldId: string; finalId: string }> = [];
  for (const oldId of supersededBy.keys()) {
    const seen = new Set<string>();
    let finalId = oldId;
    while (supersededBy.has(finalId) && !seen.has(finalId)) {
      seen.add(finalId);
      finalId = supersededBy.get(finalId)!;
    }
    if (finalId !== oldId) result.push({ oldId, finalId });
  }
  return result;
}

/**
 * Every saved WorkspaceDoc that currently tiles `sessionId` (agent-
 * interaction-workspaces/04-workspaces Phase 4c, Research "Client-side
 * auto-insert target"). `workspaceDocs` is already a flat, global map
 * regardless of Phase 3's detachment status — this scan doesn't care whether
 * a matched doc is "the active one" or not, it just finds every match.
 */
export function findWorkspacesTilingSession(
  sessionId: string,
  workspaceDocs: Record<string, WorkspaceDoc>,
): WorkspaceDoc[] {
  return Object.values(workspaceDocs).filter((doc) => doc.tiles.some((t) => t.sessionId === sessionId));
}

/**
 * The scratch-canvas counterpart to `findWorkspacesTilingSession` — every
 * worktree whose TRANSIENT canvas currently tiles `sessionId`. Returns
 * worktree ids (the scratch canvas's key), not canvases.
 *
 * The everyday canvas mode is a scratch canvas, not a saved doc, so without
 * this the `parentSessionId` auto-insert only ever fired for saved workspaces —
 * i.e. essentially never in normal use.
 */
export function findScratchCanvasesTilingSession(
  sessionId: string,
  layoutByWorktree: Record<string, WorktreeLayout>,
): string[] {
  const ids: string[] = [];
  for (const [worktreeId, layout] of Object.entries(layoutByWorktree)) {
    if (layout.scratchCanvas?.tiles.some((t) => t.sessionId === sessionId)) ids.push(worktreeId);
  }
  return ids;
}

/**
 * Removes every `tools` tile targeting `worktreeId` from `canvas`. The
 * worktree-scoped analogue of `removeTilesForSessionInCanvas` — a tools tile
 * has no `sessionId`, so session-keyed cleanup can never reach it, and a
 * deleted worktree's tools tile would otherwise linger as an empty ghost.
 *
 * `viewedWorktreeId` supplies the same `tile.worktreeId ?? <canvas's own
 * worktree>` fallback WorkspaceCanvas uses to resolve a tools tile's pane key.
 * Returns the SAME `canvas` reference when nothing matched.
 */
export function removeToolsTilesForWorktreeInCanvas(
  canvas: CanvasGeometry,
  worktreeId: string,
  viewedWorktreeId: string,
): CanvasGeometry {
  const matching = canvas.tiles.filter(
    (t) => t.kind === "tools" && (t.worktreeId ?? viewedWorktreeId) === worktreeId,
  );
  if (matching.length === 0) return canvas;
  let next = canvas;
  for (const tile of matching) next = removeTileFromCanvas(next, tile.id);
  return next;
}

/**
 * Compute the moved item's new fractional `sortOrder` value from the real
 * `sortOrder` of its new neighbors (server-backed drag-reorder — Decision 1).
 *
 *  - No neighbors at all (only item in the scope) -> 0
 *  - No previous neighbor (now first) -> next - 1
 *  - No next neighbor (now last) -> prev + 1
 *  - Between two neighbors -> their midpoint
 */
export function computeNewSortOrder(
  prevSortOrder: number | undefined,
  nextSortOrder: number | undefined,
): number {
  if (prevSortOrder == null && nextSortOrder == null) return 0; // only item in the scope
  if (prevSortOrder == null) return nextSortOrder! - 1; // now first
  if (nextSortOrder == null) return prevSortOrder + 1; // now last
  return (prevSortOrder + nextSortOrder) / 2; // between two neighbors
}

const initial = {
  layoutByWorktree: {} as Record<string, WorktreeLayout>,
  activeProjectId: null as string | null,
  activeWorktreeId: null as string | null,
  activeDirectContextId: null as string | null,
  activeVibeContextId: null as string | null,
  activeSessionId: null as string | null,
  activeTerminalSessionId: null as string | null,
  activeFilePath: null as string | null,
  pendingLineTarget: null as LineTarget | null,
  peekFile: null as PeekFileValue | null,
  backStack: {} as Record<string, PeekEntry[]>,
  forwardStack: {} as Record<string, PeekEntry[]>,
  openFileTabsByWorktree: {} as Record<string, string[]>,
  activeFileTabIdxByWorktree: {} as Record<string, number>,
  focusedPane: null as string | null,
  vcsSelectedCommitByWorktree: {} as Record<string, { sha: string; submodule?: string } | null>,
  vcsSidebarVisibleByWorktree: {} as Record<string, boolean>,
  devicesListVisible: true,
  lastFileByWorktree: {} as Record<string, string>,
  fileScrollByKey: {} as Record<string, number | { lineIndex: number; offsetInRow: number }>,
  showDotFiles: true,
  sessionStates: {} as Record<string, SessionState>,
  lastSessionByWorktree: {} as Record<string, string>,
  lastAgentByProject: {} as Record<string, string>,
  lastTerminalByWorktree: {} as Record<string, string>,
  diffScopeByWorktree: {} as Record<string, DiffScope>,
  diffLayoutMode: "inline" as "inline" | "side-by-side",
  treeScopeByWorktree: {} as Record<string, "local" | "branch">,
  compareBaseByWorktree: {} as Record<string, CompareBase>,
  filesLeftPaneMode: {} as Record<string, FilesLeftPaneMode>,
  filesLeftPaneWidthByWorktree: {} as Record<string, number>,
  filesLeftPaneHeightByWorktree: {} as Record<string, number>,
  listSizeByContext: {} as Record<string, { w?: number; h?: number }>,
  pendingReferencesQuery: null as PendingReferencesQuery | null,
  pendingTextSearch: null as PendingTextSearch | null,
  browserByContext: loadBrowserNavs(),
  pendingRender: null as { scopeId: string; path: string; seq: number } | null,
  searchFocusSeq: {} as Record<string, number>,
  previewFontScale: 1,
  previewFontScaleByWorktree: {} as Record<string, number>,
  fileTreeVisible: true,
  terminalFontScale: 1,
  terminalLineHeight: 1 as 1 | 1.1,
  leftSidebarCollapsed: false,
  leftSidebarWidthPx: 220,
  hideInactiveWorktrees: true,
  projectClickBehaviour: "dashboard" as "dashboard" | "focus",
  cliOpenTarget: "new" as "new" | "this",
  recentCount: 5 as 5 | 10 | "all",
  recentHidden: false,
  shortcutOverrides: {} as Partial<Record<CommandId, Chord>>,
  sidebarFocusProjectId: readWindowValue(SIDEBAR_FOCUS_KEY),
  sidebarNarrowFolded: readWindowValue(SIDEBAR_FOLD_KEY) === "1",
  appDialog: null as AppDialogRequest | null,
  machine: null as Machine | null,
  showAgentStatusBorders: false,
  themeAgentTerminals: true,
  mobileSidebarOpen: false,
  revealSeq: 0,
  lastContentOpen: null,
  revealContextId: null as string | null,
  pendingTreeReveal: null as { contextId: string; path: string; seq: number } | null,
  pendingTileFocus: null as { docId: string; tileId: string; seq: number } | null,
  sessionAttachState: {} as Record<string, "pending" | "attached">,
  workspacePaneFullscreen: null as WorkspacePaneFullscreen | null,
  layoutTransitionHint: null as LayoutTransitionHint | null,
  sortOrders: {} as Record<string, string[]>,
  workspaceDocs: {} as Record<string, WorkspaceDoc>,
  workspaceOrder: {} as Record<string, string[]>,
};

let layoutTransitionTimer: ReturnType<typeof setTimeout> | null = null;

/** Demo hard-reset: cancel a pending layout-transition hint timer. */
export function __resetForDemo(): void {
  if (layoutTransitionTimer) clearTimeout(layoutTransitionTimer);
  layoutTransitionTimer = null;
}

// Per-key FIFO for durable open-file calls: the daemon must see them in issue
// order or an in-place `replaces` can miss. A failed call never blocks the chain.
const durableChains = new Map<string, Promise<unknown>>();
function enqueueDurable(key: string, fn: () => Promise<unknown>): void {
  const prev = durableChains.get(key);
  const run = (): Promise<unknown> => {
    try {
      return Promise.resolve(fn());
    } catch (e) {
      return Promise.reject(e);
    }
  };
  // Idle chain: issue synchronously (same timing as the old fire-and-forget).
  const tail: Promise<unknown> = (prev ? prev.then(run) : run()).catch(() => undefined);
  durableChains.set(key, tail);
  void tail.then(() => {
    if (durableChains.get(key) === tail) durableChains.delete(key);
  });
}

/** The open-files entry a preview open may overwrite, or -1 to append. */
type PreviewSlot = (contextId: string, tabs: string[], activeIdx: number) => number;
const activeSlot: PreviewSlot = (_contextId, tabs, idx) => (idx >= 0 && idx < tabs.length ? idx : -1);
let previewSlot = activeSlot;
/** `contentBridge` narrows it for split layouts, so a preview never overwrites a pinned file's entry. */
export function setPreviewSlot(next: PreviewSlot | null): void {
  previewSlot = next ?? activeSlot;
}

/**
 * `activate:false` open: keep the file as a tab (and as the context's remembered file) without touching the
 * visible slot, history or any line jump. `nextTabs` is given only when the tab is new.
 */
function recordTabWithoutActivating(s: WorkspaceState, worktreeId: string, path: string, idx: number, nextTabs?: string[]): Partial<WorkspaceState> {
  return {
    ...(nextTabs ? { openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [worktreeId]: nextTabs } } : {}),
    activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: idx },
    lastFileByWorktree: { ...s.lastFileByWorktree, [worktreeId]: path },
  };
}

export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set, get) => {
      const layoutKey = contextKey;

      /** Snapshot current peek-or-committed state onto backStack, clear forwardStack. */
      function recordHistoryEntry(
        s: WorkspaceState,
        key: string,
      ): {
        backStack: Record<string, PeekEntry[]>;
        forwardStack: Record<string, PeekEntry[]>;
      } {
        if (!key) {
          return { backStack: s.backStack, forwardStack: s.forwardStack };
        }
        let entry: PeekEntry | null = null;
        if (s.peekFile) {
          entry = { kind: "peek", value: s.peekFile };
        } else if (s.activeFilePath) {
          entry = {
            kind: "committed",
            worktreeId: key,
            path: s.activeFilePath,
            line: s.pendingLineTarget?.line ?? null,
          };
        }
        const curBack = s.backStack[key] ?? [];
        const nextBack = entry ? [...curBack, entry] : curBack;
        return {
          backStack: { ...s.backStack, [key]: nextBack },
          forwardStack: { ...s.forwardStack, [key]: [] },
        };
      }

      /**
       * Wrap a toggle action's state patch so the SAME `set` also raises the
       * transition hint (the render that applies the new layout must already
       * see it), then schedule its auto-clear. Only explicit toggle actions
       * may call this — see `layoutTransitionHint`.
       */
      function withTransitionHint(
        kind: LayoutTransitionHint,
        patch: Partial<WorkspaceState>,
      ): Partial<WorkspaceState> {
        if (layoutTransitionTimer != null) clearTimeout(layoutTransitionTimer);
        layoutTransitionTimer = setTimeout(() => {
          layoutTransitionTimer = null;
          set({ layoutTransitionHint: null });
        }, LAYOUT_TRANSITION_HINT_MS);
        return { ...patch, layoutTransitionHint: kind };
      }

      /** Context switches must never inherit a still-live hint from a toggle
       *  that happened just before them. */
      function clearTransitionHint(): Partial<WorkspaceState> {
        if (layoutTransitionTimer != null) {
          clearTimeout(layoutTransitionTimer);
          layoutTransitionTimer = null;
        }
        return { layoutTransitionHint: null };
      }

      /** Patch the active context's layout, falling back to defaults. */
      function patchLayout(
        s: WorkspaceState,
        patch: Partial<WorktreeLayout>,
      ): Partial<WorkspaceState> {
        const key = layoutKey(s);
        if (!key) return s;
        const cur = s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT;
        return {
          layoutByWorktree: {
            ...s.layoutByWorktree,
            [key]: { ...cur, ...patch },
          },
        };
      }

      /**
       * Shared reveal core for `revealReferences` / `revealToolsPane`: panel flags
       * for `key`'s own layout, a guarded canvas tools tile, pane fullscreen
       * cleared unless it is already the tools pane, phone sidebar closed.
       * `hint` mirrors the original condition (split mode, pane was hidden).
       */
      function revealToolsPatch(
        s: WorkspaceState,
        key: string | null,
        tab: ToolTab,
      ): { patch: Partial<WorkspaceState>; hint: boolean } {
        const cur = key
          ? (s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT)
          : DEFAULT_WORKTREE_LAYOUT;
        const nextLayout: WorktreeLayout = { ...cur, toolPanelVisible: true, toolPanelTab: tab };
        if (cur.layoutMode === "workspace" && cur.scratchCanvas) {
          const hasTile = cur.scratchCanvas.tiles.some(
            (t) => t.kind === "tools" && (t.worktreeId ?? key) === key,
          );
          if (!hasTile && key) {
            nextLayout.scratchCanvas = insertTileIntoCanvas(cur.scratchCanvas, "tools", undefined, key, key);
          }
        }
        const patch: Partial<WorkspaceState> = {
          layoutByWorktree: key ? { ...s.layoutByWorktree, [key]: nextLayout } : s.layoutByWorktree,
          // A fullscreen tools pane already shows it; any other fullscreen covers it.
          workspacePaneFullscreen: s.workspacePaneFullscreen === "tools" ? "tools" : null,
          mobileSidebarOpen: false,
          revealSeq: s.revealSeq + 1,
          revealContextId: key,
        };
        return { patch, hint: cur.layoutMode !== "workspace" && !cur.toolPanelVisible };
      }

      /** Every action that brings something to the front calls this with the context it opened it in. */
      const noteContentOpened = (contextId: string | null) => {
        if (contextId) set((s) => ({ lastContentOpen: { contextId, seq: (s.lastContentOpen?.seq ?? 0) + 1 } }));
      };

      return {
        ...initial,
        toggleToolPanel: () =>
          set((s) => {
            const key = layoutKey(s);
            const cur = key
              ? (s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT)
              : DEFAULT_WORKTREE_LAYOUT;
            const next = patchLayout(s, { toolPanelVisible: !cur.toolPanelVisible });
            // Leaving fullscreen if we just hid the panel that was maximized.
            if (cur.toolPanelVisible && s.workspacePaneFullscreen === "tools") {
              return withTransitionHint("split", { ...next, workspacePaneFullscreen: null });
            }
            return withTransitionHint("split", next);
          }),
        setToolPanelTab: (tab) => {
          noteContentOpened(layoutKey(get()));
          set((s) => patchLayout(s, { toolPanelTab: tab, toolPanelVisible: true }));
        },
        toggleTerminalDock: () =>
          set((s) => {
            const key = layoutKey(s);
            const cur = key
              ? (s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT)
              : DEFAULT_WORKTREE_LAYOUT;
            const next = patchLayout(s, { terminalDockVisible: !cur.terminalDockVisible });
            if (cur.terminalDockVisible && s.workspacePaneFullscreen === "terminal") {
              return withTransitionHint("split", { ...next, workspacePaneFullscreen: null });
            }
            return withTransitionHint("split", next);
          }),
        closeTerminalDock: (key) =>
          set((s) => {
            const cur = s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT;
            if (!cur.terminalDockVisible) return s;
            const next: Partial<WorkspaceState> = {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [key]: { ...cur, terminalDockVisible: false },
              },
            };
            // Fullscreen belongs to the ACTIVE context only.
            if (key === layoutKey(s) && s.workspacePaneFullscreen === "terminal") {
              return withTransitionHint("split", { ...next, workspacePaneFullscreen: null });
            }
            return withTransitionHint("split", next);
          }),
        toggleToolSplitOrientation: (effectiveOrientation) =>
          set((s) => {
            const key = layoutKey(s);
            const cur = key
              ? (s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT)
              : DEFAULT_WORKTREE_LAYOUT;
            const from = effectiveOrientation ?? cur.toolSplitOrientation;
            const next = from === "horizontal" ? "vertical" : "horizontal";
            return withTransitionHint(
              "split",
              patchLayout(s, { toolSplitOrientation: next, toolSplitOrientationUserSet: true }),
            );
          }),
        toggleCanvasToolbar: () =>
          set((s) => {
            const key = layoutKey(s);
            const cur = key
              ? (s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT)
              : DEFAULT_WORKTREE_LAYOUT;
            return patchLayout(s, { canvasToolbarVisible: !cur.canvasToolbarVisible });
          }),
        // A worktree's classic canvas is ALWAYS its own scratch canvas (a
        // worktree never binds to a saved WorkspaceDoc — see
        // WorkspaceCanvas.tsx's module doc); this only ever targets
        // `scratchCanvas`, never `workspaceDocs`.
        toggleWorktreeToolsTile: () =>
          set((s) => {
            const key = layoutKey(s);
            if (!key) return s;
            const cur = s.layoutByWorktree[key] ?? DEFAULT_WORKTREE_LAYOUT;
            const canvas = cur.scratchCanvas;
            // Nothing to toggle before the canvas has been seeded (e.g. a
            // click landing before WorkspaceCanvas's seed effect commits) —
            // no-op rather than creating a canvas containing only a tools
            // tile, which would starve the seed effect of ever running.
            if (!canvas) return s;
            // Same fallback resolution WorkspaceCanvas itself uses for
            // `placedToolWorktrees`/`paneKeyForTile` (tile.worktreeId ??
            // the worktree this canvas is being viewed in) — must match, or
            // this can add a second tools tile sharing one pane key/outlet.
            const existing = canvas.tiles.find(
              (t) => t.kind === "tools" && (t.worktreeId ?? key) === key,
            );
            const nextCanvas = existing
              ? removeTileFromCanvas(canvas, existing.id)
              : insertTileIntoCanvas(canvas, "tools", undefined, key, key);
            return {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [key]: { ...cur, scratchCanvas: nextCanvas },
              },
            };
          }),
        setActiveWorktree: (projectId, worktreeId, sessions) => {
          set((s) => {
            // Idempotency: if re-tapping the same worktree with an active session, no-op
            // — EXCEPT that a global `activeFilePath` left behind by another
            // context (e.g. a project/direct view opened since, with this
            // worktree id still persisted as active) must not leak in: if it
            // isn't one of THIS worktree's tabs, restore this worktree's own
            // active tab instead (L7 — otherwise the preview shows "File not
            // found" and the gutter poll 404s forever).
            if (worktreeId === s.activeWorktreeId && s.activeSessionId != null) {
              return reconcileActiveFileForContext(s, worktreeId) ?? s;
            }

            // Compute default agent session via the shared pick helper
            // (explicit none here; last-known → main → first tab-visible agent).
            // The last-known id only "wins" if it's still a LIVE, tab-visible
            // agent — `state !== "exited"` — not merely still present in the
            // list: a session that died naturally (never explicitly deleted)
            // stays in `sessions` with `state: "exited"` forever, and without
            // this guard it would permanently win the fallback over the main
            // agent (Requirement 4a). `archivedAt`/`supersededBy` staleness
            // is a separate class already handled by `relinkSessionTiles`'s
            // chain resolution — and by `pickWorktreeAgent`'s tab-visibility
            // filter (Requirement 4c).
            const lastInWorktree = s.lastSessionByWorktree[worktreeId];
            const agents = sessions?.filter((ss) => ss.type === "agent") ?? [];
            const defaultSessionId = pickWorktreeAgent(agents, { lastId: lastInWorktree });

            // Compute default terminal session: lastTerminalByWorktree → first terminal → null.
            // Same `state !== "exited"` guard, same bug class (Requirement 4b).
            let defaultTerminalId: string | null = null;
            const terminals = sessions?.filter((ss) => ss.type === "terminal");
            const lastTerm = s.lastTerminalByWorktree[worktreeId];
            if (lastTerm && terminals?.some((ss) => ss.id === lastTerm && ss.state !== "exited")) {
              defaultTerminalId = lastTerm;
            } else if (terminals) {
              defaultTerminalId = terminals[0]?.id ?? null;
            }

            // Restore active file from the per-worktree tab array (D9).
            const wtTabs = s.openFileTabsByWorktree[worktreeId] ?? [];
            const wtIdx = s.activeFileTabIdxByWorktree[worktreeId] ?? -1;
            const restoredFile = wtIdx >= 0 ? (wtTabs[wtIdx] ?? null) : null;

            return {
              activeProjectId: projectId,
              activeWorktreeId: worktreeId,
              activeVibeContextId: null,
              activeSessionId: defaultSessionId,
              activeTerminalSessionId: defaultTerminalId,
              activeFilePath: restoredFile,
              peekFile: null,
              pendingLineTarget: null,
              ...clearTransitionHint(),
            };
          });
          // Durable-state seeding (Phase 7): merge any daemon-known open files
          // not already in the local tab array (append, don't clobber tab order).
          void (async () => {
            try {
              const { paths } = await api.listOpenFiles(worktreeId, "worktree");
              useWorkspaceStore.setState((s) => {
                const current = s.openFileTabsByWorktree[worktreeId] ?? [];
                const merged = [...current];
                for (const p of paths) {
                  if (!merged.includes(p)) merged.push(p);
                }
                if (merged.length === current.length) return s;
                return {
                  openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [worktreeId]: merged },
                };
              });
            } catch {
              // Best-effort — a missing worktree or network error is not fatal.
            }
          })();
        },
        setActiveVibeContext: (vibeId) => {
          set((s) => {
            // Called again on every tab change: it must not reset a line jump or peek of this Vibe.
            if (vibeId != null && s.activeVibeContextId === vibeId) return {};
            if (vibeId == null) return s.activeVibeContextId == null ? {} : { activeVibeContextId: null, peekFile: null, pendingLineTarget: null };
            const tabs = s.openFileTabsByWorktree[vibeId] ?? [];
            const idx = s.activeFileTabIdxByWorktree[vibeId] ?? -1;
            return {
              activeVibeContextId: vibeId,
              activeWorktreeId: null,
              activeDirectContextId: null,
              activeFilePath: idx >= 0 ? (tabs[idx] ?? null) : null,
              peekFile: null,
              pendingLineTarget: null,
              ...clearTransitionHint(),
            };
          });
        },

        // Restore the last file for this project context, mirroring what
        // setActiveWorktree does for worktrees. Entering a direct session used
        // to leave activeFilePath at whatever the previous context had.
        setActiveDirectContext: (projectId) => {
          set((s) => {
            if (projectId == null) {
              return { activeDirectContextId: null, peekFile: null, pendingLineTarget: null, ...clearTransitionHint() };
            }
            // Restore from tab array, same as setActiveWorktree (D11).
            const dcTabs = s.openFileTabsByWorktree[projectId] ?? [];
            const dcIdx = s.activeFileTabIdxByWorktree[projectId] ?? -1;
            const restoredFile = dcIdx >= 0 ? (dcTabs[dcIdx] ?? null) : null;
            return {
              activeDirectContextId: projectId,
              activeVibeContextId: null,
              activeFilePath: restoredFile,
              peekFile: null,
              pendingLineTarget: null,
              ...clearTransitionHint(),
            };
          });
          if (projectId == null) return;
          // Durable-state seeding (Phase 7): merge any daemon-known open files
          // for this direct project context, same as setActiveWorktree.
          void (async () => {
            try {
              const { paths } = await api.listOpenFiles(projectId, "project");
              useWorkspaceStore.setState((s) => {
                const current = s.openFileTabsByWorktree[projectId] ?? [];
                const merged = [...current];
                for (const p of paths) {
                  if (!merged.includes(p)) merged.push(p);
                }
                if (merged.length === current.length) return s;
                return {
                  openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [projectId]: merged },
                };
              });
            } catch {
              // Best-effort — a missing project or network error is not fatal.
            }
          })();
        },
        // Decision 6: `/project/:id` is a single-project-filtered dashboard.
        // Selects a project as the active context and clears any worktree/
        // session selection so the filtered dashboard (DashboardPanel's
        // projectFilter) is the project's own view, not a nested worktree.
        selectProject: (projectId) =>
          set(() => ({
            activeProjectId: projectId,
            activeWorktreeId: null,
            activeVibeContextId: null,
            activeSessionId: null,
            activeDirectContextId: null,
            peekFile: null,
            pendingLineTarget: null,
            ...clearTransitionHint(),
          })),
        setActiveSession: (sessionId) =>
          set((s) => {
            // Decision 1: `sessionId` may be null (Project tab active) — don't
            // persist a null as the "last selected session" for this context.
            const key = sessionId == null ? null : layoutKey(s);
            const nextLast =
              key != null && sessionId != null
                ? { ...s.lastSessionByWorktree, [key]: sessionId }
                : s.lastSessionByWorktree;
            return { activeSessionId: sessionId, lastSessionByWorktree: nextLast };
          }),
        rememberProjectAgent: (projectId, sessionId) =>
          set((s) =>
            s.lastAgentByProject[projectId] === sessionId
              ? s
              : { lastAgentByProject: { ...s.lastAgentByProject, [projectId]: sessionId } },
          ),
        setActiveTerminalSession: (sessionId) =>
          set((s) => {
            const key = layoutKey(s);
            const nextLast =
              key != null
                ? { ...s.lastTerminalByWorktree, [key]: sessionId }
                : s.lastTerminalByWorktree;
            return { activeTerminalSessionId: sessionId, lastTerminalByWorktree: nextLast };
          }),
        // Keyed by layoutKey (worktree id, or the direct-session project id) —
        // NOT activeWorktreeId, which is always null for a direct session and
        // so silently dropped their open file from the restore map.
        // setActiveSession/setActiveTerminalSession above already do this.
        setActiveFile: (path, opts) => {
          // Compute key/scope from CURRENT state so the durable-sync calls
          // below resolve the same worktree/project scope `openFileTabNew` and
          // `closeFileTab` use. Mirror of Phase 7's fire-and-forget mirror: any
          // tab opened/closed through tree-navigation clicks must be reported to
          // the daemon's durable openFiles set, or the next `openFiles:changed`
          // WS event REPLACES the local list and silently deletes tabs the
          // daemon never learned about.
          const state = useWorkspaceStore.getState();
          const key = contextKey(state);
          const scope = scopeOfContext(state, key);
          if (path !== null) noteContentOpened(key);
          set((s) => {
            const history = key && !opts?.skipHistory ? recordHistoryEntry(s, key) : {};
            if (!key) return { ...history, activeFilePath: path, peekFile: null, pendingLineTarget: null };
            if (path === null) {
              // Close active tab (D2)
              const idx = s.activeFileTabIdxByWorktree[key] ?? -1;
              if (idx < 0) return { ...history, activeFilePath: null, peekFile: null, pendingLineTarget: null };
              const tabs = s.openFileTabsByWorktree[key] ?? [];
              const closingPath = tabs[idx];
              const nextTabs = tabs.filter((_, i) => i !== idx);
              const nextIdx = nextTabs.length === 0 ? -1 : Math.min(idx, nextTabs.length - 1);
              const newPath = nextIdx >= 0 ? (nextTabs[nextIdx] ?? null) : null;
              // Durable-state sync (Phase 7): report the closed path so the
              // daemon's view doesn't keep a tab the client closed.
              if (closingPath != null) {
                enqueueDurable(key, () => api.closeFileDurable(key, closingPath, scope));
              }
              return {
                ...history,
                activeFilePath: newPath,
                openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [key]: nextTabs },
                activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [key]: nextIdx },
                lastFileByWorktree: newPath != null ? { ...s.lastFileByWorktree, [key]: newPath } : s.lastFileByWorktree,
                peekFile: null,
                pendingLineTarget: null,
              };
            }
            // Replace active tab (tree-navigation intent)
            const tabs = s.openFileTabsByWorktree[key] ?? [];
            const idx = s.activeFileTabIdxByWorktree[key] ?? -1;
            // Already open in some tab → switch to it instead of writing the
            // same path into a second tab. Tab paths MUST stay unique: the tab
            // strip keys/identifies tabs by path, so a duplicate renders as a
            // dead "ghost" tab that can never be selected.
            const alreadyOpen = tabs.indexOf(path);
            if (alreadyOpen >= 0) {
              // Durable-state sync (Phase 7): still report the path as open so
              // the daemon keeps it in the set.
              enqueueDurable(key, () => api.openFileDurable(key, path, scope));
              return {
                ...history,
                activeFilePath: path,
                activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [key]: alreadyOpen },
                lastFileByWorktree: { ...s.lastFileByWorktree, [key]: path },
                peekFile: null,
                pendingLineTarget: null,
              };
            }
            let nextTabs: string[];
            let nextIdx: number;
            let replaced: string | undefined;
            const slot = previewSlot(key, tabs, idx);
            if (slot >= 0) {
              replaced = tabs[slot];
              nextTabs = tabs.map((t, i) => (i === slot ? path : t));
              nextIdx = slot;
            } else {
              nextTabs = [...tabs, path];
              nextIdx = nextTabs.length - 1;
            }
            // Durable-state sync (Phase 7): report the newly opened/replaced
            // path so `openFiles:changed` echoes don't wipe it. An in-place
            // replace passes the old path so the daemon swaps it (one request,
            // one echo) instead of leaking it in the durable set.
            enqueueDurable(key, () =>
              replaced !== undefined
                ? api.openFileDurable(key, path, scope, replaced)
                : api.openFileDurable(key, path, scope),
            );
            return {
              ...history,
              activeFilePath: path,
              openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [key]: nextTabs },
              activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [key]: nextIdx },
              lastFileByWorktree: { ...s.lastFileByWorktree, [key]: path },
              peekFile: null,
              pendingLineTarget: null,
            };
          });
        },
        openFileTabNew: (worktreeId, path, opts) => {
          const activate = opts?.activate ?? true;
          if (activate) noteContentOpened(worktreeId);
          const scope: FileScope =
            opts?.scope ?? scopeOfContext(useWorkspaceStore.getState(), worktreeId);
          set((s) => {
            const tabs = s.openFileTabsByWorktree[worktreeId] ?? [];
            const existingIdx = tabs.indexOf(path);
            if (existingIdx >= 0) {
              if (!activate) return recordTabWithoutActivating(s, worktreeId, path, existingIdx);
              const history = worktreeId ? recordHistoryEntry(s, worktreeId) : {};
              return {
                ...history,
                activeFilePath: path,
                activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: existingIdx },
                lastFileByWorktree: { ...s.lastFileByWorktree, [worktreeId]: path },
                peekFile: null,
                pendingLineTarget: null,
              };
            }
            const nextTabs = [...tabs, path];
            const nextIdx = nextTabs.length - 1;
            if (!activate) return recordTabWithoutActivating(s, worktreeId, path, nextIdx, nextTabs);
            const history = worktreeId ? recordHistoryEntry(s, worktreeId) : {};
            return {
              ...history,
              activeFilePath: path,
              openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [worktreeId]: nextTabs },
              activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: nextIdx },
              lastFileByWorktree: { ...s.lastFileByWorktree, [worktreeId]: path },
              peekFile: null,
              pendingLineTarget: null,
            };
          });
          // Durable-state sync (Phase 7): best-effort mirror to the daemon's
          // openFiles column so `vst files ls` reflects what the UI shows.
          enqueueDurable(worktreeId, () => api.openFileDurable(worktreeId, path, scope));
        },
        setActiveFilePathAtLine: (worktreeId, path, line, matchText, opts) => {
          const activate = opts?.activate ?? true;
          if (activate) noteContentOpened(worktreeId);
          const scope: FileScope =
            opts?.scope ?? scopeOfContext(useWorkspaceStore.getState(), worktreeId);
          set((s) => {
            const tabs = s.openFileTabsByWorktree[worktreeId] ?? [];
            const existingIdx = tabs.indexOf(path);
            const endLine = opts?.endLine != null && opts.endLine > line ? opts.endLine : undefined;
            const target: LineTarget = {
              worktreeId,
              path,
              line,
              matchText: matchText ?? null,
              ...(endLine != null ? { endLine } : {}),
              seq: nextJumpSeq(),
            };
            if (existingIdx >= 0) {
              if (!activate) {
                return recordTabWithoutActivating(s, worktreeId, path, existingIdx);
              }
              const history = worktreeId ? recordHistoryEntry(s, worktreeId) : {};
              return {
                ...history,
                activeFilePath: path,
                activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: existingIdx },
                lastFileByWorktree: { ...s.lastFileByWorktree, [worktreeId]: path },
                pendingLineTarget: target,
                peekFile: null,
              };
            }
            // Durable-state sync (Phase 7): search/quick-open jumps add a real
            // tab — report it so `openFiles:changed` echoes don't wipe it.
            enqueueDurable(worktreeId, () => api.openFileDurable(worktreeId, path, scope));
            const nextTabs = [...tabs, path];
            const nextIdx = nextTabs.length - 1;
            if (!activate) {
              return recordTabWithoutActivating(s, worktreeId, path, nextIdx, nextTabs);
            }
            const history = worktreeId ? recordHistoryEntry(s, worktreeId) : {};
            return {
              ...history,
              activeFilePath: path,
              openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [worktreeId]: nextTabs },
              activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: nextIdx },
              lastFileByWorktree: { ...s.lastFileByWorktree, [worktreeId]: path },
              pendingLineTarget: target,
              peekFile: null,
            };
          });
        },
        clearPendingLineTarget: () => set({ pendingLineTarget: null }),
        setPeekFile: (peek) => set({ peekFile: peek }),
        clearPeekFile: (opts) =>
          set((s) => {
            const currentSource = s.peekFile?.source ?? "search";
            if (opts?.ifSource && currentSource !== opts.ifSource) {
              return s;
            }
            return { peekFile: null };
          }),
        pushJump: (next) => {
          noteContentOpened(next.worktreeId || layoutKey(get()));
          set((s) => {
            const key = next.worktreeId || layoutKey(s) || "";
            const column = next.column ?? null;
            const endColumn = next.endColumn ?? null;
            const seq = nextJumpSeq();
            const peekValue: PeekFileValue = {
              worktreeId: next.worktreeId,
              path: next.path,
              line: next.line,
              matchText: next.matchText,
              column,
              endColumn,
              seq,
              source: next.source,
              ...(next.external ? { external: next.external } : {}),
            };

            // (a) if coalesce && peekFile?.source === next.source, replace peekFile in place, no stack push, no tab-check
            if (next.coalesce && s.peekFile?.source === next.source) {
              return { peekFile: peekValue };
            }

            // (b) else if openFileTabsByWorktree[worktreeId] already contains next.path and !next.external,
            // skip the peek slot entirely — call the existing tab-scroll logic instead (this path DOES record history,
            // since it's a discrete jump, not a roving step);
            const tabs = s.openFileTabsByWorktree[next.worktreeId] ?? [];
            if (!next.external && tabs.includes(next.path)) {
              const history = key ? recordHistoryEntry(s, key) : {};
              const existingIdx = tabs.indexOf(next.path);
              const target: LineTarget = {
                worktreeId: next.worktreeId,
                path: next.path,
                line: next.line,
                matchText: next.matchText ?? null,
                column,
                endColumn,
                seq,
              };
              return {
                ...history,
                activeFilePath: next.path,
                activeFileTabIdxByWorktree: {
                  ...s.activeFileTabIdxByWorktree,
                  [next.worktreeId]: existingIdx,
                },
                lastFileByWorktree: {
                  ...s.lastFileByWorktree,
                  [next.worktreeId]: next.path,
                },
                pendingLineTarget: target,
                peekFile: null,
              };
            }

            // (c) Decision 19: in-workspace definition/references/outline jumps commit to a permanent tab;
            // search (coalesce) and any external jump still peek.
            // Decision 20: FilesPanel's per-source icon / double-click-to-promote logic is narrowed to external-only peeks by this change, not dead code.
            const history = key ? recordHistoryEntry(s, key) : {};
            if (next.source !== "search" && !next.external) {
              const tabs = s.openFileTabsByWorktree[next.worktreeId] ?? [];
              const nextTabs = [...tabs, next.path];
              // Report the permanent tab to the daemon's durable set, or the
              // next `openFiles:changed` echo deletes it.
              const jumpScope: FileScope =
                scopeOfContext(useWorkspaceStore.getState(), next.worktreeId);
              enqueueDurable(next.worktreeId, () =>
                api.openFileDurable(next.worktreeId, next.path, jumpScope),
              );
              return {
                ...history,
                openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [next.worktreeId]: nextTabs },
                activeFilePath: next.path,
                activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [next.worktreeId]: nextTabs.length - 1 },
                lastFileByWorktree: { ...s.lastFileByWorktree, [next.worktreeId]: next.path },
                pendingLineTarget: {
                  worktreeId: next.worktreeId,
                  path: next.path,
                  line: next.line,
                  matchText: next.matchText ?? null,
                  column,
                  endColumn,
                  seq,
                },
                peekFile: null,
              };
            }
            return {
              ...history,
              peekFile: peekValue,
            };
          });
        },
        navigateBack: (key) => {
          const s = get();
          const stack = s.backStack[key] ?? [];
          if (stack.length === 0) return;
          const popped = stack[stack.length - 1]!;
          const nextBack = stack.slice(0, -1);
          let currentSnapshot: PeekEntry | null = null;
          if (s.peekFile) {
            currentSnapshot = { kind: "peek", value: s.peekFile };
          } else if (s.activeFilePath) {
            currentSnapshot = {
              kind: "committed",
              worktreeId: key,
              path: s.activeFilePath,
              line: s.pendingLineTarget?.line ?? null,
            };
          }
          const curForward = s.forwardStack[key] ?? [];
          const nextForward = currentSnapshot ? [...curForward, currentSnapshot] : curForward;

          if (popped.kind === "peek") {
            noteContentOpened(key);
            set({
              backStack: { ...s.backStack, [key]: nextBack },
              forwardStack: { ...s.forwardStack, [key]: nextForward },
              peekFile: popped.value,
              pendingLineTarget: null,
            });
          } else {
            set({
              backStack: { ...s.backStack, [key]: nextBack },
              forwardStack: { ...s.forwardStack, [key]: nextForward },
            });
            get().setActiveFile(popped.path, { skipHistory: true });
            if (popped.line != null) {
              set({
                pendingLineTarget: {
                  worktreeId: popped.worktreeId,
                  path: popped.path,
                  line: popped.line,
                  matchText: null,
                  seq: nextJumpSeq(),
                },
              });
            }
          }
        },
        navigateForward: (key) => {
          const s = get();
          const stack = s.forwardStack[key] ?? [];
          if (stack.length === 0) return;
          const popped = stack[stack.length - 1]!;
          const nextForward = stack.slice(0, -1);
          let currentSnapshot: PeekEntry | null = null;
          if (s.peekFile) {
            currentSnapshot = { kind: "peek", value: s.peekFile };
          } else if (s.activeFilePath) {
            currentSnapshot = {
              kind: "committed",
              worktreeId: key,
              path: s.activeFilePath,
              line: s.pendingLineTarget?.line ?? null,
            };
          }
          const curBack = s.backStack[key] ?? [];
          const nextBack = currentSnapshot ? [...curBack, currentSnapshot] : curBack;

          if (popped.kind === "peek") {
            noteContentOpened(key);
            set({
              backStack: { ...s.backStack, [key]: nextBack },
              forwardStack: { ...s.forwardStack, [key]: nextForward },
              peekFile: popped.value,
              pendingLineTarget: null,
            });
          } else {
            set({
              backStack: { ...s.backStack, [key]: nextBack },
              forwardStack: { ...s.forwardStack, [key]: nextForward },
            });
            get().setActiveFile(popped.path, { skipHistory: true });
            if (popped.line != null) {
              set({
                pendingLineTarget: {
                  worktreeId: popped.worktreeId,
                  path: popped.path,
                  line: popped.line,
                  matchText: null,
                  seq: nextJumpSeq(),
                },
              });
            }
          }
        },
        closeFileTab: (worktreeId, idx) => {
          const tabs = useWorkspaceStore.getState().openFileTabsByWorktree[worktreeId] ?? [];
          const closingPath = idx >= 0 && idx < tabs.length ? tabs[idx] : undefined;
          const scope: FileScope =
            scopeOfContext(useWorkspaceStore.getState(), worktreeId);
          set((s) => {
            const tabs = s.openFileTabsByWorktree[worktreeId] ?? [];
            if (idx < 0 || idx >= tabs.length) return s;
            const nextTabs = tabs.filter((_, i) => i !== idx);
            const curIdx = s.activeFileTabIdxByWorktree[worktreeId] ?? -1;
            let nextIdx: number;
            if (nextTabs.length === 0) {
              nextIdx = -1;
            } else if (idx < curIdx) {
              nextIdx = curIdx - 1;
            } else if (idx === curIdx) {
              nextIdx = Math.min(curIdx, nextTabs.length - 1);
            } else {
              nextIdx = curIdx;
            }
            const newPath = nextIdx >= 0 ? (nextTabs[nextIdx] ?? null) : null;
            return {
              activeFilePath: newPath,
              openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [worktreeId]: nextTabs },
              activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: nextIdx },
              lastFileByWorktree: newPath != null ? { ...s.lastFileByWorktree, [worktreeId]: newPath } : s.lastFileByWorktree,
              peekFile: null,
              pendingLineTarget: null,
            };
          });
          // Durable-state sync (Phase 7): best-effort mirror to the daemon.
          if (closingPath != null) {
            enqueueDurable(worktreeId, () => api.closeFileDurable(worktreeId, closingPath, scope));
          }
        },
        closeAllFileTabs: (worktreeId, scope) => {
          set((s) => {
            const ws = useWorkspaceStore.getState();
            const isActive = contextKey(ws) === worktreeId;
            return {
              openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [worktreeId]: [] },
              activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: -1 },
              ...(isActive ? { activeFilePath: null } : {}),
              ...(s.peekFile?.worktreeId === worktreeId ? { peekFile: null } : {}),
              ...(s.pendingLineTarget?.worktreeId === worktreeId ? { pendingLineTarget: null } : {}),
            };
          });
          enqueueDurable(worktreeId, () => api.closeAllFilesDurable(worktreeId, scope));
        },
        setActiveFileTabIdx: (worktreeId, idx) => {
          if (get().openFileTabsByWorktree[worktreeId]?.[idx] !== undefined) noteContentOpened(worktreeId);
          set((s) => {
            const tabs = s.openFileTabsByWorktree[worktreeId] ?? [];
            if (idx < 0 || idx >= tabs.length) return s;
            const history = worktreeId ? recordHistoryEntry(s, worktreeId) : {};
            const path = tabs[idx]!;
            return {
              ...history,
              activeFilePath: path,
              activeFileTabIdxByWorktree: { ...s.activeFileTabIdxByWorktree, [worktreeId]: idx },
              lastFileByWorktree: { ...s.lastFileByWorktree, [worktreeId]: path },
              peekFile: null,
              pendingLineTarget: null,
            };
          });
        },
        setFocusedPane: (id) => set({ focusedPane: id }),
        setVcsSelectedCommit: (worktreeId, sha, submodule) =>
          set((s) => ({
            vcsSelectedCommitByWorktree: {
              ...s.vcsSelectedCommitByWorktree,
              [worktreeId]: sha === null ? null : { sha, submodule },
            },
            // Opening a commit (sha != null) makes sure the commit dock is visible. The rail icon / Ctrl+E
            // toggle the flag independently without re-selecting the commit; clearing to null leaves it as is.
            ...(sha
              ? {
                  vcsSidebarVisibleByWorktree: {
                    ...s.vcsSidebarVisibleByWorktree,
                    [worktreeId]: true,
                  },
                }
              : {}),
          })),
        // An explicit toggle like `toggleFileTree`: raises the "files" hint, so the tools pane machine slides the
        // dock in / out (`toolsPaneMachine.ts`).
        setVcsSidebarVisible: (worktreeId, visible) =>
          set((s) =>
            withTransitionHint("files", {
              vcsSidebarVisibleByWorktree: {
                ...s.vcsSidebarVisibleByWorktree,
                [worktreeId]: visible,
              },
            }),
          ),
        setDevicesListVisible: (visible) => set(() => withTransitionHint("files", { devicesListVisible: visible })),
        setFileScroll: (worktreeId, filePath, scrollTop) =>
          set((s) => ({
            fileScrollByKey: { ...s.fileScrollByKey, [`${worktreeId}:${filePath}`]: scrollTop },
          })),
        setDiffScopeForWorktree: (worktreeId, scope) =>
          set((s) => ({
            diffScopeByWorktree: { ...s.diffScopeByWorktree, [worktreeId]: scope },
          })),
        setDiffLayoutMode: (mode) => set({ diffLayoutMode: mode }),
        setTreeScopeForWorktree: (worktreeId, scope) =>
          set((s) => ({
            treeScopeByWorktree: { ...s.treeScopeByWorktree, [worktreeId]: scope },
          })),
        setCompareBaseForWorktree: (worktreeId, compareBase) =>
          set((s) => ({
            compareBaseByWorktree: { ...s.compareBaseByWorktree, [worktreeId]: compareBase },
          })),
        closeFilesLeftPane: (worktreeId) =>
          set((s) => {
            const mode = s.filesLeftPaneMode[worktreeId] ?? "tree";
            if (!isFilesLeftPaneOpen(s.fileTreeVisible, mode)) return {};
            return withTransitionHint("files", {
              fileTreeVisible: false,
              ...(mode === "references"
                ? { filesLeftPaneMode: { ...s.filesLeftPaneMode, [worktreeId]: "tree" } }
                : {}),
            });
          }),
        setFilesLeftPaneMode: (worktreeId, mode) =>
          set((s) => ({
            filesLeftPaneMode: { ...s.filesLeftPaneMode, [worktreeId]: mode },
          })),
        setFilesLeftPaneWidth: (worktreeId, width) =>
          set((s) => ({
            filesLeftPaneWidthByWorktree: { ...s.filesLeftPaneWidthByWorktree, [worktreeId]: width },
          })),
        setFilesLeftPaneHeight: (worktreeId, height) =>
          set((s) => ({
            filesLeftPaneHeightByWorktree: { ...s.filesLeftPaneHeightByWorktree, [worktreeId]: height },
          })),
        setListSize: (worktreeId, key, patch) =>
          set((s) => {
            const k = `${worktreeId}|${key}`;
            return { listSizeByContext: { ...s.listSizeByContext, [k]: { ...s.listSizeByContext[k], ...patch } } };
          }),
        setPendingReferencesQuery: (query) =>
          set({ pendingReferencesQuery: query }),
        revealReferences: (layoutKey, query) => {
          const cur = get();
          noteContentOpened(layoutKey || contextKey(cur));
          set((s) => {
            const key = layoutKey || contextKey(s);
            const base = revealToolsPatch(s, key, "files");
            const nextFilesMode = key
              ? { ...s.filesLeftPaneMode, [key]: "references" as FilesLeftPaneMode }
              : s.filesLeftPaneMode;
            // Reveal without flipping the persisted `fileTreeVisible`
            // preference: ToolPanel shows the files left pane for
            // references mode even when the file tree is hidden.
            const basePatch: Partial<WorkspaceState> = {
              ...base.patch,
              filesLeftPaneMode: nextFilesMode,
              pendingReferencesQuery: query,
            };
            return base.hint ? withTransitionHint("split", basePatch) : basePatch;
          });
        },
        revealToolsPane: (contextId, tab) =>
          set((s) => {
            const { patch, hint } = revealToolsPatch(s, contextId, tab);
            return hint ? withTransitionHint("split", patch) : patch;
          }),
        requestTreeReveal: (contextId, path, opts) =>
          set((s) => ({
            ...(opts?.visible !== false && !s.fileTreeVisible ? withTransitionHint("files", { fileTreeVisible: true }) : {}),
            filesLeftPaneMode: { ...s.filesLeftPaneMode, [contextId]: "tree" as FilesLeftPaneMode },
            diffScopeByWorktree: { ...s.diffScopeByWorktree, [contextId]: "none" as DiffScope },
            pendingTreeReveal: { contextId, path, seq: (s.pendingTreeReveal?.seq ?? 0) + 1 },
          })),
        clearTreeReveal: () => set({ pendingTreeReveal: null }),
        requestTileFocus: (docId, tileId) =>
          set((s) => ({ pendingTileFocus: { docId, tileId, seq: (s.pendingTileFocus?.seq ?? 0) + 1 } })),
        clearTileFocus: () => set({ pendingTileFocus: null }),
        requestSearchFocus: (contextId) =>
          set((s) => ({
            searchFocusSeq: { ...s.searchFocusSeq, [contextId]: (s.searchFocusSeq[contextId] ?? 0) + 1 },
          })),
        revealTextSearch: (contextId, text) =>
          set((s) => ({
            // Search mode (unlike references) needs the tree pane open — the
            // caller may be a references panel revealed with the tree hidden.
            ...(s.fileTreeVisible ? {} : withTransitionHint("files", { fileTreeVisible: true })),
            filesLeftPaneMode: { ...s.filesLeftPaneMode, [contextId]: "search" },
            pendingTextSearch: { contextId, text },
            searchFocusSeq: { ...s.searchFocusSeq, [contextId]: (s.searchFocusSeq[contextId] ?? 0) + 1 },
          })),
        clearPendingTextSearch: () => set({ pendingTextSearch: null }),
        openBrowserUrl: (url, contextId, intent = "link") => {
          const state = get();
          const key = contextId ?? contextKey(state);
          if (!key) return;
          const full = normalizeInputUrl(url)?.href ?? url;
          if (openBrowserInSplits(full, key, intent)) return;
          noteContentOpened(key);
          set((s) => {
            const { patch, hint } = revealToolsPatch(s, key, "browser");
            const cur = s.browserByContext[key] ?? EMPTY_NAV;
            // Already on the page: show it as it is, without loading it or adding a Back entry.
            const nav = sameAddress(currentUrl(cur) ?? undefined, full) ? revisitNav(cur) : openEntry(cur, full);
            const next = { ...patch, browserByContext: { ...s.browserByContext, [key]: nav } };
            return hint ? withTransitionHint("split", next) : next;
          });
        },
        dropBrowserNavs: (keys) =>
          set((s) => {
            const rest = Object.entries(s.browserByContext).filter(([k]) => !keys.includes(k));
            return { browserByContext: Object.fromEntries(rest) };
          }),
        updateBrowserNav: (contextId, update) =>
          set((s) => {
            const cur = s.browserByContext[contextId] ?? EMPTY_NAV;
            const nav = update(cur);
            return nav === cur ? {} : { browserByContext: { ...s.browserByContext, [contextId]: nav } };
          }),
        requestRender: (scopeId, path) => set({ pendingRender: { scopeId, path, seq: nextJumpSeq() } }),
        clearPendingRender: (seq) => set((s) => (s.pendingRender?.seq === seq ? { pendingRender: null } : s)),
        bumpPreviewFont: (delta) =>
          set((s) => ({
            previewFontScale: Math.min(1.5, Math.max(0.75, Math.round((s.previewFontScale + delta) * 100) / 100)),
          })),
        resetPreviewFont: () => set({ previewFontScale: 1 }),
        resetPreviewFontForWorktree: (worktreeId) =>
          set((s) => ({ previewFontScaleByWorktree: { ...s.previewFontScaleByWorktree, [worktreeId]: 1 } })),
        bumpPreviewFontForWorktree: (worktreeId, delta) =>
          set((s) => {
            const cur = s.previewFontScaleByWorktree[worktreeId] ?? s.previewFontScale;
            return {
              previewFontScaleByWorktree: {
                ...s.previewFontScaleByWorktree,
                [worktreeId]: Math.min(1.5, Math.max(0.75, Math.round((cur + delta) * 100) / 100)),
              },
            };
          }),
        setMasterDetailVertical: (worktreeId, vertical) =>
          set((s) => {
            const cur = s.layoutByWorktree[worktreeId] ?? DEFAULT_WORKTREE_LAYOUT;
            return withTransitionHint("files", {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [worktreeId]: { ...cur, masterDetailVertical: vertical },
              },
            });
          }),
        toggleFileTree: () =>
          set((s) => withTransitionHint("files", { fileTreeVisible: !s.fileTreeVisible })),
        setTerminalLineHeight: (v) => set({ terminalLineHeight: v }),
        bumpTerminalFont: (delta) =>
          set((s) => ({
            terminalFontScale: Math.min(1.5, Math.max(0.75, Math.round((s.terminalFontScale + delta) * 100) / 100)),
          })),
        resetTerminalFont: () => set({ terminalFontScale: 1 }),
        toggleLeftSidebarCollapsed: () =>
          set((s) => ({ leftSidebarCollapsed: !s.leftSidebarCollapsed })),
        setLeftSidebarWidthPx: (px) => set({ leftSidebarWidthPx: clampLeftSidebarWidth(px) }),
        setProjectClickBehaviour: (v) => set({ projectClickBehaviour: v }),
        setCliOpenTarget: (v) => set({ cliOpenTarget: v }),
        setRecentCount: (v) => set({ recentCount: v }),
        setRecentHidden: (v) => set({ recentHidden: v }),
        setShortcutOverride: (id, chord) =>
          set((s) => {
            const next = { ...s.shortcutOverrides };
            if (chord) next[id] = chord;
            else delete next[id];
            return { shortcutOverrides: next };
          }),
        setSidebarFocusProject: (projectId) => {
          writeWindowValue(SIDEBAR_FOCUS_KEY, projectId);
          set({ sidebarFocusProjectId: projectId });
        },
        setSidebarNarrowFolded: (v) => {
          writeWindowValue(SIDEBAR_FOLD_KEY, v ? "1" : null);
          set({ sidebarNarrowFolded: v });
        },
        setAppDialog: (dialog) => set({ appDialog: dialog }),
        setMachine: (machine) => set({ machine }),
        setMobileSidebarOpen: (open) => set({ mobileSidebarOpen: open }),
        toggleInactiveWorktreesFilter: () =>
          set((s) => ({ hideInactiveWorktrees: !s.hideInactiveWorktrees })),
        toggleAgentStatusBorders: () =>
          set((s) => ({ showAgentStatusBorders: !s.showAgentStatusBorders })),
        toggleThemeAgentTerminals: () =>
          set((s) => ({ themeAgentTerminals: !s.themeAgentTerminals })),
        setWorkspacePaneFullscreen: (next) => set({ workspacePaneFullscreen: next }),
        clearWorkspaceSelection: () =>
          set(() => ({
            activeProjectId: null,
            activeWorktreeId: null,
            activeVibeContextId: null,
            activeDirectContextId: null,
            activeSessionId: null,
            activeTerminalSessionId: null,
            activeFilePath: null,
            workspacePaneFullscreen: null,
            peekFile: null,
            pendingLineTarget: null,
          })),
        toggleDotFiles: () => set((s) => ({ showDotFiles: !s.showDotFiles })),
        patchSessionState: (sessionId, state) =>
          set((s) => ({
            sessionStates: { ...s.sessionStates, [sessionId]: state },
          })),
        syncSessionsFromApi: (sessions, opts) =>
          set((s) => {
            if (opts?.prune) {
              const next: Record<string, SessionState> = {};
              for (const sess of sessions) {
                next[sess.id] = sess.state;
              }
              return { sessionStates: next };
            }
            const next = { ...s.sessionStates };
            for (const sess of sessions) {
              next[sess.id] = sess.state;
            }
            return { sessionStates: next };
          }),
        markSessionAttachPending: (sessionId) =>
          set((s) => ({
            sessionAttachState: { ...s.sessionAttachState, [sessionId]: "pending" },
          })),
        markSessionAttached: (sessionId) =>
          set((s) => ({
            sessionAttachState: { ...s.sessionAttachState, [sessionId]: "attached" },
          })),
        clearSessionAttach: (sessionId) =>
          set((s) => {
            const next = { ...s.sessionAttachState };
            delete next[sessionId];
            return { sessionAttachState: next };
          }),
        setSortOrder: (scopeKey, orderedIds) =>
          set((s) => ({
            sortOrders: { ...s.sortOrders, [scopeKey]: orderedIds },
          })),
        createWorkspace: (contextKey, name, mode) => {
          const id = randomId();
          set((s) => ({
            workspaceDocs: {
              ...s.workspaceDocs,
              [id]: {
                id,
                name,
                contextKey,
                mode,
                tiles: [],
                tree: null,
                freeRects: {},
              },
            },
          }));
          return id;
        },
        renameWorkspace: (id, name) =>
          set((s) => {
            const doc = s.workspaceDocs[id];
            if (!doc) return s;
            return {
              workspaceDocs: { ...s.workspaceDocs, [id]: { ...doc, name } },
            };
          }),
        deleteWorkspace: (id) =>
          set((s) => {
            const next = { ...s.workspaceDocs };
            delete next[id];
            return { workspaceDocs: next };
          }),
        updateWorkspaceDoc: (id, patch) =>
          set((s) => {
            const doc = s.workspaceDocs[id];
            if (!doc) return s;
            return {
              workspaceDocs: { ...s.workspaceDocs, [id]: { ...doc, ...patch } },
            };
          }),
        insertTileIntoWorkspaceDoc: (docId, kind, sessionId, tileWorktreeId) =>
          set((s) => {
            const doc = s.workspaceDocs[docId];
            if (!doc) return s;
            // Idempotency guard: a duplicate `session:created` delivery (or two
            // auto-insert triggers racing) must not tile the same session twice
            // in one canvas — `togglePickerItem`'s existing-tile lookup can only
            // ever find/remove the first of a duplicate pair.
            if (sessionId != null && doc.tiles.some((t) => t.sessionId === sessionId)) return s;
            const next = insertTileIntoCanvas(doc, kind, sessionId, tileWorktreeId, doc.contextKey);
            return {
              workspaceDocs: { ...s.workspaceDocs, [docId]: { ...doc, ...next } },
            };
          }),
        insertTileIntoScratchCanvas: (worktreeId, kind, sessionId, tileWorktreeId) =>
          set((s) => {
            const cur = s.layoutByWorktree[worktreeId];
            const canvas = cur?.scratchCanvas;
            if (!cur || !canvas) return s;
            if (sessionId != null && canvas.tiles.some((t) => t.sessionId === sessionId)) return s;
            const next = insertTileIntoCanvas(canvas, kind, sessionId, tileWorktreeId, worktreeId);
            return {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [worktreeId]: { ...cur, scratchCanvas: next },
              },
            };
          }),
        removeToolsTilesForWorktree: (worktreeId) =>
          set((s) => {
            let layoutChanged = false;
            const nextLayoutByWorktree = { ...s.layoutByWorktree };
            for (const [viewedWorktreeId, layout] of Object.entries(s.layoutByWorktree)) {
              if (!layout.scratchCanvas) continue;
              const next = removeToolsTilesForWorktreeInCanvas(
                layout.scratchCanvas,
                worktreeId,
                viewedWorktreeId,
              );
              if (next !== layout.scratchCanvas) {
                nextLayoutByWorktree[viewedWorktreeId] = { ...layout, scratchCanvas: next };
                layoutChanged = true;
              }
            }
            let docsChanged = false;
            const nextWorkspaceDocs = { ...s.workspaceDocs };
            for (const [docId, doc] of Object.entries(s.workspaceDocs)) {
              const next = removeToolsTilesForWorktreeInCanvas(doc, worktreeId, doc.contextKey);
              if (next !== doc) {
                nextWorkspaceDocs[docId] = { ...doc, ...next };
                docsChanged = true;
              }
            }
            if (!layoutChanged && !docsChanged) return s;
            return {
              ...(layoutChanged ? { layoutByWorktree: nextLayoutByWorktree } : {}),
              ...(docsChanged ? { workspaceDocs: nextWorkspaceDocs } : {}),
            };
          }),
        relinkSessionTiles: (fromSessionId, toSessionId, opts) =>
          set((s) => {
            const follow = opts?.followSelection !== false;
            let layoutChanged = false;
            const nextLayoutByWorktree = { ...s.layoutByWorktree };
            for (const [worktreeId, layout] of Object.entries(s.layoutByWorktree)) {
              if (!layout.scratchCanvas) continue;
              const relinked = relinkSessionInCanvas(layout.scratchCanvas, fromSessionId, toSessionId);
              if (relinked !== layout.scratchCanvas) {
                nextLayoutByWorktree[worktreeId] = { ...layout, scratchCanvas: relinked };
                layoutChanged = true;
              }
            }
            let docsChanged = false;
            const nextWorkspaceDocs = { ...s.workspaceDocs };
            for (const [docId, doc] of Object.entries(s.workspaceDocs)) {
              const relinked = relinkSessionInCanvas(doc, fromSessionId, toSessionId);
              if (relinked !== doc) {
                nextWorkspaceDocs[docId] = { ...doc, ...relinked };
                docsChanged = true;
              }
            }
            const activeChanged = follow && s.activeSessionId === fromSessionId;
            // Restoring the per-worktree last-selected session after a context switch
            // must not resurrect the archived id either.
            let lastChanged = false;
            const nextLast = { ...s.lastSessionByWorktree };
            if (follow) {
              for (const [key, id] of Object.entries(s.lastSessionByWorktree)) {
                if (id === fromSessionId) {
                  nextLast[key] = toSessionId;
                  lastChanged = true;
                }
              }
            }
            if (!layoutChanged && !docsChanged && !activeChanged && !lastChanged) {
              return s;
            }
            return {
              ...(layoutChanged ? { layoutByWorktree: nextLayoutByWorktree } : {}),
              ...(docsChanged ? { workspaceDocs: nextWorkspaceDocs } : {}),
              ...(activeChanged ? { activeSessionId: toSessionId } : {}),
              ...(lastChanged ? { lastSessionByWorktree: nextLast } : {}),
            };
          }),
        removeTilesForSession: (sessionId, remainingSessions, closed) =>
          set((s) => {
            let layoutChanged = false;
            const nextLayoutByWorktree = { ...s.layoutByWorktree };
            for (const [worktreeId, layout] of Object.entries(s.layoutByWorktree)) {
              if (!layout.scratchCanvas) continue;
              const next = removeTilesForSessionInCanvas(layout.scratchCanvas, sessionId);
              if (next !== layout.scratchCanvas) {
                nextLayoutByWorktree[worktreeId] = { ...layout, scratchCanvas: next };
                layoutChanged = true;
              }
            }
            let docsChanged = false;
            const nextWorkspaceDocs = { ...s.workspaceDocs };
            for (const [docId, doc] of Object.entries(s.workspaceDocs)) {
              const next = removeTilesForSessionInCanvas(doc, sessionId);
              if (next !== doc) {
                nextWorkspaceDocs[docId] = { ...doc, ...next };
                docsChanged = true;
              }
            }

            // Requirement 5d — same staleness class as #4: clear any pointer
            // that referenced the now-deleted session, rather than leaving it
            // dangling until the next unrelated `setActiveWorktree` call
            // happens to reconcile it.
            const activeSessionChanged = s.activeSessionId === sessionId;
            const activeTerminalChanged = s.activeTerminalSessionId === sessionId;
            // Re-derive rather than leaving the pane bare null: fall back to
            // the worktree's main-slot agent session, same fallback shape as
            // `setActiveWorktree`'s main-slot step (mirrors it, doesn't
            // duplicate the whole lastSession→mainSlot→firstAgent chain,
            // since a deletion has no "last known good" session to prefer).
            let fallbackSessionId: string | null = null;
            if (activeSessionChanged && remainingSessions) {
              const closedIsDirect = closed ? closed.worktreeId == null : s.activeWorktreeId == null;
              if (closedIsDirect && s.activeDirectContextId != null) {
                // Deleted DIRECT agent: re-select the neighbor in tab order.
                // Tabs are derived from the (post-deletion) session list. When
                // `closed` is absent (reconnect safety-net call with no
                // post-deletion Session), degrade to the first tab.
                const tabs = projectTabIds(s.activeDirectContextId, remainingSessions);
                fallbackSessionId = closed
                  ? pickNextDirectAgent(tabs, closed, remainingSessions)
                  : pickFirstDirectAgent(tabs, remainingSessions);
              } else {
                // Worktree agent: pick a live tab-visible agent via the shared
                // helper (main → first by tab order) instead of main-only.
                fallbackSessionId = pickWorktreeAgent(remainingSessions, {});
              }
            }
            let lastSessionChanged = false;
            const nextLastSessionByWorktree = { ...s.lastSessionByWorktree };
            for (const [worktreeId, id] of Object.entries(s.lastSessionByWorktree)) {
              if (id === sessionId) {
                delete nextLastSessionByWorktree[worktreeId];
                lastSessionChanged = true;
              }
            }
            let lastTerminalChanged = false;
            const nextLastTerminalByWorktree = { ...s.lastTerminalByWorktree };
            for (const [worktreeId, id] of Object.entries(s.lastTerminalByWorktree)) {
              if (id === sessionId) {
                delete nextLastTerminalByWorktree[worktreeId];
                lastTerminalChanged = true;
              }
            }

            if (
              !layoutChanged &&
              !docsChanged &&
              !activeSessionChanged &&
              !activeTerminalChanged &&
              !lastSessionChanged &&
              !lastTerminalChanged
            ) {
              return s;
            }
            return {
              ...(layoutChanged ? { layoutByWorktree: nextLayoutByWorktree } : {}),
              ...(docsChanged ? { workspaceDocs: nextWorkspaceDocs } : {}),
              ...(activeSessionChanged ? { activeSessionId: fallbackSessionId } : {}),
              ...(activeTerminalChanged ? { activeTerminalSessionId: null } : {}),
              ...(lastSessionChanged ? { lastSessionByWorktree: nextLastSessionByWorktree } : {}),
              ...(lastTerminalChanged ? { lastTerminalByWorktree: nextLastTerminalByWorktree } : {}),
            };
          }),
        reorderWorkspace: (scopeKey, orderedIds) =>
          set((s) => ({
            workspaceOrder: { ...s.workspaceOrder, [scopeKey]: orderedIds },
          })),
        setActiveWorkspace: (worktreeId, workspaceId) =>
          set((s) => {
            const cur = s.layoutByWorktree[worktreeId] ?? DEFAULT_WORKTREE_LAYOUT;
            return {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [worktreeId]: { ...cur, activeWorkspaceId: workspaceId },
              },
            };
          }),
        setLayoutMode: (worktreeId, mode) =>
          set((s) => {
            const cur = s.layoutByWorktree[worktreeId] ?? DEFAULT_WORKTREE_LAYOUT;
            return {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [worktreeId]: { ...cur, layoutMode: mode },
              },
              // Classic-mode viewport fullscreen has no meaning in canvas mode
              // (the canvas has its own per-tile fullscreen). Leaving it set
              // meant switching to canvas mode kept a stale classic overlay
              // claiming the same pane key as a canvas tile → empty ghost
              // window. Mirrors how `toggleToolPanel` clears it on hide.
              ...(s.workspacePaneFullscreen != null ? { workspacePaneFullscreen: null } : {}),
            };
          }),
        updateScratchCanvas: (worktreeId, patch) =>
          set((s) => {
            const cur = s.layoutByWorktree[worktreeId] ?? DEFAULT_WORKTREE_LAYOUT;
            const scratch = cur.scratchCanvas ?? EMPTY_CANVAS_GEOMETRY;
            return {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [worktreeId]: { ...cur, scratchCanvas: { ...scratch, ...patch } },
              },
            };
          }),
        clearScratchCanvas: (worktreeId) =>
          set((s) => {
            const cur = s.layoutByWorktree[worktreeId];
            if (!cur || cur.scratchCanvas == null) return s;
            return {
              layoutByWorktree: {
                ...s.layoutByWorktree,
                [worktreeId]: { ...cur, scratchCanvas: null },
              },
            };
          }),
      };
    },
    {
      name: "vibestation:workspace",
      version: 18,
      migrate: (persisted, version) => {
        const p = persisted as Record<string, unknown> | null;
        if (!p || typeof p !== "object") return persisted;
        // v1/v2 → v3: move global terminalPosition+paneCollapsed into layoutByWorktree
        if (!p.layoutByWorktree) {
          p.layoutByWorktree = {};
        }
        // <v5 → v5: the old per-worktree layout was { terminalPosition, paneCollapsed:
        // [treeHidden, previewHidden, terminalHidden] }. Map it onto the new
        // { toolPanelVisible, toolPanelTab, terminalDockVisible } region model.
        if (version < 5) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as { paneCollapsed?: boolean[] } | undefined;
            const pc = entry?.paneCollapsed ?? [true, true, false];
            const treeVisible = !pc[0];
            const previewVisible = !pc[1];
            const terminalVisible = !pc[2];
            next[wt] = {
              toolPanelVisible: treeVisible || previewVisible,
              toolPanelTab: "files",
              terminalDockVisible: terminalVisible,
              toolSplitOrientation: "horizontal",
              layoutMode: "classic",
              activeWorkspaceId: null,
              scratchCanvas: null,
              canvasToolbarVisible: true,
            };
          }
          p.layoutByWorktree = next;
          p.lastTerminalByWorktree = {};
        }
        // v6 → v7: the file tree briefly lived in its own pane (fileTreeVisible +
        // a "files"-less ToolTab). It's back as a tool-panel tab — fold the
        // separate-tree state back in: if the tree was open, select the Files tab.
        if (version === 6) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as {
              fileTreeVisible?: boolean;
              toolPanelVisible?: boolean;
              toolPanelTab?: string;
              terminalDockVisible?: boolean;
            } | undefined;
            const treeWasOpen = entry?.fileTreeVisible ?? true;
            next[wt] = {
              toolPanelVisible: (entry?.toolPanelVisible ?? true) || treeWasOpen,
              toolPanelTab: (treeWasOpen ? "files" : (entry?.toolPanelTab ?? "files")) as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: "horizontal",
              layoutMode: "classic",
              activeWorkspaceId: null,
              scratchCanvas: null,
              canvasToolbarVisible: true,
            };
          }
          p.layoutByWorktree = next;
        }
        // v7 → v8: the Browser and Emulator tabs merged into a single "devices"
        // tab. Map either legacy tab onto "devices"; other tabs are unchanged.
        if (version < 8) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as {
              toolPanelVisible?: boolean;
              toolPanelTab?: string;
              terminalDockVisible?: boolean;
            } | undefined;
            const tab = entry?.toolPanelTab;
            next[wt] = {
              toolPanelVisible: entry?.toolPanelVisible ?? true,
              toolPanelTab: (tab === "browser" || tab === "emulator" ? "devices" : (tab ?? "files")) as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: "horizontal",
              layoutMode: "classic",
              activeWorkspaceId: null,
              scratchCanvas: null,
              canvasToolbarVisible: true,
            };
          }
          p.layoutByWorktree = next;
        }
        // v8 → v9: Preview merged into the Files tool (master-detail tree +
        // preview). Map a stored "preview" tab onto "files".
        if (version < 9) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as {
              toolPanelVisible?: boolean;
              toolPanelTab?: string;
              terminalDockVisible?: boolean;
            } | undefined;
            const tab = entry?.toolPanelTab;
            next[wt] = {
              toolPanelVisible: entry?.toolPanelVisible ?? true,
              toolPanelTab: (tab === "preview" ? "files" : (tab ?? "files")) as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: "horizontal",
              layoutMode: "classic",
              activeWorkspaceId: null,
              scratchCanvas: null,
              canvasToolbarVisible: true,
            };
          }
          p.layoutByWorktree = next;
        }
        // v9 → v10: add the agent↔tools split orientation (default horizontal).
        if (version < 10) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as Partial<WorktreeLayout> | undefined;
            next[wt] = {
              toolPanelVisible: entry?.toolPanelVisible ?? true,
              toolPanelTab: (entry?.toolPanelTab ?? "files") as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: entry?.toolSplitOrientation ?? "horizontal",
              layoutMode: entry?.layoutMode ?? "classic",
              activeWorkspaceId: entry?.activeWorkspaceId ?? null,
              scratchCanvas: entry?.scratchCanvas ?? null,
              canvasToolbarVisible: entry?.canvasToolbarVisible ?? true,
            };
          }
          p.layoutByWorktree = next;
        }
        // v10 → v11: "hide done" now defaults ON. Existing browsers persisted the
        // old `false` default, so done worktrees stayed visible on machines other
        // than the one where the filter was toggled. Flip legacy persisted state to
        // the new default so done worktrees hide consistently across clients.
        if (version < 11) {
          p.hideInactiveWorktrees = true;
        }
        // v11 → v13 (v12 had no layoutByWorktree shape change): add layoutMode +
        // activeWorkspaceId to every existing WorktreeLayout entry, default classic/null.
        if (version < 13) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as Partial<WorktreeLayout> | undefined;
            next[wt] = {
              toolPanelVisible: entry?.toolPanelVisible ?? true,
              toolPanelTab: (entry?.toolPanelTab ?? "files") as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: entry?.toolSplitOrientation ?? "horizontal",
              layoutMode: entry?.layoutMode ?? "classic",
              activeWorkspaceId: entry?.activeWorkspaceId ?? null,
              scratchCanvas: entry?.scratchCanvas ?? null,
              canvasToolbarVisible: entry?.canvasToolbarVisible ?? true,
            };
          }
          p.layoutByWorktree = next;
          if (!p.workspaceDocs) p.workspaceDocs = {};
          if (!p.workspaceOrder) p.workspaceOrder = {};
        }
        // v13 → v14: workspace mode no longer auto-creates a named WorkspaceDoc.
        // Add the transient `scratchCanvas` slot (null = "nothing scratched yet",
        // seeded lazily from the worktree's live panes on first entry).
        if (version < 14) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as Partial<WorktreeLayout> | undefined;
            next[wt] = {
              toolPanelVisible: entry?.toolPanelVisible ?? true,
              toolPanelTab: (entry?.toolPanelTab ?? "files") as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: entry?.toolSplitOrientation ?? "horizontal",
              layoutMode: entry?.layoutMode ?? "classic",
              activeWorkspaceId: entry?.activeWorkspaceId ?? null,
              scratchCanvas: entry?.scratchCanvas ?? null,
              canvasToolbarVisible: entry?.canvasToolbarVisible ?? true,
            };
          }
          p.layoutByWorktree = next;
        }
        // v14 → v15: workspace detachment (agent-interaction-workspaces/04-workspaces
        // Phase 3a, Decision 5/Risk #7). A saved WorkspaceDoc is no longer owned by
        // the worktree it was created in — viewing one moves to the route-driven
        // `/workspaces/:id` view (Decision 4), not `layoutByWorktree[wtId].
        // activeWorkspaceId`. That pointer's old meaning ("this worktree's canvas
        // is currently showing saved workspace X") is gone, so clear any entry that
        // still points at a saved doc — leaving it would make WorkspaceCanvas's
        // per-worktree flow (Phase 3c) incorrectly think it's still displaying that
        // now-detached doc. `contextKey` itself is untouched — kept as provenance
        // (Decision 5), no data loss, no doc dropped from `workspaceDocs`.
        if (version < 15) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const docs = (p.workspaceDocs ?? {}) as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as Partial<WorktreeLayout> | undefined;
            const pointsAtSavedDoc = !!entry?.activeWorkspaceId && !!docs[entry.activeWorkspaceId];
            next[wt] = {
              toolPanelVisible: entry?.toolPanelVisible ?? true,
              toolPanelTab: (entry?.toolPanelTab ?? "files") as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: entry?.toolSplitOrientation ?? "horizontal",
              layoutMode: entry?.layoutMode ?? "classic",
              activeWorkspaceId: pointsAtSavedDoc ? null : (entry?.activeWorkspaceId ?? null),
              scratchCanvas: entry?.scratchCanvas ?? null,
              canvasToolbarVisible: entry?.canvasToolbarVisible ?? true,
            };
          }
          p.layoutByWorktree = next;
        }
        // v15 → v16: canvas-mode toolbar disclosure (the workspace-canvas
        // toolbar's TopBar placement gained a show/hide control). Default
        // visible for every existing entry — the toolbar is the canvas's
        // primary UI, so a silent default-hidden would make canvas mode look
        // broken on first load post-upgrade.
        if (version < 16) {
          const old = p.layoutByWorktree as Record<string, unknown>;
          const next: Record<string, WorktreeLayout> = {};
          for (const [wt, raw] of Object.entries(old ?? {})) {
            const entry = raw as Partial<WorktreeLayout> | undefined;
            next[wt] = {
              toolPanelVisible: entry?.toolPanelVisible ?? true,
              toolPanelTab: (entry?.toolPanelTab ?? "files") as ToolTab,
              terminalDockVisible: entry?.terminalDockVisible ?? false,
              toolSplitOrientation: entry?.toolSplitOrientation ?? "horizontal",
              layoutMode: entry?.layoutMode ?? "classic",
              activeWorkspaceId: entry?.activeWorkspaceId ?? null,
              scratchCanvas: entry?.scratchCanvas ?? null,
              canvasToolbarVisible: entry?.canvasToolbarVisible ?? true,
            };
          }
          p.layoutByWorktree = next;
        }
        // v16 → v17: introduce per-worktree tab arrays. Seed from old
        // activeFilePath + activeWorktreeId if both present (D12).
        if (version < 17) {
          const oldPath = p.activeFilePath as string | null | undefined;
          const oldWt = p.activeWorktreeId as string | null | undefined;
          if (oldPath && oldWt) {
            const tabs = (p.openFileTabsByWorktree as Record<string, string[]> | undefined) ?? {};
            const idxMap = (p.activeFileTabIdxByWorktree as Record<string, number> | undefined) ?? {};
            if (!tabs[oldWt]) {
              tabs[oldWt] = [oldPath];
              idxMap[oldWt] = 0;
            }
            p.openFileTabsByWorktree = tabs;
            p.activeFileTabIdxByWorktree = idxMap;
          }
        }
        // v17 → v18: drop duplicate paths already persisted into the tab
        // arrays (a pre-fix replace-active-tab could write a path that was
        // open elsewhere, producing dead "ghost" tabs), keeping the active
        // tab pointing at the same file.
        if (version < 18) {
          const tabs = (p.openFileTabsByWorktree as Record<string, string[]> | undefined) ?? {};
          const idxMap = (p.activeFileTabIdxByWorktree as Record<string, number> | undefined) ?? {};
          for (const [key, list] of Object.entries(tabs)) {
            if (!Array.isArray(list)) continue;
            const deduped = [...new Set(list)];
            if (deduped.length === list.length) continue;
            const storedIdx = idxMap[key] ?? -1;
            tabs[key] = deduped;
            if (storedIdx < 0) continue; // was deliberately deactivated — preserve that
            const activePath = list[storedIdx];
            const nextIdx = activePath != null ? deduped.indexOf(activePath) : -1;
            idxMap[key] = nextIdx >= 0 ? nextIdx : deduped.length > 0 ? 0 : -1;
          }
          p.openFileTabsByWorktree = tabs;
          p.activeFileTabIdxByWorktree = idxMap;
        }
        return p;
      },
      partialize: (s) => ({
        // NOTE (B3): `peekFile`/`pendingLineTarget` are deliberately NOT in this
        // allowlist — transient preview/jump-to-line state must never be
        // persisted across reloads. Do NOT add either here; a future refactor
        // that spreads `...s` here would silently start persisting stale state.
        layoutByWorktree: s.layoutByWorktree,
        activeProjectId: s.activeProjectId,
        activeWorktreeId: s.activeWorktreeId,
        activeSessionId: s.activeSessionId,
        activeTerminalSessionId: s.activeTerminalSessionId,
        activeFilePath: s.activeFilePath,
        openFileTabsByWorktree: s.openFileTabsByWorktree,
        activeFileTabIdxByWorktree: s.activeFileTabIdxByWorktree,
        lastFileByWorktree: s.lastFileByWorktree,
        fileScrollByKey: s.fileScrollByKey,
        showDotFiles: s.showDotFiles,
        sessionStates: s.sessionStates,
        lastSessionByWorktree: s.lastSessionByWorktree,
        lastAgentByProject: s.lastAgentByProject,
        lastTerminalByWorktree: s.lastTerminalByWorktree,
        diffScopeByWorktree: s.diffScopeByWorktree,
        treeScopeByWorktree: s.treeScopeByWorktree,
        compareBaseByWorktree: s.compareBaseByWorktree,
        filesLeftPaneMode: s.filesLeftPaneMode,
        filesLeftPaneWidthByWorktree: s.filesLeftPaneWidthByWorktree,
        filesLeftPaneHeightByWorktree: s.filesLeftPaneHeightByWorktree,
        // New field: no `version` bump / migrate needed (a blob without it shallow-merges to the `{}` default).
        listSizeByContext: s.listSizeByContext,
        devicesListVisible: s.devicesListVisible,
        previewFontScale: s.previewFontScale,
        previewFontScaleByWorktree: s.previewFontScaleByWorktree,
        fileTreeVisible: s.fileTreeVisible,
        terminalFontScale: s.terminalFontScale,
        terminalLineHeight: s.terminalLineHeight,
        leftSidebarCollapsed: s.leftSidebarCollapsed,
        leftSidebarWidthPx: s.leftSidebarWidthPx,
        hideInactiveWorktrees: s.hideInactiveWorktrees,
        projectClickBehaviour: s.projectClickBehaviour,
        cliOpenTarget: s.cliOpenTarget,
        recentCount: s.recentCount,
        recentHidden: s.recentHidden,
        shortcutOverrides: s.shortcutOverrides,
        showAgentStatusBorders: s.showAgentStatusBorders,
        themeAgentTerminals: s.themeAgentTerminals,
        sortOrders: s.sortOrders,
        workspaceDocs: s.workspaceDocs,
        workspaceOrder: s.workspaceOrder,
      }),
    },
  ),
);

useWorkspaceStore.subscribe((s, prev) => {
  if (s.browserByContext !== prev.browserByContext) saveBrowserNavs(s.browserByContext);
});
