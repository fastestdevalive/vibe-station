import {
  Files,
  GitGraph,
  Globe,
  List,
  ListTree,
  MonitorSmartphone,
  Package,
  Search,
  SquareTerminal,
} from "lucide-react";
import { effectiveToolTab, isFilesLeftPaneOpen, useWorkspaceStore, type FilesLeftPaneMode } from "@/hooks/useStore";
import { useLayout } from "@/hooks/useLayout";
import { useIsMobile } from "@/hooks/useIsMobile";
import { runCommand } from "@/lib/commands";
import { openBlankBrowserTab } from "@/lib/openBrowser";
import { shortcutHints } from "@/lib/shortcutHints";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { useDevicesStore } from "@/store/devicesStore";
import { useVibesStore } from "@/store/vibesStore";

interface FilesLeftRailProps {
  /** Resolved context id: worktree id or direct-session project id. */
  worktreeId: string;
}

interface FileModeItem {
  mode: FilesLeftPaneMode;
  label: string;
  icon: typeof Files;
}

const FILE_MODES: FileModeItem[] = [
  { mode: "tree", label: "Switch to file tree", icon: Files },
  { mode: "search", label: "Search files", icon: Search },
  { mode: "outline", label: "Outline", icon: ListTree },
  { mode: "references", label: "References", icon: List },
];

/** Artifacts is a Files list mode too (Decision 12), but sits in the bottom group; no badge (Decision 13). */
const ARTIFACT_MODES: FileModeItem[] = [{ mode: "artifacts", label: "Artifacts", icon: Package }];

/**
 * Consolidated tools rail (Revision 2): a right-edge vertical column (desktop window
 * rail, canvas tile rail, phone in-pane rail); the host owns the border/stacking:
 * - Top group: Tree, Search, Outline, References (file tools and sub-modes)
 *   Clicking switches to Files tool and toggles/opens that sub-mode.
 * - Divider
 * - Bottom group: Browser (in-app browser), Artifacts (Files list mode), VCS; then a divider and Devices.
 * - Terminal (desktop splits), alone at the rail's bottom edge.
 */
