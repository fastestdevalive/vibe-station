import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Crosshair, File, Search } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { ChangedPathEntry, FileScope } from "@/api/types";
import { useFileSearch } from "@/hooks/useFileSearch";
import { useTreeWatch } from "@/hooks/useSubscription";
import { useWorkspaceStore } from "@/hooks/useStore";
import { showFilesTool } from "@/lib/toolsPaneView";
import { useServerStore } from "@/hooks/useServerStore";
import type { BaseRef } from "@/lib/baseLayout";
import { fileTab } from "@/lib/baseLayout";
import { openContent } from "@/lib/openContent";
import { worktreeLabel } from "@/lib/sessionLabel";
import { spaceSessionIds } from "@/lib/spaceMembership";
import { useSpacesStore } from "@/store/spacesStore";
import { PlacedName } from "@/components/shared/PlacedName";
import { agentItems, baseItems, commandItems, take, type QuickItem } from "./quickOpenItems";
import { useSpaceFileSearch, type Checkout } from "./useSpaceFileSearch";

interface QuickOpenProps {
  api: ApiInstance;
  /** Context id: worktree id (scope="worktree") or project id (scope="project"). */
  worktreeId: string | null;
  open: boolean;
  onClose: () => void;
  scope?: FileScope;
  /** What the box starts with when it opens: ">" for the command palette. */
  initialQuery?: string;
  /** The place on screen: names the file group, and a space searches all its checkouts. */
  base?: BaseRef | null;
  /** For the commands that go to a page. */
  onNavigate?: (to: string) => void;
}

function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(i + 1) : path;
}

const NO_TABS: string[] = [];

const CHANGE_LABEL: Record<string, string> = {
  M: "modified",
  A: "added",
  R: "renamed",
  "?": "new",
};

/** `:` (optionally followed by digits) enters Go-to-line mode. */
const LINE_MODE_RE = /^:\s*(\d*)$/;

interface Row {
  path: string;
  name: string;
  dir: string;
  /** Secondary text shown at the right of the row (line/LOC info). */
  meta?: string;
  isOpen: boolean;
}

function toRow(path: string, isOpen: boolean, meta?: string): Row {
  return {
    path,
    name: basename(path),
    dir: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
    meta,
    isOpen,
  };
}

type Mode = "all" | "nav" | "cmd" | "line";

interface Group {
  title: string;
  items: (QuickItem & { dir?: string; meta?: string; isOpen?: boolean; title?: string })[];
}

const PLACEHOLDER: Record<Mode, string> = {
  all: "Search bases, files and commands…",
  nav: "Jump to an agent, project, worktree, folder, space or Vibe…",
  cmd: "Run a command…",
  line: "Line number, e.g. :42",
};
const CHIP: Partial<Record<Mode, string>> = { nav: "Agents and bases", cmd: "Commands", line: "Go to line" };

