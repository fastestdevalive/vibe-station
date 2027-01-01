import { File, FileText, Folder, FolderOpen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FileContextItems } from "@/components/details/FileContextMenu";
import type { DetailsTarget } from "@/components/details/detailsStore";
import { useRowContextMenu } from "@/components/details/useRowContextMenu";
import type { ApiInstance } from "@/api";
import type { ChangedPathEntry, DiffScope, FileScope, GitStatusChar, TreeEntry } from "@/api/types";
import { useFilesCompareBase } from "@/hooks/useDefaultCompare";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useTreeWatch } from "@/hooks/useSubscription";
import { useRovingListNav, type RovingRow } from "@/hooks/useRovingListNav";
import { ChangedFileList } from "@/components/layout/ChangedFileList";
import { isTextLikeFile } from "@/lib/fileKind";
import { isArtifactTabPath } from "@/lib/artifactTabPath";
import { FileTreeHeader } from "@/components/layout/FileTreeHeader";
import { splitByDir, useFolderScope } from "@/components/tools/folderScope";
import { checkoutOf, pinNextOpen } from "@/hooks/contentBridge";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useServerStore } from "@/hooks/useServerStore";
import { openNewAgentDraft } from "@/lib/projectDraft";
import { fileTab } from "@/lib/baseLayout";
import { openFileFromMap } from "@/components/map/openFromMap";
import { openBase } from "@/lib/baseRoutes";
import { openContent } from "@/lib/openContent";
import { isTabVisibleAgent } from "@/lib/sessionVisibility";
import { isSplitContent, useToolsBaseStore } from "@/lib/toolsPaneView";

/** Sort folders before files, then alphabetical (case-insensitive). */
function sortEntries(entries: TreeEntry[]): TreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function gitStatusBadgeChar(status: GitStatusChar): string {
  switch (status) {
    case "?":
      return "A";
    case "A":
      return "A";
    case "M":
      return "M";
    case "D":
      return "D";
    case "R":
      return "R";
    default:
      return "?";
  }
}

/** Aggregate git tint for a directory from descendant paths (ao-142-style). */
function dirAggregateStatus(dirPath: string, m: Map<string, GitStatusChar>): GitStatusChar | undefined {
  const prefix = `${dirPath}/`;
  let hasMod = false;
  let hasNew = false;
  for (const [p, s] of m) {
    if (p === dirPath || p.startsWith(prefix)) {
      if (s === "M" || s === "D" || s === "R") hasMod = true;
      if (s === "A" || s === "?") hasNew = true;
    }
  }
  if (hasMod) return "M";
  if (hasNew) return "A";
  return undefined;
}

function rowGitModifier(path: string, isDir: boolean, m: Map<string, GitStatusChar>): string {
  const st = isDir ? dirAggregateStatus(path, m) : m.get(path);
  if (!st) return "";
  const token = st === "?" ? "U" : st;
  return ` tree-row--git-${token}`;
}

/** A flattened, renderable row derived from `root` + `expanded` + `childrenByPath`
 *  — Decision 2's flat-row shape shared with `useRovingListNav`. */
interface FlatRow extends RovingRow {
  name: string;
  type: TreeEntry["type"];
  level: number;
  ignored?: boolean;
}

/** Depth-first flatten of the visible portion of the tree (expanded dirs whose
 *  children have already loaded contribute their children; a not-yet-loaded
 *  expanded dir simply contributes no children rows yet). */
function flattenVisible(
  entries: TreeEntry[],
  level: number,
  expanded: Set<string>,
  childrenByPath: Map<string, TreeEntry[]>,
  out: FlatRow[],
): void {
  for (const e of entries) {
    const isDir = e.type === "dir";
    out.push({ path: e.path, name: e.name, type: e.type, level, expandable: isDir, ...(e.ignored ? { ignored: true } : {}) });
    if (isDir && expanded.has(e.path)) {
      const children = childrenByPath.get(e.path);
      if (children) flattenVisible(children, level + 1, expanded, childrenByPath, out);
    }
  }
}

interface FileTreeSidebarProps {
  api: ApiInstance;
  /** Context id: worktree id (fileScope="worktree") or project id ("project").
   *  Falls back to the active worktree when omitted (worktree callers). */
  contextId?: string | null;
  scope?: FileScope;
}

