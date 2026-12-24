import { FileText } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { ChangedPathEntry, CommitLogEntry, CompareBase, FileScope, PrStatus } from "@/api/types";
import { DockedListLayout } from "@/components/layout/DockedListLayout";
import { VCS_LIST_DEFAULT_HEIGHT, VCS_LIST_DEFAULT_WIDTH } from "@/lib/layoutSizes";
import { FilePreviewPane } from "@/components/layout/FilePreviewPane";
import { ToolActionsHost } from "@/components/layout/TopActionsSlot";
import { splitOwnCommits } from "@/components/tools/VcsCommitRow";
import { VcsSubmodules } from "@/components/tools/VcsSubmodules";
import { FolderScopeBar, useFolderScope } from "@/components/tools/folderScope";
import { checkoutOf } from "@/hooks/contentBridge";
import { commitTab } from "@/lib/baseLayout";
import { focusedContentTab, openContent } from "@/lib/openContent";
import type { VcsRange } from "@/components/vcs/VcsCommitList";
import { VcsEmptyState } from "@/components/vcs/VcsEmptyState";
import { VcsSidebar } from "@/components/vcs/VcsSidebar";
import { useSidebarLevel } from "@/components/vcs/useSidebarLevel";
import { useSubmodules } from "@/components/vcs/useSubmodules";
import { getShaFiles, setShaFiles, useVcsCacheStore, vcsKey, vcsListKey } from "@/components/vcs/vcsCacheStore";
import { VCS_PAGE_SIZE, useVcsCommits } from "@/components/vcs/useVcsCommits";
import { HOST_PRIORITY } from "@/context/TopActionsContext";
import { useToolsInset } from "@/context/ToolsInsetContext";
import { useDefaultCompareBranch } from "@/hooks/useDefaultCompare";
import { useSubmoduleCommits } from "@/hooks/useSubmoduleCommits";
import { useWorkspaceStore } from "@/hooks/useStore";

export { prStatusMessage } from "@/components/vcs/VcsPrSlot";

/**
 * Keeps the open commit's list in the cache while the sidebar is docked (no commit list is mounted then, and the
 * sidebar's subject, older/newer and `]`/`[` read that cache). Renders nothing; `useVcsCommits` is the owner.
 */
