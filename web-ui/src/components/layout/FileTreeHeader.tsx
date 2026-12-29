import type { CompareBase, DiffScope } from "@/api/types";
import { useFilesCompareBase } from "@/hooks/useDefaultCompare";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { RailHeader } from "@/components/layout/RailHeader";
import { RailMenu } from "@/components/layout/ViewOptionsMenu";

interface FileTreeHeaderProps {
  /** Browsing context id (worktree id, or project id for direct sessions) —
   *  used to read/write the per-context scope slices. */
  contextId: string | null;
  /** Project scope (direct sessions) has no branch concept — hides the
   *  local/branch scope chips (always local), but the diff-view toggle
   *  itself still shows: a direct session's git status is always "local",
   *  so there's nothing to pick, just something to view. */
  isProject?: boolean;
  /** A Vibe's folder: no git, so only the title. */
  isPlainFolder?: boolean;
}

/** One "Compare against" menu entry. */
interface CompareOption {
  key: "local" | CompareBase;
  scope: "local" | "branch";
  base: CompareBase;
  label: string;
}

/**
 * The Files tool's left-pane header (extracted from `FileTreeSidebar`, Phase 3.3):
 * the "Files"/"Changes" title, the single local/branch scope selector, and the
 * diff-view toggle. Self-contained — it reads the scope slices it needs from the
 * store itself (keyed by `contextId`) and owns the diff-mode carry-over logic, so
 * `FileTreeSidebar` renders it internally by default AND `FilesLeftPane`/any other
 * caller can render it standalone without duplicating the markup or the logic.
 */
export function FileTreeHeader({ contextId, isProject = false, isPlainFolder = false }: FileTreeHeaderProps) {
  const setDiffScopeForWorktree = useWorkspaceStore((s) => s.setDiffScopeForWorktree);
  const setTreeScopeForWorktree = useWorkspaceStore((s) => s.setTreeScopeForWorktree);

  const scopeRaw = useWorkspaceStore((s) =>
    contextId ? s.diffScopeByWorktree[contextId] : undefined,
  );
  // Project scope has no git/diff — force plain file view.
  const scope: DiffScope = scopeRaw ?? "none";

  // Separate local/branch scope for the PLAIN tree (diff mode off) — kept in
  // its own store slice so picking "branch" here never flips `scope` (which
  // FilePreviewPane also reads) and switches the Files header into the flat
  // "Changes" list / full-diff-preview mode. That mode toggle stays the sole
  // job of the "Changes" toggle button, per Task A.2.
  const treeScopeRaw = useWorkspaceStore((s) =>
    contextId ? s.treeScopeByWorktree[contextId] : undefined,
  );
  const treeScope: "local" | "branch" = treeScopeRaw ?? "local";

  const diffMode = scope !== "none";
  // Which local/branch scope currently drives the PLAIN tree's per-file
  // status/LOC: the shared `scope` while the flat Changes list is showing, or
  // the tree's own independent `treeScope` while browsing the plain tree.
  const effectiveTreeScope: "local" | "branch" = diffMode
    ? scope === "branch"
      ? "branch"
      : "local"
    : treeScope;

  function setScope(next: DiffScope) {
    if (contextId) setDiffScopeForWorktree(contextId, next);
  }

  function toggleDiffMode() {
    if (scope === "none") {
      // Entering diff mode: seed the Changes list's scope FROM the plain
      // tree's current scope, so it opens showing the same local/branch
      // selection the user just had.
      setScope(treeScope);
    } else {
      // Leaving diff mode: mirror the live diff-mode scope back into the
      // plain tree's own slice, so returning to the tree preserves whatever
      // scope was active in the Changes list.
      if (contextId) setTreeScopeForWorktree(contextId, scope === "branch" ? "branch" : "local");
      setScope("none");
    }
  }

  // Header selector's onChange: routes to whichever store slice is currently
  // "live" — the shared diff `scope` while the flat Changes list is showing, or
  // the tree-only `treeScope` while browsing the plain tree, so picking a scope
  // there never flips diff mode on (Task A.2).
  function handleTreeScopeChipChange(next: DiffScope) {
    if (next !== "local" && next !== "branch") return;
    if (diffMode) {
      setScope(next);
    } else if (contextId) {
      setTreeScopeForWorktree(contextId, next);
    }
  }

  const setCompareBaseForWorktree = useWorkspaceStore((s) => s.setCompareBaseForWorktree);
  const { defaultBranch, compareBase } = useFilesCompareBase(contextId, isProject ? "project" : "worktree");

  // The compare-base label reads the worktree's real base branch ("vs main"); project scope has none.
  const baseBranch = useServerStore((s) => (contextId ? s.worktrees.find((w) => w.id === contextId)?.baseBranch : undefined)) || "main";

  const compareOptions: CompareOption[] = [
    { key: "local", scope: "local", base: "base", label: "vs HEAD" },
    { key: "base", scope: "branch", base: "base", label: `vs ${baseBranch}` },
    ...(defaultBranch ? [{ key: "default", scope: "branch", base: "default", label: `vs ${defaultBranch}` } as const] : []),
  ];
  // Before the server store loads there is no default entry yet, even if the stored compare base is "default".
  const selectedKey = effectiveTreeScope === "local" ? "local" : defaultBranch ? compareBase : "base";
  const selectedLabel = compareOptions.find((o) => o.key === selectedKey)?.label ?? "vs HEAD";

  if (isPlainFolder) {
    return <RailHeader mode="tree" className="file-tree-sidebar-header" left={<span className="rail-header__title">Files</span>} />;
  }

  return (
    <RailHeader
      mode="tree"
      className="file-tree-sidebar-header"
      left={
        // Files | Changes: the two halves of one switch (the Changes half keeps its "Changes view on/off" name).
        <div className="rail-seg" role="group" aria-label="Files or changes">
          <button
            type="button"
            className="rail-seg__btn"
            aria-pressed={!diffMode}
            aria-label="Files"
            title="Show the file tree"
            onClick={() => {
              if (diffMode) toggleDiffMode();
            }}
          >
            Files
          </button>
          <button
            type="button"
            className="rail-seg__btn"
            aria-pressed={diffMode}
            aria-label={diffMode ? "Changes view on" : "Changes view off"}
            title="Show changed files"
            onClick={toggleDiffMode}
          >
            Changes
          </button>
        </div>
      }
      right={
        isProject ? null : (
          <RailMenu
            label="Compare against"
            variant="text"
            text={selectedLabel}
            itemCount={compareOptions.length}
          >
            {(close) => (
              <>
                {compareOptions.map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selectedKey === o.key}
                    className="rail-menu__item"
                    onClick={() => {
                      // "vs HEAD" leaves the stored compare base alone; only the branch entries choose it.
                      if (o.scope === "branch" && contextId) setCompareBaseForWorktree(contextId, o.base);
                      handleTreeScopeChipChange(o.scope);
                      close(true);
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </>
            )}
          </RailMenu>
        )
      }
    />
  );
}
