import { forwardRef, useCallback, useImperativeHandle, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { ArtifactRow, FileScope } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { FileTreeSidebar } from "@/components/layout/FileTreeSidebar";
import { SearchPanel } from "@/components/tools/SearchPanel";
import { ReferencesPanel } from "@/components/tools/ReferencesPanel";
import { OutlinePanel } from "@/components/tools/OutlinePanel";
import { ArtifactsList } from "@/components/artifacts/ArtifactsList";
import { FolderScopeBar, useFolderScope } from "@/components/tools/folderScope";
import { SpaceSearch } from "@/components/tools/SpaceSearch";
import { checkoutOf } from "@/hooks/contentBridge";
import { useIsMobile } from "@/hooks/useIsMobile";
import { artifactTab } from "@/lib/baseLayout";
import { openContent } from "@/lib/openContent";
import { isSplitContent, useToolsBaseStore } from "@/lib/toolsPaneView";

interface FilesLeftPaneProps {
  api: ApiInstance;
  /** Context id: worktree id (scope="worktree") or project id (scope="project"). */
  worktreeId: string | null;
  scope?: FileScope;
}

/** Imperative handle exposing the active mode's tabbable row to
 *  the docked list's refocus effects (Phase 3.3/3.5a, B4a) — scoped to the
 *  ACTIVE mode's container, never a `display:none` inactive pane. */
export interface FilesLeftPaneHandle {
  focusActivePane: () => void;
}

/**
 * Mode-switching wrapper for the Files tool's left pane. The tree body,
 * search body, references body, outline body and artifacts body are ALWAYS mounted and CSS-hidden when inactive
 * (Requirement 9) — never conditionally unmounted on a rail-mode switch, so
 * each mode's async state survives.
 *
 * Houses the vertical/horizontal split orientation toggle on its overlay chrome (Revision 2 §3.f).
 */
export const FilesLeftPane = forwardRef<FilesLeftPaneHandle, FilesLeftPaneProps>(
  function FilesLeftPane({ api, worktreeId, scope = "worktree" }, ref) {
    const key = worktreeId ?? "__none__";
    const savedMode = useWorkspaceStore((s) => s.filesLeftPaneMode[key] ?? "tree");
    // A Vibe's folder has a tree and artifacts, nothing else.
    const isVibe = scope === "vibe";
    const mode = isVibe && savedMode !== "artifacts" ? "tree" : savedMode;

    const treeContainerRef = useRef<HTMLDivElement>(null);
    const searchContainerRef = useRef<HTMLDivElement>(null);
    const referencesContainerRef = useRef<HTMLDivElement>(null);
    const outlineContainerRef = useRef<HTMLDivElement>(null);
    const artifactsContainerRef = useRef<HTMLDivElement>(null);

    // Artifacts rows open as file tabs: in-repo by repo-relative path, outside the repo by the ABSOLUTE
    // path (R31; persisted durably by `openFileTabNew`, so `openFiles:changed` echoes keep the tab).
    const openFileTabNew = useWorkspaceStore((s) => s.openFileTabNew);
    const activeFilePath = useWorkspaceStore((s) => s.activeFilePath);
    const openArtifact = useCallback(
      (row: ArtifactRow) => {
        if (!worktreeId) return;
        if (isSplitContent()) {
          openContent(artifactTab(checkoutOf(worktreeId), row.id), { pin: true });
          return;
        }
        openFileTabNew(worktreeId, row.inRepo ? row.displayPath : row.path);
        // Artifacts open as file tabs, same on every size (the list stays open, the tab bar stays).
      },
      [worktreeId, openFileTabNew],
    );

    const folder = useFolderScope(worktreeId);
    const isMobile = useIsMobile();
    const base = useToolsBaseStore((s) => s.base);
    const spaceId = !isMobile && base?.kind === "space" ? base.id : null;

    useImperativeHandle(
      ref,
      () => ({
        focusActivePane() {
          const containerMap: Record<string, HTMLDivElement | null> = {
            tree: treeContainerRef.current,
            search: searchContainerRef.current,
            references: referencesContainerRef.current,
            outline: outlineContainerRef.current,
            artifacts: artifactsContainerRef.current,
          };
          const container = containerMap[mode] ?? treeContainerRef.current;
          const focusable =
            container?.querySelector<HTMLElement>("[tabindex='0']") ??
            container?.querySelector<HTMLElement>("[tabindex]");
          focusable?.focus({ preventScroll: true });
        },
      }),
      [mode],
    );

    return (
      <div className="files-left-pane">
        {folder && (mode === "tree" || mode === "search") ? <FolderScopeBar scope={folder} /> : null}
        <div
          ref={treeContainerRef}
          className={mode === "tree" ? "files-left-pane__body" : "files-left-pane__body files-left-pane__hidden"}
        >
          <FileTreeSidebar api={api} contextId={worktreeId} scope={scope} />
        </div>
        {isVibe ? null : (
          <div
            ref={searchContainerRef}
            className={mode === "search" ? "files-left-pane__body" : "files-left-pane__body files-left-pane__hidden"}
          >
            {spaceId ? (
              <SpaceSearch api={api} spaceId={spaceId} />
            ) : (
              <SearchPanel api={api} worktreeId={worktreeId} scope={scope} />
            )}
          </div>
        )}
        {isVibe ? null : (
          <div
            ref={outlineContainerRef}
            className={mode === "outline" ? "files-left-pane__body" : "files-left-pane__body files-left-pane__hidden"}
          >
            <OutlinePanel api={api} worktreeId={worktreeId} scope={scope} />
          </div>
        )}
        {isVibe ? null : (
          <div
            ref={referencesContainerRef}
            className={mode === "references" ? "files-left-pane__body" : "files-left-pane__body files-left-pane__hidden"}
          >
            <ReferencesPanel api={api} worktreeId={worktreeId} scope={scope} />
          </div>
        )}
        <div
          ref={artifactsContainerRef}
          className={mode === "artifacts" ? "files-left-pane__body" : "files-left-pane__body files-left-pane__hidden"}
        >
          {worktreeId ? (
            <ArtifactsList
              api={api}
              worktreeId={worktreeId}
              scope={scope}
              selectedPath={activeFilePath}
              onOpen={openArtifact}
              enabled={mode === "artifacts"}
            />
          ) : null}
        </div>
      </div>
    );
  },
);
