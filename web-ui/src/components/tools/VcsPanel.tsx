import { FileText } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { ChangedPathEntry, CommitLogEntry, FileScope, PrStatus } from "@/api/types";
import { DockedListLayout } from "@/components/layout/DockedListLayout";
import { VCS_LIST_DEFAULT_HEIGHT, VCS_LIST_DEFAULT_WIDTH } from "@/lib/layoutSizes";
import { FilePreviewPane } from "@/components/layout/FilePreviewPane";
import { ToolActionsHost } from "@/components/layout/TopActionsSlot";
import { splitOwnCommits } from "@/components/tools/VcsCommitRow";
import { VcsSubmodules } from "@/components/tools/VcsSubmodules";
import { VcsEmptyState } from "@/components/vcs/VcsEmptyState";
import { VcsSidebar } from "@/components/vcs/VcsSidebar";
import { useSidebarLevel } from "@/components/vcs/useSidebarLevel";
import { useSubmodules } from "@/components/vcs/useSubmodules";
import { getShaFiles, setShaFiles, useVcsCacheStore, vcsKey } from "@/components/vcs/vcsCacheStore";
import { VCS_PAGE_SIZE, useVcsCommits } from "@/components/vcs/useVcsCommits";
import { HOST_PRIORITY } from "@/context/TopActionsContext";
import { useToolsInset } from "@/context/ToolsInsetContext";
import { useSubmoduleCommits } from "@/hooks/useSubmoduleCommits";
import { useWorkspaceStore } from "@/hooks/useStore";

export { prStatusMessage } from "@/components/vcs/VcsPrSlot";

/**
 * Keeps the open commit's list in the cache while the sidebar is docked (no commit list is mounted then, and the
 * sidebar's subject, older/newer and `]`/`[` read that cache). Renders nothing; `useVcsCommits` is the owner.
 */
function VcsCommitNavSource({ api, id, scope, submodule }: { api: ApiInstance; id: string; scope: FileScope; submodule?: string }) {
  useVcsCommits({ api, id, scope, submodule });
  return null;
}

interface VcsPanelProps {
  api: ApiInstance;
  worktreeId: string;
  /** Worktree's base branch (e.g. "main"): the `since <base>` label and the `from <base>` divider. */
  baseBranch?: string;
  /** Worktree's own branch (kept for callers; the branch chip is gone, the worktree bar names the branch). */
  branch?: string;
  /** `"worktree"` (default) or `"project"` — which id namespace `worktreeId` indexes into. Project scope has no
   *  base-branch filter and no PR lookups. */
  scope?: FileScope;
  /** PR status from the session store (branch-guarded), for the PR slot's message row. */
  prStatus?: PrStatus | null;
}

interface CommitFiles {
  /** `${sha}|${submodule}`: the files belong to this commit only. */
  key: string;
  entries: ChangedPathEntry[];
  loading: boolean;
  error: string | null;
}

const NO_FILES: CommitFiles = { key: "", entries: [], loading: true, error: null };

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

/**
 * The VCS tab. ONE layout: `DockedListLayout` with the commit list always in the right dock. Nothing selected: the
 * content column is `VcsEmptyState` and the dock shows the compact list (then the Submodules section). A commit
 * selected: the dock flips to the two-level sidebar (`commit` = details + files, `list` = the compact list with the
 * open commit marked) and the file preview fills the content column. The dock node is never re-keyed or moved, so
 * opening the first commit does not remount it. Commit selection lives in the workspace store
 * (`vcsSelectedCommitByWorktree`); the sidebar level is local UI state here (Decision 7). Commit lists come from
 * `vcsCacheStore`; per-sha file lists are cached there too. Submodules have ONE fetch owner (`useSubmodules`) and
 * their expansion state lives here (`useSubmoduleCommits`) so it survives open/Back.
 */