function highlight(text: string, q: string): ReactNode {
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

/**
 * ⌘P: jump to anything. With no prefix: bases, files of the current place and commands;
 * `@` agents and bases, `>` commands, `:` go to a line of an open file. Empty: this place's files.
 */
export function QuickOpen({ api, worktreeId, open, onClose, scope = "worktree", initialQuery = "", base = null, onNavigate }: QuickOpenProps) {
  const wt = worktreeId ?? "";
  // A Vibe has no file or code search (its open files still take a line number).
  const searchable = scope === "vibe" ? null : worktreeId;
  const openTabs = useWorkspaceStore((s) => s.openFileTabsByWorktree[wt] ?? NO_TABS);
  const activeTabIdx = useWorkspaceStore((s) => s.activeFileTabIdxByWorktree[wt]);
  const openFileTabNew = useWorkspaceStore((s) => s.openFileTabNew);
  const setActiveFileTabIdx = useWorkspaceStore((s) => s.setActiveFileTabIdx);
  const activeFilePath = useWorkspaceStore((s) => s.activeFilePath);
  const setActiveFilePathAtLine = useWorkspaceStore((s) => s.setActiveFilePathAtLine);

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [lineCounts, setLineCounts] = useState<Record<string, number>>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const requestedCounts = useRef(new Set<string>());
  const [changed, setChanged] = useState<ChangedPathEntry[]>([]);

  // Modes are chosen by the first character: `:` → go to line (across open
  // tabs), `>` → commands, `@` → agents and bases, anything else → all.
  // Only filename search hits the server: pass `null` so useFileSearch issues
  // no request in the other modes (Decision 7).
  const lineMatch = LINE_MODE_RE.exec(query);
  const isLineMode = lineMatch !== null;
  const lineTarget = lineMatch && lineMatch[1] ? Number(lineMatch[1]) : null;
  const mode: Mode = isLineMode ? "line" : query.startsWith(">") ? "cmd" : query.startsWith("@") ? "nav" : "all";
  const needle = (mode === "all" ? query : query.slice(1)).trim().toLowerCase();
  const sessions = useServerStore((s) => s.sessions);
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const live = useWorkspaceStore((s) => s.sessionStates);
  const space = useSpacesStore((s) => (base?.kind === "space" ? s.spaces.find((x) => x.id === base.id) : undefined));
  const checkouts = useMemo<Checkout[]>(() => {
    if (!open || !space || mode !== "all") return [];
    const ids = new Set(spaceSessionIds(space, sessions));
    const found = new Map<string, Checkout>();
    for (const s of sessions) {
      if (!ids.has(s.id)) continue;
      const wt = worktrees.find((w) => w.id === s.worktreeId);
      const project = projects.find((p) => p.id === s.projectId);
      if (wt) found.set(wt.id, { id: wt.id, scope: "worktree", name: worktreeLabel(wt) });
      else if (project && !s.worktreeId) found.set(project.id, { id: project.id, scope: "project", name: project.name });
    }
    return [...found.values()];
  }, [open, space, mode, sessions, worktrees, projects]);
  const spaceFiles = useSpaceFileSearch(api, checkouts, needle);
  const inVibe = scope === "vibe" && !space;
  const effectiveWorktreeId = open && mode === "all" && !space ? searchable : null;

  const { files, loading, error, truncated, indexing, slowIndexing } = useFileSearch(
    api,
    effectiveWorktreeId,
    query,
    scope,
  );

  // The daemon's file-search index only stays live (and only survives at
  // all — see FileSearchIndex::evict) while at least one tree:watch is held
  // for this worktree or project. FileTreeSidebar/FilePreviewPane hold one, but only
  // while the Files tool-panel tab is the active one — Quick Open itself is
  // reachable from the top bar regardless of which tab is showing. Without
  // this, opening Quick Open while on e.g. the VCS tab queries against an
  // index nothing is keeping fresh (the watch keeps the project index fresh
  // too; unwatched callers rely on the server TTL). `null` while closed lets
  // useTreeWatch's own cleanup (tree:unwatch) run, same as any other
  // consumer's lifecycle.
  useTreeWatch(api, open ? searchable : null, scope);

  // Open files, active one first. The active file always counts as open even
  // if the tab list hasn't caught up.
  const activePath = activeFilePath ?? (activeTabIdx != null ? openTabs[activeTabIdx] : undefined) ?? null;
  const orderedOpen = useMemo(
    () => (activePath ? [activePath, ...openTabs.filter((p) => p !== activePath)] : [...openTabs]),
    [activePath, openTabs],
  );

  // Line counts of open files are needed to decide which files can satisfy a
  // line number. Fetch lazily, once per path, only when line mode is entered.
  useEffect(() => {
    if (!open || !isLineMode || !wt) return;
    let cancelled = false;
    for (const path of orderedOpen) {
      if (requestedCounts.current.has(path)) continue;
      requestedCounts.current.add(path);
      api
        .getFile(wt, path, scope)
        .then((text) => {
          if (!cancelled) setLineCounts((c) => ({ ...c, [path]: text.split("\n").length }));
        })
        .catch(() => {
          requestedCounts.current.delete(path); // allow a retry next time
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, isLineMode, wt, orderedOpen, api, scope]);

  // Git-changed files (added/edited/untracked) are surfaced first when no
  // query is typed. Refetched every time the dialog opens.
  useEffect(() => {
    if (!open || !wt) return;
    let cancelled = false;
    setChanged([]);
    api
      .listChangedPaths(wt, "local", undefined, scope)
      .then((entries) => {
        if (!cancelled) setChanged(entries);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, wt, scope, api]);

  useEffect(() => {
    if (open) {
      setQuery(initialQuery);
      setSelectedIndex(0);
      setLineCounts({});
      requestedCounts.current.clear();
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, initialQuery]);

  // Empty query: changed files on top (most recently touched first), then
  // the rest of the server's default listing.
  const isEmptyQuery = query.trim() === "";
  const searchRows = useMemo(() => {
    const rows: Row[] = [];
    const seen = new Set<string>();
    if (isEmptyQuery) {
      const recent = changed
        .filter((c) => c.status !== "D")
        .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
      for (const c of recent) {
        seen.add(c.path);
        rows.push(toRow(c.path, openTabs.includes(c.path), CHANGE_LABEL[c.status] ?? "changed"));
      }
    }
    for (const path of files) {
      if (!seen.has(path)) rows.push(toRow(path, openTabs.includes(path)));
    }
    return rows;
  }, [files, openTabs, changed, isEmptyQuery]);

  // Line-mode rows: the active file is always first (so Enter jumps within
  // the file you're looking at); other open files appear only if they have
  // enough lines for the requested number (once their length is known).
  const lineRows = useMemo(() => {
    const rows: Row[] = [];
    for (const path of orderedOpen) {
      const loc = lineCounts[path];
      const isActive = path === activePath;
      if (lineTarget === null) {
        rows.push(toRow(path, true, loc !== undefined ? `${loc} lines` : undefined));
      } else if (isActive) {
        rows.push(
          toRow(
            path,
            true,
            loc !== undefined && lineTarget > loc
              ? `only ${loc} lines · jumps to end`
              : `line ${lineTarget}`,
          ),
        );
      } else if (loc !== undefined && loc >= lineTarget) {
        rows.push(toRow(path, true, `line ${lineTarget} of ${loc}`));
      }
    }
    return rows;
  }, [orderedOpen, lineCounts, lineTarget, activePath]);

  const selectFile = useCallback(
    (path: string) => {
      if (!wt) return;
      const existingIdx = openTabs.indexOf(path);
      if (existingIdx >= 0) {
        setActiveFileTabIdx(wt, existingIdx);
      } else {
        openFileTabNew(wt, path);
      }
      showFilesTool();
    },
    [wt, openTabs, openFileTabNew, setActiveFileTabIdx],
  );

  const jumpToLine = useCallback(
    (path: string) => {
      if (!wt || lineTarget === null || lineTarget < 1) return false;
      const loc = lineCounts[path];
      const line = loc !== undefined ? Math.min(lineTarget, loc) : lineTarget;
      setActiveFilePathAtLine(wt, path, line);
      showFilesTool();
      return true;
    },
    [wt, lineTarget, lineCounts, setActiveFilePathAtLine],
  );

  const folder = base?.kind === "project" || base?.kind === "worktree" ? base.dir : "";
  const placeWorktree = worktrees.find((w) => w.id === worktreeId);
  const placeName = folder ? `/${folder}` : placeWorktree ? worktreeLabel(placeWorktree) : projects.find((p) => p.id === worktreeId)?.name;

  const groups = useMemo<Group[]>(() => {
    if (!open) return [];
    const fileItem = (row: Row) => ({
      key: `file:${row.path}`,
      icon: <File size={14} />,
      name: row.name,
      title: row.path,
      dir: row.dir,
      meta: row.meta,
      isOpen: row.isOpen,
      run: () => selectFile(row.path),
    });
    let out: Group[];
    if (mode === "line") {
      out = [
        {
          title: lineTarget ? `Go to line ${lineTarget}` : "Go to line",
          items: lineRows.map((row) => ({
            key: `line:${row.path}`,
            icon: <Crosshair size={14} />,
            name: row.name,
            dir: row.dir,
            meta: row.meta,
            run: () => void jumpToLine(row.path),
          })),
        },
      ];
    } else if (mode === "cmd") {
      out = [{ title: "Commands", items: take(commandItems(onNavigate), needle, 40) }];
    } else if (mode === "nav") {
      out = [
        { title: "Agents", items: take(agentItems(live, base), needle, 8) },
        { title: "Bases", items: take(baseItems(), needle, 8) },
      ];
    } else {
      const limit = needle ? 6 : 5;
      const fileGroups: Group[] = space
        ? spaceFiles.map(({ checkout, files: found }) => ({
            title: `Files in ${checkout.name}`,
            items: found.slice(0, limit).map((path) => ({
              ...fileItem(toRow(path, false)),
              key: `file:${checkout.id}:${path}`,
              run: () => openContent(fileTab({ kind: checkout.scope, id: checkout.id }, path), { pin: true }),
            })),
          }))
        : [
            {
              title: needle ? "Files" : placeName ? `Files in ${placeName}` : "Files",
              // A folder place lists its own files first-hand, not the whole checkout's.
              items: searchRows
                .filter((r) => !folder || needle || r.path.startsWith(`${folder}/`))
                .slice(0, limit)
                .map(fileItem),
            },
          ];
      out = needle
        ? [
            { title: "Bases", items: take(baseItems(), needle, 4) },
            ...fileGroups,
            { title: "Commands", items: take(commandItems(onNavigate), needle, 3) },
          ]
        : fileGroups;
    }
    return out.filter((g) => g.items.length > 0);
    // `sessions`, `projects` and `worktrees` are what the item builders read from the store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, needle, lineTarget, lineRows, searchRows, spaceFiles, space, base, folder, placeName, live, sessions, projects, worktrees, selectFile, jumpToLine, onNavigate]);

  const rows = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  useEffect(() => {
    listRef.current?.querySelector("[data-selected]")?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const activate = useCallback(
    (item: QuickItem | undefined) => {
      if (!item) return;
      // A line that is not a line number yet leaves the box open.
      if (isLineMode && (lineTarget === null || lineTarget < 1)) return;
      onClose();
      item.run();
    },
    [isLineMode, lineTarget, onClose],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          setSelectedIndex((i) => Math.min(i + 1, Math.max(0, rows.length - 1)));
          break;
        case "ArrowUp":
          e.preventDefault();
          setSelectedIndex((i) => Math.max(i - 1, 0));
          break;
        case "Enter":
          e.preventDefault();
          activate(rows[selectedIndex]);
          break;
        case "Escape":
          e.preventDefault();
          onClose();
          break;
      }
    },
    [rows, selectedIndex, activate, onClose],
  );

  const setMode = (prefix: string) => {
    setQuery(prefix);
    inputRef.current?.focus();
  };

  if (!open) return null;

  const emptyText =
    mode === "line"
      ? orderedOpen.length === 0
        ? "No open files. Open one first, then use :line."
        : `No open file has ${lineTarget} lines`
      : mode === "all" && error
        ? error
        : mode === "all" && indexing
          ? slowIndexing
            ? "Indexing files… (taking longer than usual)"
            : "Indexing files…"
          : mode === "all" && loading && files.length === 0
            ? "Loading files…"
            : mode === "all" && !needle
              ? "Type to find places and commands. For agents, type @."
              : inVibe
                ? "Nothing matches."
                : "Nothing matches. Code inside files: Search in files (⇧⌘F).";
  // Bases and commands may match while the file index is still building: keep saying so.
  const indexingNote = mode === "all" && indexing && rows.length > 0 ? "Indexing files…" : null;
  let index = -1;

  return (
    <div className="quick-open-overlay" role="dialog" aria-modal aria-label="Quick open">
      <button type="button" className="quick-open-backdrop" aria-label="Close" onClick={onClose} />
      <div className="quick-open-dialog">
        <div className="quick-open-row">
          <span className="quick-open-search-icon" aria-hidden>
            <Search size={14} />
          </span>
          {CHIP[mode] ? <span className="quick-open-chip">{CHIP[mode]}</span> : null}
          <input
            ref={inputRef}
            id="quick-open-input"
            type="search"
            aria-label="Quick open"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              mode !== "all" ? PLACEHOLDER[mode] : inVibe ? "Search bases and commands…" : truncated ? "Search files by name (list truncated)…" : PLACEHOLDER.all
            }
            className="quick-open-input"
            autoComplete="off"
            spellCheck={false}
          />
          <kbd className="quick-open-kbd">esc</kbd>
        </div>
        <div ref={listRef} className="quick-open-list">
          {rows.length === 0 ? <div className="quick-open-empty">{emptyText}</div> : null}
          {groups.map((group) => (
            <div key={group.title} role="group" aria-label={group.title}>
              <div className="quick-open-group">{group.title}</div>
              {group.items.map((item) => {
                const i = ++index;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`quick-open-item ${i === selectedIndex ? "quick-open-item--selected" : ""}`}
                    data-selected={i === selectedIndex || undefined}
                    title={item.title}
                    onClick={() => activate(item)}
                    onMouseEnter={() => setSelectedIndex(i)}
                  >
                    <span className="quick-open-file-icon" aria-hidden>
                      {item.icon}
                    </span>
                    <span className="quick-open-file-name">
                      <PlacedName place={item.lives}>{highlight(item.name, needle)}</PlacedName>
                    </span>
                    {item.sub || item.dir ? (
                      <span className="quick-open-file-dir">{highlight(item.sub ?? item.dir!, needle)}</span>
                    ) : null}
                    {item.meta || item.kind ? <span className="quick-open-file-meta">{item.meta ?? item.kind}</span> : null}
                    {item.isOpen ? (
                      <span className="quick-open-file-open-badge" aria-label="already open">
                        open
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
          {indexingNote ? <div className="quick-open-empty">{indexingNote}</div> : null}
        </div>
        <div className="quick-open-hints" data-testid="quick-open-hints">
          {mode === "line" ? (
            <>
              <span className="quick-open-hint">
                <kbd>↵</kbd> jump to line
              </span>
              <span className="quick-open-hint">
                <kbd>↑↓</kbd> choose file
              </span>
            </>
          ) : (
            <>
              {(
                [
                  ["@", "agents and bases"],
                  [">", "commands"],
                  [":", "go to line in an open file"],
                ] as const
              ).map(([prefix, label]) => (
                <button
                  key={prefix}
                  type="button"
                  className="quick-open-hint quick-open-hint--action"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setMode(prefix)}
                >
                  <kbd>{prefix}</kbd> {label}
                </button>
              ))}
              <span className="quick-open-hint">
                <kbd>↑↓</kbd> navigate
              </span>
              <span className="quick-open-hint">
                <kbd>↵</kbd> open
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