export function FilesLeftRail({ worktreeId }: FilesLeftRailProps) {
  const { toolPanelTab, setToolPanelTab, toggleToolPanel } = useLayout();
  const effectiveTab = effectiveToolTab(toolPanelTab);
  const isMobile = useIsMobile();
  // A Vibe's folder is not a checkout: the file tree and Artifacts only.
  // Also from the Vibes list: the context is bound an effect after the first paint.
  const listed = useVibesStore((s) => s.vibes.some((v) => v.id === worktreeId));
  const isVibe = useWorkspaceStore((s) => s.activeVibeContextId === worktreeId) || listed;

  const savedMode = useWorkspaceStore((s) => s.filesLeftPaneMode[worktreeId] ?? "tree");
  const mode = isVibe && savedMode !== "artifacts" ? "tree" : savedMode;
  const setFilesLeftPaneMode = useWorkspaceStore((s) => s.setFilesLeftPaneMode);
  const fileTreeVisible = useWorkspaceStore((s) => s.fileTreeVisible);
  const toggleFileTree = useWorkspaceStore((s) => s.toggleFileTree);
  const closeFilesLeftPane = useWorkspaceStore((s) => s.closeFilesLeftPane);
  // The VCS icon's dock visibility, independent of the Files rail-mode state.
  const vcsSidebarVisible = useWorkspaceStore((s) => s.vcsSidebarVisibleByWorktree[worktreeId] ?? true);
  const setVcsSidebarVisible = useWorkspaceStore((s) => s.setVcsSidebarVisible);

  const handleModeClick = (clickedMode: FilesLeftPaneMode) => {
    if (effectiveTab !== "files") {
      setToolPanelTab("files");
      if (!fileTreeVisible) {
        toggleFileTree();
      }
      setFilesLeftPaneMode(worktreeId, clickedMode);
      return;
    }

    if (isFilesLeftPaneOpen(fileTreeVisible, mode) && mode === clickedMode) {
      // Press active icon again to close
      closeFilesLeftPane(worktreeId);
    } else {
      // Open if closed or switch mode
      if (!fileTreeVisible) {
        toggleFileTree();
      }
      setFilesLeftPaneMode(worktreeId, clickedMode);
    }
  };

  const isVcsActive = effectiveTab === "vcs";
  // Selects the VCS tab; when already there it toggles the commit dock like the Files icons do. Pressed = the VCS
  // tab is active (as for a Files mode, independent of the dock being open).
  const vcsPressed = isVcsActive;

  // With splits the globe opens a page tab and is never "selected"; otherwise it selects the Browser panel.
  const splits = useToolsBaseStore((s) => s.base != null) && !isMobile;
  const browserActive = !splits && effectiveTab === "browser";
  const browserLabel = splits ? "New browser tab" : "Browser";
  const handleBrowserClick = () => {
    if (splits) openBlankBrowserTab(worktreeId);
    else setToolPanelTab("browser");
  };

  const handleVcsClick = () => {
    if (effectiveTab !== "vcs") {
      setToolPanelTab("vcs");
      return;
    }
    // Already on VCS: the icon opens / closes the commit dock exactly like the Files icons, with or without a
    // commit open (the dock slides away; the content column reflows).
    setVcsSidebarVisible(worktreeId, !vcsSidebarVisible);
  };

  const devicesPressed = effectiveTab === "devices";
  const deviceList = useDevicesStore((st) => st.list);
  const devicesTitle = deviceList
    ? `Devices on ${deviceList.machine}${
        deviceList.devices.some((d) => d.status === "unauthorized") ? ": a phone waits for you to allow it" : ""
      }`
    : "Devices";
  const devicesListVisible = useWorkspaceStore((s) => s.devicesListVisible);
  const setDevicesListVisible = useWorkspaceStore((s) => s.setDevicesListVisible);
  const handleDevicesClick = () => {
    if (!devicesPressed) {
      setToolPanelTab("devices");
      if (!devicesListVisible) setDevicesListVisible(true);
    }
    // On phones the rail is inside the pane, so a second press goes back to the files.
    else if (isMobile) setToolPanelTab("files");
    // With splits the list opens / closes beside the rail; without them the pane is the list, so it closes.
    else if (splits) setDevicesListVisible(!devicesListVisible);
    else toggleToolPanel();
  };

  return (
    <div
      className="files-left-rail files-left-rail--column"
      role="toolbar"
      aria-label="Tools rail"
      aria-orientation="vertical"
    >
      {/* Top group: Tree, Search, Outline, References */}
      <div
        className="files-left-rail__group"
        role="group"
        aria-label="Files modes"
      >
        {(isVibe ? FILE_MODES.slice(0, 1) : FILE_MODES).map((fm) => {
          const Icon = fm.icon;
          // Active whenever the Files tool is selected AND this is the current
          // sub-mode — independent of the panel's open/closed visibility, so a
          // collapsed panel still shows which mode is selected (clicking the
          // icon again re-opens it in that mode).
          const isActive = effectiveTab === "files" && mode === fm.mode;
          return (
            <button
              key={fm.mode}
              type="button"
              aria-label={fm.label}
              aria-pressed={isActive}
              title={fm.label}
              className={`files-left-rail__btn${isActive ? " files-left-rail__btn--active" : ""}`}
              onClick={() => handleModeClick(fm.mode)}
            >
              <Icon size={16} />
            </button>
          );
        })}
      </div>

      <div className="files-left-rail__divider" role="separator" />

      {/* Bottom group: Browser, Artifacts (list mode), VCS */}
      <div
        className="files-left-rail__group"
        role="group"
        aria-label="Tool selection"
      >
        {isVibe ? null : <button
          type="button"
          aria-label={browserLabel}
          aria-pressed={splits ? undefined : browserActive}
          title={browserLabel}
          className={`files-left-rail__btn${browserActive ? " files-left-rail__btn--active" : ""}`}
          onClick={handleBrowserClick}
        >
          <Globe size={16} />
        </button>}

        {ARTIFACT_MODES.map((fm) => {
          const Icon = fm.icon;
          const isActive = effectiveTab === "files" && mode === fm.mode;
          return (
            <button
              key={fm.mode}
              type="button"
              aria-label={fm.label}
              aria-pressed={isActive}
              title={fm.label}
              className={`files-left-rail__btn${isActive ? " files-left-rail__btn--active" : ""}`}
              onClick={() => handleModeClick(fm.mode)}
            >
              <Icon size={16} />
            </button>
          );
        })}

        {isVibe ? null : <button
          type="button"
          aria-label="Version Control"
          aria-pressed={vcsPressed}
          title="Version Control"
          className={`files-left-rail__btn${vcsPressed ? " files-left-rail__btn--active" : ""}`}
          onClick={handleVcsClick}
        >
          <GitGraph size={16} />
        </button>}
      </div>

      {isVibe ? null : (
        <>
          <div className="files-left-rail__divider" role="separator" />
          <button
            type="button"
            aria-label="Devices"
            aria-pressed={devicesPressed}
            title={devicesTitle}
            className={`files-left-rail__btn${devicesPressed ? " files-left-rail__btn--active" : ""}`}
            onClick={handleDevicesClick}
          >
            <MonitorSmartphone size={16} />
          </button>
        </>
      )}

      {/* Pinned to the rail's bottom edge. Phones and canvas tiles have a terminal dock or tile instead. */}
      {splits && !isVibe ? (
        <button
          type="button"
          aria-label="Terminal"
          title={`Terminal (${shortcutHints().terminal})`}
          className="files-left-rail__btn files-left-rail__btn--bottom"
          onClick={() => runCommand("toggleTerminal")}
        >
          <SquareTerminal size={16} />
        </button>
      ) : null}
    </div>
  );
}