export function VcsPanel({ api, worktreeId, baseBranch, branch, scope = "worktree", prStatus = null }: VcsPanelProps) {
  const isProject = scope === "project";
  const selected = useWorkspaceStore((s) => s.vcsSelectedCommitByWorktree[worktreeId] ?? null);
  const setSelectedCommitStore = useWorkspaceStore((s) => s.setVcsSelectedCommit);
  const sidebarVisible = useWorkspaceStore((s) => s.vcsSidebarVisibleByWorktree[worktreeId] ?? true);
  // The one visibility writer: the empty state's Show commits button forwards to it.
  const setSidebarVisible = useWorkspaceStore((s) => s.setVcsSidebarVisible);
  const { listHostsGlobal, listHostsPane } = useToolsInset();

  const sha = selected?.sha ?? null;
  const sub = selected?.submodule;

  // "since <base>" (true) / "all history" (false): the list's view option, owned here so the sidebar's older/newer
  // steps through the same list the user sees. Project scope never filters (see `VcsCommitList`).
  const [sinceMain, setSinceMain] = useState(true);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [files, setFiles] = useState<CommitFiles>(NO_FILES);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const showCommitsRef = useRef<HTMLButtonElement>(null);
  const baseLabel = baseBranch || "main";

  const sinceMainEff = !isProject && sinceMain;
  const submodulesState = useSubmodules(api, worktreeId, scope);
  const submodules = submodulesState.list;
  const uninitializedPaths = useMemo(
    () => new Set(submodules.filter((s) => s.status === "uninitialized").map((s) => s.path)),
    [submodules],
  );
  const submoduleCommits = useSubmoduleCommits(api, worktreeId, scope, uninitializedPaths);
  const { reset: resetSubmodules, expandOnly: expandSubmodule, refresh: refreshSubmoduleCommits } = submoduleCommits;
  const { refresh: refreshSubmodules, status: submodulesStatus } = submodulesState;

  // A worktree switch resets the since-main option and the open submodule rows (the level hook resets itself).
  useEffect(() => {
    setSinceMain(true);
    resetSubmodules();
  }, [worktreeId, scope, resetSubmodules]);

  // The open commit's submodule row expands itself (covers Back and a reload with a submodule commit open).
  useEffect(() => {
    if (sub && submodulesStatus === "ready") expandSubmodule(sub);
  }, [sub, submodulesStatus, expandSubmodule]);

  // A refetched submodule list (worktree:head, focus, refresh) also refreshes the logs of expanded rows.
  const submoduleList = submodulesState.list;
  const seenSubmoduleList = useRef(submoduleList);
  useEffect(() => {
    if (seenSubmoduleList.current === submoduleList) return;
    const first = seenSubmoduleList.current.length === 0;
    seenSubmoduleList.current = submoduleList;
    // Not on the first load, and not on the reset to [] that a worktree switch does.
    if (!first && submoduleList.length > 0) refreshSubmoduleCommits();
  }, [submoduleList, refreshSubmoduleCommits]);

  // The open commit's changed files: per-sha cache first, else one fetch (then cached forever).
  useEffect(() => {
    if (sha === null) return;
    const shaKey = vcsKey(scope, worktreeId, sub);
    const fileKey = `${sha}|${sub ?? ""}`;
    const cached = getShaFiles(shaKey, sha);
    if (cached) {
      setFiles({ key: fileKey, entries: cached, loading: false, error: null });
      setSelectedPath(cached[0]?.path ?? null);
      return;
    }
    let live = true;
    setFiles({ key: fileKey, entries: [], loading: true, error: null });
    setSelectedPath(null);
    api.listChangedPaths(worktreeId, "commit", sha, scope, sub).then(
      (list) => {
        if (!live) return;
        setShaFiles(shaKey, sha, list);
        setFiles({ key: fileKey, entries: list, loading: false, error: null });
        setSelectedPath(list[0]?.path ?? null);
      },
      (e: unknown) => {
        if (!live) return;
        setFiles({
          key: fileKey,
          entries: [],
          loading: false,
          error: e instanceof Error ? e.message : "Could not resolve commit sha",
        });
      },
    );
    return () => {
      live = false;
    };
  }, [api, worktreeId, scope, sha, sub]);

  // The list the sidebar's older/newer steps through: the cached page in the open commit's scope.
  const navKey = vcsKey(scope, worktreeId, sub);
  const cachedEntry = useVcsCacheStore((s) => s.entries[navKey]);
  const pageCommits = useMemo<CommitLogEntry[]>(
    () =>
      cachedEntry ? cachedEntry.commits.slice(0, cachedEntry.pageLimit > 0 ? cachedEntry.pageLimit : VCS_PAGE_SIZE) : [],
    [cachedEntry],
  );
  const hasRows = useVcsCacheStore((s) => (s.entries[vcsKey(scope, worktreeId)]?.commits.length ?? 0) > 0);

  // The level state machine and every focus move (dock show, open, Back) live in the hook.
  const sidebarLevel = useSidebarLevel({
    sha,
    sub,
    resetKey: `${worktreeId}|${scope}`,
    sidebarRef,
    sidebarVisible,
    hasRows,
    showCommitsRef,
  });

  const currentFiles = files.key === `${sha}|${sub ?? ""}` ? files : NO_FILES;
  const entries = currentFiles.entries;

  const navList = useMemo(() => (sinceMainEff ? splitOwnCommits(pageCommits) : pageCommits), [pageCommits, sinceMainEff]);
  // "since <base>" cannot be stepped for a submodule whose base pin this checkout does not have: no range, so
  // older/newer are forced off (not just titled).
  const pinMissing = !!sub && sinceMainEff && submodules.find((m) => m.path === sub)?.base?.kind === "missing";
  const navDisabledReason = pinMissing ? `${baseLabel}'s pin missing: range unknown` : undefined;
  const idx = sha === null ? -1 : navList.findIndex((c) => c.sha === sha);
  const canOlder = !pinMissing && idx >= 0 && idx < navList.length - 1;
  const canNewer = !pinMissing && idx > 0;
  const commitMeta = sha === null ? null : (pageCommits.find((c) => c.sha === sha) ?? null);

  const { openCommit: noteOpen, up: levelUp, clear: levelClear, noteStep } = sidebarLevel;
  const openCommit = (nextSha: string, nextSub?: string) => {
    noteOpen();
    setSelectedCommitStore(worktreeId, nextSha, nextSub);
  };
  const step = (delta: 1 | -1) => {
    const next = navList[idx + delta];
    if (!next) return;
    noteStep(delta === 1 ? "older" : "newer");
    setSelectedCommitStore(worktreeId, next.sha, sub);
  };
  const clearSelection = useCallback(() => {
    levelClear();
    setSelectedCommitStore(worktreeId, null);
  }, [worktreeId, setSelectedCommitStore, levelClear]);
  // Live-region line: only after a user open/step (the hook goes quiet on Back, reload and worktree switch).
  const announce =
    sidebarLevel.announcing && sha !== null
      ? idx >= 0
        ? `Commit ${idx + 1} of ${navList.length}: ${commitMeta?.subject ?? ""}`
        : `Commit ${sha.slice(0, 7)}`
      : "";
  const refreshAll = useCallback(() => {
    refreshSubmodules();
    refreshSubmoduleCommits();
  }, [refreshSubmodules, refreshSubmoduleCommits]);

  // One mount of the Submodules section, handed to the sidebar as the list's footer.
  const submodulesBlock = (
    <VcsSubmodules
      status={submodulesState.status}
      error={submodulesState.error}
      onRetry={refreshSubmodules}
      submodules={submodules}
      states={submoduleCommits.byPath}
      onToggle={submoduleCommits.toggle}
      onLoadMore={submoduleCommits.loadMore}
      onRetryCommits={submoduleCommits.retry}
      onOpenDiff={(nextSha, nextSub) => openCommit(nextSha, nextSub)}
      sinceMainEff={sinceMainEff}
      isProject={isProject}
      baseLabel={baseLabel}
      activePath={sub ?? null}
      activeSha={sub ? sha : null}
      onSwitchToAllHistory={() => setSinceMain(false)}
    />
  );

  const fileIndex = selectedPath ? entries.findIndex((e) => e.path === selectedPath) : -1;
  // The 35px bar is always there (it hosts the pane controls and the chip's reserve); its tab only while a file is open.
  const topbar = (
    <>
      <div className="files-topbar__tabs vcs-topbar__tabs">
        {sha !== null ? (
          <span className="files-topbar__tab vcs-topbar__file">
            <FileText size={13} aria-hidden />
            <span className="files-topbar__tab-name">{selectedPath ? baseName(selectedPath) : ""}</span>
            {fileIndex >= 0 ? (
              <span className="vcs-topbar__pos">
                {fileIndex + 1} of {entries.length}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
      {/* Same hosting rule as the Files bar: pane controls here unless the open list's header carries them. */}
      <ToolActionsHost
        when={!listHostsPane}
        priority={listHostsGlobal ? HOST_PRIORITY.filesBarFallback : HOST_PRIORITY.default}
      />
    </>
  );

  return (
    <DockedListLayout
      wt={worktreeId}
      open={sidebarVisible}
      handleLabel="commits"
      topbarClassName="vcs-topbar"
      topbar={topbar}
      sizeKey="vcs"
      defaultWidth={VCS_LIST_DEFAULT_WIDTH}
      defaultHeight={VCS_LIST_DEFAULT_HEIGHT}
      list={
        <div ref={sidebarRef} className="vcs-sidebar">
          {sha !== null ? <VcsCommitNavSource api={api} id={worktreeId} scope={scope} submodule={sub} /> : null}
          <VcsSidebar
            // With nothing open there is only the list; the dock itself is never re-keyed.
            level={sidebarLevel.level}
            tick={sidebarLevel.tick}
            stepDir={sidebarLevel.stepDir}
            announce={announce}
            activeSha={sha}
            footer={submodulesBlock}
            onClearSelection={clearSelection}
            list={{
              api,
              id: worktreeId,
              scope,
              branch,
              baseBranch,
              prStatus,
              onOpen: (nextSha) => openCommit(nextSha),
              sinceMain,
              onSinceMainChange: setSinceMain,
              onRefresh: refreshAll,
            }}
            detail={{
              api,
              scopeId: worktreeId,
              scope,
              submodule: sub,
              commit: commitMeta,
              sha: sha ?? "",
              entries,
              filesLoading: currentFiles.loading,
              filesError: currentFiles.error,
              selectedPath,
              onSelectPath: setSelectedPath,
              canOlder,
              canNewer,
              navDisabledReason,
              position: idx >= 0 ? { n: idx + 1, total: navList.length } : undefined,
              onOlder: () => step(1),
              onNewer: () => step(-1),
              onUp: levelUp,
            }}
          />
        </div>
      }
    >
      {sha === null ? (
        <VcsEmptyState
          ref={showCommitsRef}
          dockHidden={!sidebarVisible}
          onShowCommits={() => setSidebarVisible(worktreeId, true)}
        />
      ) : (
        <FilePreviewPane
          api={api}
          worktreeId={worktreeId}
          scope={scope}
          controlled={{
            path: selectedPath,
            scope: "commit",
            commitSha: sha,
            submodule: sub,
            deleted: entries.find((e) => e.path === selectedPath)?.status === "D",
          }}
        />
      )}
    </DockedListLayout>
  );
}