export function FileTreeSidebar({ api, contextId, scope: fileScope = "worktree" }: FileTreeSidebarProps) {
  const storeWorktreeId = useWorkspaceStore((s) => s.activeWorktreeId);
  // The browsing context id: explicit prop (project or worktree) or the store's
  // active worktree for legacy callers.
  const activeWorktreeId = contextId !== undefined ? contextId : storeWorktreeId;
  const isProject = fileScope === "project";
  const activeFilePath = useWorkspaceStore((s) => s.activeFilePath);
  const setActiveFile = useWorkspaceStore((s) => s.setActiveFile);
  const openFileTabNew = useWorkspaceStore((s) => s.openFileTabNew);
  const setToolPanelTab = useWorkspaceStore((s) => s.setToolPanelTab);
  const setFocusedPane = useWorkspaceStore((s) => s.setFocusedPane);
  const pendingReveal = useWorkspaceStore((s) => s.pendingTreeReveal);
  const clearTreeReveal = useWorkspaceStore((s) => s.clearTreeReveal);
  const [flashPath, setFlashPath] = useState<string | null>(null);

  const scopeRaw = useWorkspaceStore((s) =>
    activeWorktreeId ? s.diffScopeByWorktree[activeWorktreeId] : undefined,
  );
  const scope: DiffScope = scopeRaw ?? "none";

  // Separate local/branch scope for the PLAIN tree (diff mode off) — kept in
  // its own store slice so picking "branch" here never flips `scope` (which
  // FilePreviewPane also reads) and switches the Files header into the flat
  // "Changes" list / full-diff-preview mode. That mode toggle stays the sole
  // job of the "Changes" toggle button, per Task A.2.
  const treeScopeRaw = useWorkspaceStore((s) =>
    activeWorktreeId ? s.treeScopeByWorktree[activeWorktreeId] : undefined,
  );
  const treeScope: "local" | "branch" = treeScopeRaw ?? "local";

  const folder = useFolderScope(activeWorktreeId);
  const rootDir = folder?.scoped ? folder.dir : "";
  const isMobile = useIsMobile();
  // A Vibe's folder is plain: no git markers, and no agents start in a subfolder of it.
  const isVibe = fileScope === "vibe";
  const splits = useToolsBaseStore((s) => s.base != null) && !isMobile && !isVibe;
  const sessions = useServerStore((s) => s.sessions);
  // Agents that start in each folder of this checkout (shown on its tree row).
  const agentsByDir = useMemo(() => {
    const m = new Map<string, number>();
    if (!splits) return m;
    for (const s of sessions) {
      const here = isProject ? !s.worktreeId && s.projectId === activeWorktreeId : s.worktreeId === activeWorktreeId;
      if (here && s.dir && s.archivedAt == null && isTabVisibleAgent(s)) m.set(s.dir, (m.get(s.dir) ?? 0) + 1);
    }
    return m;
  }, [splits, sessions, isProject, activeWorktreeId]);

  const [root, setRoot] = useState<TreeEntry[]>([]);
  // Which root `root` holds, and which root couldn't be read (folder gone from disk).
  const rootKey = `${fileScope}:${activeWorktreeId}:${rootDir}`;
  const shownRootRef = useRef<string | null>(null);
  const [failedRoot, setFailedRoot] = useState<string | null>(null);
  const rootFailed = failedRoot === rootKey;
  // The root that has been read: an empty folder says so only once it is known to be empty.
  const [loadedRoot, setLoadedRoot] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Hoisted from the old per-node TreeNode: one map of dir path -> its
  // (sorted) children, owned by FileTreeSidebar itself so a flat row list
  // can be derived without a recursive component tree (Decision 2).
  const [childrenByPath, setChildrenByPath] = useState<Map<string, TreeEntry[]>>(new Map());
  const [localChanged, setLocalChanged] = useState<ChangedPathEntry[]>([]);
  const [branchChanged, setBranchChanged] = useState<ChangedPathEntry[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [branchLoading, setBranchLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const { lastChanged } = useTreeWatch(api, activeWorktreeId, fileScope);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const treeHasFocusRef = useRef(false);

  const diffMode = scope !== "none";
  // Which local/branch scope currently drives the PLAIN tree's per-file
  // status/LOC: the shared `scope` while the flat Changes list is showing
  // (unchanged from before), or the tree's own independent `treeScope` while
  // browsing the plain tree (Task A.4 — new).
  const effectiveTreeScope: "local" | "branch" = diffMode
    ? scope === "branch"
      ? "branch"
      : "local"
    : treeScope;

  const { defaultBranch, compareBase } = useFilesCompareBase(activeWorktreeId, fileScope);
  // What the branch-scope counts are against, for row menus and Details.
  const branchBaseLabel = compareBase === "default" && defaultBranch ? defaultBranch : "base branch";

  // Plain-tree badge/LOC source: local scope keeps today's behavior (the
  // local-only changed-paths fetch); branch scope reflects the diff against
  // the base branch instead, using the same `branchChanged` fetch diff-mode
  // already performs for the flat Changes list (Task A.4) — one endpoint,
  // one fetch, shared by both tree modes.
  const treeSourceEntries = effectiveTreeScope === "branch" ? branchChanged : localChanged;

  const gitStatusByPath = useMemo(() => {
    const m = new Map<string, GitStatusChar>();
    for (const e of treeSourceEntries) {
      m.set(e.path, e.status);
    }
    return m;
  }, [treeSourceEntries]);

  const locByPath = useMemo(() => {
    const m = new Map<string, { insertions?: number; deletions?: number }>();
    for (const e of treeSourceEntries) {
      if (e.insertions !== undefined || e.deletions !== undefined) {
        m.set(e.path, { insertions: e.insertions, deletions: e.deletions });
      }
    }
    return m;
  }, [treeSourceEntries]);

  const { inside: groupedEntries, outside: outsideCount } = splitByDir(
    scope === "branch" ? branchChanged : scope === "local" ? localChanged : [],
    rootDir,
  );
  const scopedLoading = scope === "branch" ? branchLoading : localLoading;
  const groupedLoading = scopedLoading && groupedEntries.length === 0;
  const groupedError = scope === "branch" ? branchError : localError;

  useEffect(() => {
    if (!activeWorktreeId) {
      setRoot([]);
      shownRootRef.current = null;
      setFailedRoot(null);
      return;
    }
    let cancelled = false;
    const key = `${fileScope}:${activeWorktreeId}:${rootDir}`;
    void (async () => {
      const list = await api.tree(activeWorktreeId, rootDir, fileScope).catch(() => null);
      if (cancelled) return;
      if (list) {
        setRoot(sortEntries(list));
        shownRootRef.current = key;
        setFailedRoot(null);
        setLoadedRoot(key);
      } else if (shownRootRef.current !== key) {
        // A failed refetch keeps the last known root; another folder's tree must not stay on screen.
        setRoot([]);
        shownRootRef.current = null;
        setFailedRoot(key);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, activeWorktreeId, fileScope, rootDir, lastChanged]);

  // Switching context (worktree/project or file scope) invalidates any
  // already-loaded children — reset so the "missing from childrenByPath"
  // check below can't serve stale data cached under the old context.
  useEffect(() => {
    setChildrenByPath(new Map());
  }, [activeWorktreeId, fileScope]);

  // Load children for every currently-expanded directory that ISN'T already
  // in childrenByPath. Hoisted out of the old per-node TreeNode component
  // (Decision 2) so a flat row list can be derived in one place instead of a
  // recursive tree of components each owning its own children state.
  //
  // Deliberately keyed on `expanded` only (not `childrenByPath`, which this
  // effect itself writes) plus context — expanding one more directory must
  // fetch exactly that directory, not re-fetch every other already-expanded
  // (already-loaded) one too.
  useEffect(() => {
    if (!activeWorktreeId || expanded.size === 0) return;
    const missing = [...expanded].filter((p) => !childrenByPath.has(p));
    if (missing.length === 0) return;
    let cancelled = false;
    void (async () => {
      const results = await Promise.all(
        missing.map(async (dirPath) => {
          // A failed fetch keeps whatever was last known (and stays retryable): null, not [].
          const list = await api.tree(activeWorktreeId, dirPath, fileScope).catch(() => null);
          return list ? ([dirPath, sortEntries(list)] as const) : null;
        }),
      );
      if (cancelled) return;
      setChildrenByPath((prev) => {
        const next = new Map(prev);
        for (const r of results) if (r) next.set(r[0], r[1]);
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, activeWorktreeId, fileScope, expanded]);

  // Disk state changed (tree watch) — this one SHOULD refetch every
  // currently-expanded directory, since childrenByPath's cached contents may
  // now be stale. Skips the initial mount (the effect above already covers
  // that) so it only fires on an actual `lastChanged` bump.
  const sawFirstLastChanged = useRef(false);
  useEffect(() => {
    if (!sawFirstLastChanged.current) {
      sawFirstLastChanged.current = true;
      return;
    }
    if (!activeWorktreeId || expanded.size === 0) return;
    let cancelled = false;
    // Ignored dirs never produce watch events (the daemon prunes them), so
    // refetching a big one (target/, dist/) on every change is pure cost.
    const ignoredPaths = new Set<string>();
    for (const list of [root, ...childrenByPath.values()]) {
      for (const e of list) if (e.ignored) ignoredPaths.add(e.path);
    }
    const dirs = [...expanded].filter((d) => !ignoredPaths.has(d));
    if (dirs.length === 0) return;
    void (async () => {
      const results = await Promise.all(
        dirs.map(async (dirPath) => {
          // A failed fetch keeps whatever was last known (and stays retryable): null, not [].
          const list = await api.tree(activeWorktreeId, dirPath, fileScope).catch(() => null);
          return list ? ([dirPath, sortEntries(list)] as const) : null;
        }),
      );
      if (cancelled) return;
      setChildrenByPath((prev) => {
        const next = new Map(prev);
        for (const r of results) if (r) next.set(r[0], r[1]);
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastChanged]);

  const parentsOfActive = useMemo(() => {
    // Absolute = outside-repo artifact tab; it has no place in the repo tree.
    if (!activeFilePath || isArtifactTabPath(activeFilePath)) return [];
    const parts = activeFilePath.split("/").filter(Boolean);
    parts.pop();
    const out: string[] = [];
    let acc = "";
    for (const p of parts) {
      acc = acc ? `${acc}/${p}` : p;
      out.push(acc);
    }
    return out;
  }, [activeFilePath]);

  useEffect(() => {
    if (parentsOfActive.length === 0) return;
    setExpanded((prev) => {
      let nextChanged = false;
      const next = new Set(prev);
      for (const p of parentsOfActive) {
        if (!next.has(p)) {
          next.add(p);
          nextChanged = true;
        }
      }
      return nextChanged ? next : prev;
    });
  }, [parentsOfActive]);

  useEffect(() => {
    // Local scope (git status markers) — fires for project scope too now that
    // the backend has a non-git short-circuit for `/projects/:id/changed-paths`.
    if (!activeWorktreeId || isVibe) {
      setLocalChanged([]);
      setLocalError(null);
      setLocalLoading(false);
      return;
    }
    let cancelled = false;
    setLocalLoading(true);
    setLocalError(null);
    void (async () => {
      try {
        const list = await api.listChangedPaths(activeWorktreeId, "local", undefined, fileScope);
        if (!cancelled) {
          setLocalChanged(list);
          setLocalLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          setLocalError(e instanceof Error ? e.message : "Failed to load git status");
          setLocalLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, activeWorktreeId, fileScope, isVibe, lastChanged]);

  // Entries of the other compare base must not show while the new ones load (or after that load fails).
  useEffect(() => {
    setBranchChanged([]);
  }, [compareBase]);

  useEffect(() => {
    // Fetch whenever EITHER scope source currently needs "branch" data — the
    // flat Changes list's own `scope`, or the plain tree's independent
    // `treeScope` (Task A.4) — so switching either one to "branch" has data
    // ready without a spurious extra fetch when neither wants it.
    if (!activeWorktreeId || effectiveTreeScope !== "branch") {
      setBranchChanged([]);
      setBranchError(null);
      setBranchLoading(false);
      return;
    }
    let cancelled = false;
    setBranchLoading(true);
    setBranchError(null);
    void (async () => {
      try {
        const list = await api.listChangedPaths(activeWorktreeId, "branch", undefined, fileScope, undefined, compareBase);
        if (!cancelled) {
          setBranchChanged(list);
          setBranchLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          setBranchError(e instanceof Error ? e.message : "Failed to load branch changes");
          setBranchLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, activeWorktreeId, effectiveTreeScope, compareBase, lastChanged]);

  function toggle(path: string) {
    // Ignored dirs get no live updates (the daemon prunes them), so collapsing
    // one drops its cached listing (and descendants') — re-expanding refetches.
    if (expanded.has(path) && [root, ...childrenByPath.values()].some((l) => l.some((e) => e.path === path && e.ignored))) {
      setChildrenByPath((prev) => {
        const next = new Map(prev);
        for (const k of prev.keys()) if (k === path || k.startsWith(`${path}/`)) next.delete(k);
        return next;
      });
    }
    setExpanded((prev) => {
      const n = new Set(prev);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });
  }

  function openFile(path: string, inNewTab = false) {
    if (!activeWorktreeId) return;
    if (inNewTab) {
      pinNextOpen();
      openFileTabNew(activeWorktreeId, path);
    } else {
      setActiveFile(path);
    }
    openFileFromMap(activeWorktreeId, path, inNewTab);
    setToolPanelTab("files");
  }

  const visibleRows = useMemo(() => {
    const out: FlatRow[] = [];
    flattenVisible(root, 0, expanded, childrenByPath, out);
    return out;
  }, [root, expanded, childrenByPath]);

  const { cursorPath, setCursorPath, handleKeyDown, isTabbable } = useRovingListNav(visibleRows, {
    onOpen: (path) => {
      const row = visibleRows.find((r) => r.path === path);
      if (!row) return;
      if (row.type === "dir") toggle(path);
      else openFile(path);
    },
    onToggle: (path) => toggle(path),
    openOnArrow: true,
  });

  // Keep DOM focus following the roving cursor so subsequent key events land
  // on the cursored row without the caller needing to manage focus itself.
  useEffect(() => {
    if (cursorPath && treeHasFocusRef.current) {
      rowRefs.current.get(cursorPath)?.focus();
    }
  }, [cursorPath]);

  // Seed the roving cursor to the active file once the tree data loads,
  // so arrow keys resume from the open file rather than row 0.
  // Must not call .focus() here — focus stealing is handled conditionally
  // in the effect above and in onFocusCapture.
  useEffect(() => {
    if (cursorPath !== null || !activeFilePath) return;
    if (visibleRows.some((r) => r.path === activeFilePath)) {
      setCursorPath(activeFilePath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleRows, activeFilePath]);

  // Folder reveal (a tapped folder link): expand the folder and its ancestors, then, once the row exists,
  // put the cursor on it, scroll it to the middle, flash it and clear the request. Other contexts ignore it.
  const revealPath =
    pendingReveal && pendingReveal.contextId === activeWorktreeId ? pendingReveal.path.split("/").filter(Boolean).join("/") : null;
  useEffect(() => {
    if (revealPath === null || revealPath === "") return;
    const parts = revealPath.split("/");
    setExpanded((prev) => {
      const next = new Set(prev);
      let acc = "";
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        next.add(acc);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [revealPath, pendingReveal]);
  useEffect(() => {
    if (revealPath === null) return;
    if (revealPath === "") {
      clearTreeReveal(); // the root: the tree being open is the whole reveal
      return;
    }
    if (diffMode || !visibleRows.some((r) => r.path === revealPath)) return;
    const el = rowRefs.current.get(revealPath);
    if (!el) return;
    el.scrollIntoView?.({ block: "center" });
    setCursorPath(revealPath);
    setFlashPath(revealPath);
    clearTreeReveal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealPath, pendingReveal, visibleRows, diffMode]);
  useEffect(() => {
    if (!flashPath) return;
    const t = setTimeout(() => setFlashPath(null), 1500);
    return () => clearTimeout(t);
  }, [flashPath]);

  // Scroll the active file into view when the active tab changes (7.1).
  useEffect(() => {
    if (!activeFilePath) return;
    const el = rowRefs.current.get(activeFilePath);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeFilePath]);

  // Row menu (tools-pane-rework B7.4): right-click, the Menu key / Shift+F10 on a focused row, touch long-press.
  const rowMenu = useRowContextMenu<DetailsTarget>({
    resolve: (el) => {
      const row = el.closest<HTMLElement>("[data-row-path]");
      const path = row?.dataset.rowPath;
      if (!row || !path || !activeWorktreeId) return null;
      const git = row.dataset.rowGit;
      return {
        row,
        t: {
          scope: fileScope,
          scopeId: activeWorktreeId,
          path,
          name: path.split("/").pop() ?? path,
          isDir: row.dataset.rowKind === "dir",
          git: git ? { status: git as GitStatusChar, baseLabel: effectiveTreeScope === "branch" ? branchBaseLabel : "HEAD" } : undefined,
        },
      };
    },
    items: (t, close) => (
      <>
        {t.isDir && splits ? (
          <>
            <button
              type="button"
              role="menuitem"
              className="rail-menu__item"
              onClick={() => {
                close(false);
                void openNewAgentDraft(api, { base: { kind: isProject ? "project" : "worktree", id: t.scopeId, dir: t.path } });
              }}
            >
              New agent in this folder…
            </button>
            <button
              type="button"
              role="menuitem"
              className="rail-menu__item"
              onClick={() => {
                close(false);
                openBase({ kind: isProject ? "project" : "worktree", id: t.scopeId, dir: t.path });
              }}
            >
              Open /{t.path}
            </button>
          </>
        ) : null}
        <FileContextItems api={api} target={t} close={close} />
      </>
    ),
    itemCount: splits ? 5 : 3,
    label: "File actions",
  });

  if (!activeWorktreeId) {
    return (
      <div className="pane pane-stack">
        <div className="pane-header pane-header--compact">Files</div>
        <div className="empty-state">Select a worktree to view files</div>
      </div>
    );
  }

  return (
    <div className="pane pane-stack">
      <FileTreeHeader contextId={activeWorktreeId} isProject={isProject} isPlainFolder={isVibe} />
      {rowMenu.menu}
      <div
        className="scroll-stable"
        style={{ flex: 1, overflow: "auto", padding: "var(--space-2)" }}
        role={diffMode ? undefined : "tree"}
        aria-label={
          diffMode
            ? undefined
            : (effectiveTreeScope === "branch" ? branchLoading : localLoading)
              ? "Worktree files, git markers loading"
              : isVibe
                ? "Vibe files"
                : "Worktree files"
        }
        tabIndex={-1}
        onKeyDown={(e) => {
          handleKeyDown(e);
          rowMenu.rowProps.onKeyDown(e);
        }}
        onContextMenu={rowMenu.rowProps.onContextMenu}
        {...rowMenu.longPressProps}
        onFocusCapture={() => {
          setFocusedPane("file-tree");
          treeHasFocusRef.current = true;
          // If the cursor was pre-seeded while the tree was out of focus
          // (rows loaded after focus left), move DOM focus there now.
          if (cursorPath) {
            const el = rowRefs.current.get(cursorPath);
            if (el && el !== document.activeElement) {
              el.focus({ preventScroll: true });
            }
          }
        }}
        onBlurCapture={(e) => {
          // Clear focus flag only when focus leaves the tree entirely.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            treeHasFocusRef.current = false;
          }
        }}
      >
        <div style={{ minWidth: "max-content" }}>
          {!diffMode && (effectiveTreeScope === "branch" ? branchLoading : localLoading) ? (
            <div className="file-tree-git-loading" aria-live="polite">
              Loading git markers…
            </div>
          ) : null}
          {!diffMode && (effectiveTreeScope === "branch" ? branchError : localError) ? (
            <div className="file-tree-git-error" role="alert">
              {effectiveTreeScope === "branch" ? branchError : localError}
            </div>
          ) : null}
          {diffMode ? (
            <>
              <ChangedFileList
                api={api}
                scopeId={activeWorktreeId}
                entries={groupedEntries}
                loading={groupedLoading}
                error={groupedError}
                detailsScope={{
                  scope: fileScope,
                  scopeId: activeWorktreeId,
                  baseLabel: effectiveTreeScope === "branch" ? branchBaseLabel : "HEAD",
                }}
              />
              {outsideCount > 0 ? (
                <div className="tools-note">
                  {outsideCount} more outside /{rootDir}
                </div>
              ) : null}
            </>
          ) : rootFailed ? (
            <div className="empty-state">
              {rootDir ? `Couldn't read /${rootDir}. It may be missing from disk.` : "Couldn't read the files."}
            </div>
          ) : isVibe && visibleRows.length === 0 && loadedRoot === rootKey ? (
            <div className="empty-state">No files yet</div>
          ) : (
            visibleRows.map((row) => {
              const agentCount = row.type === "dir" ? (agentsByDir.get(row.path) ?? 0) : 0;
              const isDir = row.type === "dir";
              const isOpen = expanded.has(row.path);
              const gitRowClass = rowGitModifier(row.path, isDir, gitStatusByPath);
              const fileStatus = !isDir ? gitStatusByPath.get(row.path) : undefined;
              const dirStatus = isDir ? dirAggregateStatus(row.path, gitStatusByPath) : undefined;
              const badgeStatus = fileStatus ?? dirStatus;
              const rowLoc = !isDir ? locByPath.get(row.path) : undefined;
              const isCursor = row.path === cursorPath;
              return (
                <div
                  key={row.path}
                  ref={(el) => {
                    if (el) rowRefs.current.set(row.path, el);
                    else rowRefs.current.delete(row.path);
                  }}
                  className={`tree-row${gitRowClass}${row.ignored ? " tree-row--ignored" : ""}${isCursor ? " tree-row--cursor" : ""}${flashPath === row.path ? " tree-row--flash" : ""}`}
                  title={row.ignored ? "Ignored by .gitignore" : undefined}
                  role="treeitem"
                  aria-expanded={isDir ? isOpen : undefined}
                  tabIndex={isTabbable(row.path) ? 0 : -1}
                  data-active={activeFilePath === row.path}
                  data-git-status={badgeStatus ?? undefined}
                  data-row-path={row.path}
                  data-row-kind={isDir ? "dir" : "file"}
                  data-row-git={fileStatus ?? undefined}
                  style={{ paddingLeft: `calc(${row.level} * var(--space-4) + var(--space-2))` }}
                  onClick={(e) => (isDir ? toggle(row.path) : openFile(row.path, e.ctrlKey || e.metaKey))}
                  onFocus={() => setCursorPath(row.path)}
                  onDoubleClick={() => {
                    if (!isDir && isSplitContent()) openContent(fileTab(checkoutOf(activeWorktreeId), row.path), { pin: true });
                  }}
                >
                  <span className="tree-row__kind-icon" aria-hidden>
                    {isDir ? (
                      isOpen ? (
                        <FolderOpen size={15} strokeWidth={1.5} fill="currentColor" fillOpacity={0.18} />
                      ) : (
                        <Folder size={15} strokeWidth={1.5} fill="currentColor" fillOpacity={0.18} />
                      )
                    ) : isTextLikeFile(row.name) ? (
                      <FileText size={14} strokeWidth={1.5} />
                    ) : (
                      <File size={14} strokeWidth={1.5} />
                    )}
                  </span>
                  <span className="tree-row__label">{row.name}</span>
                  {agentCount ? (
                    <span className="tree-row__agents" title={`${agentCount} agent${agentCount > 1 ? "s" : ""} start in this folder`}>
                      {agentCount} agent{agentCount > 1 ? "s" : ""}
                    </span>
                  ) : null}
                  {isDir && splits ? (
                    <button
                      type="button"
                      className="tree-row__more"
                      tabIndex={-1}
                      aria-label={`More for ${row.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        // Same menu as right-click, at the button.
                        e.currentTarget.dispatchEvent(
                          new window.MouseEvent("contextmenu", { bubbles: true, clientX: e.clientX, clientY: e.clientY }),
                        );
                      }}
                    >
                      ⋯
                    </button>
                  ) : null}
                  {!isDir && rowLoc ? (
                    <span className="tree-row__loc" aria-hidden>
                      {rowLoc.insertions ? <span className="vcs-graph__add">+{rowLoc.insertions}</span> : null}
                      {rowLoc.deletions ? <span className="vcs-graph__del">−{rowLoc.deletions}</span> : null}
                    </span>
                  ) : null}
                  {badgeStatus ? (
                    <span className={`tree-row__git-badge tree-row__git-badge--${badgeStatus === "?" ? "U" : badgeStatus}`} aria-hidden>
                      {gitStatusBadgeChar(badgeStatus)}
                    </span>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
