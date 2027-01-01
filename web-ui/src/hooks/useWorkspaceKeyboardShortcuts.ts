import { useEffect } from "react";
import { exitMapInPlace } from "@/components/map/openFromMap";
import { useEventTargets } from "@/context/DemoEnv";
import { useWorkspaceStore, contextKey } from "@/hooks/useStore";
import { isSplitContent, showFilesTool } from "@/lib/toolsPaneView";
import { getActiveDiffView } from "@/preview/diffViewRegistry";
import { registerFallbackCommand, runCommand, type CommandId } from "@/lib/commands";
import { matchShortcut } from "@/lib/shortcuts";
import { diffTab, type TabDescriptor } from "@/lib/baseLayout";
import { focusedContentTab, openContent } from "@/lib/openContent";

/**
 * The app's one key handler. Chords come from `lib/shortcuts.ts` and run through `lib/commands.ts`; the
 * behaviours defined here are fallbacks that a component's `registerCommand` replaces. A command nothing
 * registered is a no-op and the key is left alone. The diff-view chords (Alt+D / Alt+Shift+D / Alt+H) stay
 * local.
 *
 * `canvasMode`: the terminal dock flag means nothing on the workspace canvas, and new-agent has its own
 * entry there, so both fallbacks are off.
 */
export function useWorkspaceKeyboardShortcuts(
  setQuickOpen: (v: boolean | ((p: boolean) => boolean)) => void,
  enabled = true,
  canvasMode = false,
  onNewWorktree?: () => void,
  onNewAgent?: () => void,
) {
  const { win } = useEventTargets();
  useEffect(() => {
    if (!enabled) return;

    const store = useWorkspaceStore.getState;
    const offs = [
      registerFallbackCommand("quickOpen", { run: () => setQuickOpen((open) => !open) }),
      registerFallbackCommand("searchInFiles", { run: openSearch }),
      registerFallbackCommand("toggleTerminal", { run: () => store().toggleTerminalDock(), enabled: !canvasMode, leavesMap: true }),
      registerFallbackCommand("hidePanel", { run: () => store().toggleLeftSidebarCollapsed() }),
      registerFallbackCommand("toggleTools", { run: () => store().toggleToolPanel() }),
      registerFallbackCommand("toggleFileTree", { run: toggleFiles, leavesMap: true }),
      registerFallbackCommand("toggleToolSplit", { run: () => store().toggleToolSplitOrientation(), leavesMap: true }),
      ...(onNewAgent
        ? [registerFallbackCommand("newAgent", { run: onNewAgent, enabled: !canvasMode })]
        : []),
      ...(onNewWorktree ? [registerFallbackCommand("newWorktree", { run: onNewWorktree })] : []),
    ];

    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const inEditable =
        t &&
        (t.tagName === "INPUT" ||
          // Exclude xterm's hidden helper textarea — it is the keyboard target
          // whenever the terminal has focus, but UI shortcuts must still fire
          // from the terminal. TerminalPane's customKeyEventHandler decides
          // which keys reach the PTY (`isAppChord`). The same goes for a device
          // screen's hidden box, which forwards no ⌘/Ctrl chords.
          (t.tagName === "TEXTAREA" && !t.classList.contains("xterm-helper-textarea") && !t.classList.contains("dv-kbd")) ||
          t.tagName === "SELECT" ||
          t.isContentEditable);

      // Alt+D / Alt+Shift+D / Alt+H — jump to the active file's diff, toggle
      // inline/side-by-side, collapse/expand one hunk. Let through from a
      // terminal; `e.code` for layout-independence.
      if (e.altKey && !e.metaKey && !e.ctrlKey && (e.code === "KeyD" || e.code === "KeyH")) {
        if (inEditable) return;
        e.preventDefault();
        // A Vibe's folder has no diff: nothing to leave its map for.
        if (!store().activeVibeContextId) exitMapInPlace();
        if (e.code === "KeyH") getActiveDiffView()?.toggleHunkAtFocus();
        else if (e.shiftKey) getActiveDiffView()?.toggleLayout();
        else jumpToDiff();
        return;
      }

      const id = matchShortcut(e);
      if (!id) return;
      if (inEditable && !FROM_EDITABLE.has(id)) return;
      // Behind an open dialog or menu there is no layout to act on.
      if (
        (SPACE_COMMANDS.has(id) || (inEditable && LAYOUT_COMMANDS.has(id))) &&
        document.querySelector('[role="dialog"], [role="menu"]')
      ) {
        return;
      }
      if (runCommand(id)) e.preventDefault();
    };

    const target = win;
    target.addEventListener("keydown", onKey);
    return () => {
      target.removeEventListener("keydown", onKey);
      for (const off of offs) off();
    };
  }, [win, setQuickOpen, enabled, canvasMode, onNewWorktree, onNewAgent]);
}

/** Commands that also fire while typing (composer, inputs). */
const LAYOUT_COMMANDS = new Set<CommandId>([
  "splitRight",
  "splitDown",
  "toggleTerminal",
  "toggleTools",
  "searchInFiles",
  "toggleMapView",
]);
const FROM_EDITABLE = new Set<CommandId>(["quickOpen", "commandPalette", "saveSpace", "addToSpace", ...LAYOUT_COMMANDS]);
const SPACE_COMMANDS = new Set<CommandId>(["saveSpace", "addToSpace"]);

/** The context the tools pane follows: a worktree id, a direct session's project id, or a Vibe id. */
function toolContext(): string | null {
  return contextKey(useWorkspaceStore.getState());
}

/** Files tab in search mode, tree shown, query input focused. */
function openSearch(): void {
  const state = useWorkspaceStore.getState();
  const key = toolContext();
  // A Vibe's folder has no text search.
  if (!key || key === state.activeVibeContextId) return;
  exitMapInPlace();
  state.setToolPanelTab("files");
  // The search body lives in the tree pane, which is unmounted while collapsed.
  if (!state.fileTreeVisible) state.toggleFileTree();
  state.setFilesLeftPaneMode(key, "search");
  state.requestSearchFocus(key);
}

/** On the VCS and Devices tabs the chord toggles their dock; elsewhere the file tree. */
function toggleFiles(): void {
  const state = useWorkspaceStore.getState();
  const key = toolContext();
  if (key && state.layoutByWorktree[key]?.toolPanelTab === "vcs") {
    state.setVcsSidebarVisible(key, !(state.vcsSidebarVisibleByWorktree[key] ?? true));
  } else if (key && state.layoutByWorktree[key]?.toolPanelTab === "devices" && isSplitContent()) {
    state.setDevicesListVisible(!state.devicesListVisible);
  } else {
    state.toggleFileTree();
  }
}

function jumpToDiff(): void {
  // Splits: the file is a tab, so its diff is one too.
  const tab = focusedContentTab();
  // A Vibe's folder has no version control, so no diff.
  if (useWorkspaceStore.getState().activeVibeContextId) return;
  if (tab?.kind === "file") {
    const { checkout, path } = tab as Extract<TabDescriptor, { kind: "file" }>;
    // A space has no Vibe context of its own, only the tab's checkout.
    if (checkout.kind === "vibe") return;
    openContent(diffTab(checkout, path), { pin: false });
    return;
  }
  const state = useWorkspaceStore.getState();
  const key = toolContext();
  if (key && state.activeFilePath) {
    state.setDiffScopeForWorktree(key, "local");
    showFilesTool();
  }
}