function VcsCommitNavSource({
  api,
  id,
  scope,
  submodule,
  dir,
  compareBase,
}: {
  api: ApiInstance;
  id: string;
  scope: FileScope;
  submodule?: string;
  dir?: string;
  compareBase: CompareBase;
}) {
  useVcsCommits({ api, id, scope, submodule, dir, compareBase });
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
  /** Commits open as split tabs, so there is no detail level or diff here. */
  listOnly?: boolean;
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
export function VcsPanel({ api, worktreeId, baseBranch, branch, scope = "worktree", prStatus = null, listOnly = false }: VcsPanelProps) {
  const isProject = scope === "project";
  const selected = useWorkspaceStore((s) => s.vcsSelectedCommitByWorktree[worktreeId] ?? null);
  const setSelectedCommitStore = useWorkspaceStore((s) => s.setVcsSelectedCommit);
  const sidebarVisible = useWorkspaceStore((s) => s.vcsSidebarVisibleByWorktree[worktreeId] ?? true);
  // The one visibility writer: the empty state's Show commits button forwards to it.
  const setSidebarVisible = useWorkspaceStore((s) => s.setVcsSidebarVisible);
  const { listHostsGlobal, listHostsPane } = useToolsInset();

  // A commit picked in the single-pane view must not reopen here.
  const sha = listOnly ? null : (selected?.sha ?? null);
  const sub = listOnly ? undefined : selected?.submodule;
  const folder = useFolderScope(worktreeId);

  // "since <base>" / "since <default>" / "all history": the list's view option, owned here so the sidebar's older/newer
  // steps through the same list the user sees. Project scope never filters (see `VcsCommitList`).
  const [range, setRange] = useState<VcsRange>("base");
  // The compare base last chosen; "all history" only turns the filter off, so it keeps this one.
  const [rangeBase, setRangeBase] = useState<CompareBase>("base");
  const changeRange = (next: VcsRange) => {
    setRange(next);
    if (next !== "all") setRangeBase(next);
  };
  // A worktree switch resets the range during render, so no request goes out with the previous worktree's choice.
  const rangeOwner = `${scope}:${worktreeId}`;
  const [seenRangeOwner, setSeenRangeOwner] = useState(rangeOwner);
  if (seenRangeOwner !== rangeOwner) {
    setSeenRangeOwner(rangeOwner);
    setRange("base");
    setRangeBase("base");
  }
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [files, setFiles] = useState<CommitFiles>(NO_FILES);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const showCommitsRef = useRef<HTMLButtonElement>(null);
  const baseBranchName = baseBranch || "main";

  const ownCommitsOnly = !isProject && range !== "all";
  const defaultBranch = useDefaultCompareBranch(worktreeId, scope);
  const compareBase: CompareBase = rangeBase === "default" && defaultBranch ? "default" : "base";
  // The name of the branch `compareBase` stands for, used in every label.
  const compareBranch = compareBase === "default" && defaultBranch ? defaultBranch : baseBranchName;
  const submodulesState = useSubmodules(api, worktreeId, scope, compareBase);
  const submodules = submodulesState.list;
  const uninitializedPaths = useMemo(
    () => new Set(submodules.filter((s) => s.status === "uninitialized").map((s) => s.path)),
    [submodules],
  );
  const submoduleCommits = useSubmoduleCommits(api, worktreeId, scope, uninitializedPaths, compareBase);
  const { reset: resetSubmodules, expandOnly: expandSubmodule, refresh: refreshSubmoduleCommits } = submoduleCommits;
  const { refresh: refreshSubmodules, status: submodulesStatus } = submodulesState;

  // A worktree switch resets the open submodule rows (the range resets above; the level hook resets itself).
  useEffect(() => {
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
  const navKey = vcsListKey(scope, worktreeId, sub, compareBase);
  const cachedEntry = useVcsCacheStore((s) => s.entries[navKey]);
  const pageCommits = useMemo<CommitLogEntry[]>(
    () =>
      cachedEntry ? cachedEntry.commits.slice(0, cachedEntry.pageLimit > 0 ? cachedEntry.pageLimit : VCS_PAGE_SIZE) : [],
    [cachedEntry],
  );
  const hasRows = useVcsCacheStore((s) => (s.entries[vcsListKey(scope, worktreeId, undefined, compareBase)]?.commits.length ?? 0) > 0);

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

  const navList = useMemo(() => (ownCommitsOnly ? splitOwnCommits(pageCommits) : pageCommits), [pageCommits, ownCommitsOnly]);
  // "since <base>" cannot be stepped for a submodule whose base pin this checkout does not have: no range, so
  // older/newer are forced off (not just titled).
  const pinMissing = !!sub && ownCommitsOnly && submodules.find((m) => m.path === sub)?.base?.kind === "missing";
  const navDisabledReason = pinMissing ? `${compareBranch}'s pin missing: range unknown` : undefined;
  const idx = sha === null ? -1 : navList.findIndex((c) => c.sha === sha);
  const canOlder = !pinMissing && idx >= 0 && idx < navList.length - 1;
  const canNewer = !pinMissing && idx > 0;
  const commitMeta = sha === null ? null : (pageCommits.find((c) => c.sha === sha) ?? null);

  const { openCommit: noteOpen, up: levelUp, clear: levelClear, noteStep } = sidebarLevel;
  // Folder scoping: git resolves upward, so a folder is part of its checkout's repo unless it is a submodule.
  const folderSub = folder ? submodules.find((m) => folder.dir === m.path || folder.dir.startsWith(`${m.path}/`)) : undefined;
  const listSubmodule = folder?.scoped ? folderSub?.path : undefined;
  const listDir = folder?.scoped && !folderSub ? folder.dir : undefined;
  const focused = listOnly ? focusedContentTab() : null;
  const focusedSha = focused?.kind === "commit" && "sha" in focused ? (focused.sha as string) : null;
  const openCommit = (nextSha: string, nextSub?: string) => {
    if (listOnly) {
      const tab = commitTab(checkoutOf(worktreeId), nextSha, { preview: true });
      openContent(nextSub ? { ...tab, submodule: nextSub } : tab, { pin: false });
      return;
    }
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
      ownCommitsOnly={ownCommitsOnly}
      isProject={isProject}
      compareBranch={compareBranch}
      activePath={sub ?? null}
      activeSha={sub ? sha : null}
      onSwitchToAllHistory={() => changeRange("all")}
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

  const sidebar = (
    <VcsSidebar
      // With nothing open there is only the list; the dock itself is never re-keyed.
      level={listOnly ? "list" : sidebarLevel.level}
      tick={sidebarLevel.tick}
      stepDir={sidebarLevel.stepDir}
      announce={announce}
      activeSha={listOnly ? focusedSha : sha}
      footer={submodulesBlock}
      onClearSelection={clearSelection}
      list={{
        api,
        id: worktreeId,
        scope,
        submodule: listSubmodule,
        dir: listDir,
        branch,
        baseBranch,
        prStatus,
        onOpen: (nextSha) => openCommit(nextSha, listSubmodule),
        range,
        onRangeChange: changeRange,
        compareBase,
        compareBranch,
        defaultBranch,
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
  );
  const repoName = scope === "project" ? "project" : "worktree";

  return (
    <DockedListLayout
      wt={worktreeId}
      open={sidebarVisible}
      handleLabel="commits"
      topbarClassName="vcs-topbar"
      topbar={listOnly ? <ToolActionsHost when={!listHostsPane} /> : topbar}
      sizeKey="vcs"
      defaultWidth={VCS_LIST_DEFAULT_WIDTH}
      defaultHeight={VCS_LIST_DEFAULT_HEIGHT}
      list={
        <div ref={sidebarRef} className={folder ? "vcs-sidebar tools-list-col" : "vcs-sidebar"}>
          {sha !== null ? (
            <VcsCommitNavSource api={api} id={worktreeId} scope={scope} submodule={sub} compareBase={compareBase} />
          ) : null}
          {folder ? (
            <>
              <FolderScopeBar
                scope={folder}
                folderLabel={folderSub ? "Submodule" : undefined}
                wholeLabel={folderSub ? "Parent repo" : "Whole repo"}
              />
              <div className="tools-note">
                {folderSub
                  ? `/${folder.dir} is in the submodule ${folderSub.path}, its own repo.`
                  : `/${folder.dir} is part of this ${repoName}'s repo.`}
              </div>
              <div>{sidebar}</div>
            </>
          ) : (
            sidebar
          )}
        </div>
      }
    >
      {listOnly ? null : sha === null ? (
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
