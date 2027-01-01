/** Projects: project rows and their body (direct agents, root folders and worktrees, agents). */
import { useWorkspaceStore } from "@/hooks/useStore";
import { SortableContext } from "@dnd-kit/sortable";
import { ChevronRight, Folder as FolderIcon, FolderOpen, MoreHorizontal, Pin, Plus, Shield } from "lucide-react";
import { Link } from "react-router-dom";
import type { Folder, Project, Session, Worktree } from "@/api/types";
import { BulkRowTrail, type BulkItemStatus } from "@/components/bulk-worktrees";
import type { useBulkWorktrees } from "@/components/bulk-worktrees";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { WorktreeDiffStatBadge } from "@/components/layout/WorktreeDiffStat";
import { ProjectIcon } from "@/components/projects/ProjectIcon";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionDir } from "@/lib/sessionDir";
import { isSupersededSession, openingAgentOf } from "@/lib/sessionVisibility";
import { orderBaseRows, visibleFolders } from "@/lib/sidebarTree";
import { worktreePrStatus } from "@/lib/statusColor";
import { workingDriversDetail, worktreeRolledUpStatusDetail } from "@/lib/worktreeStatus";
import { usePermissionsStore } from "@/store/permissionsStore";
import { parseBasePath } from "@/lib/baseRoutes";
import { folderListKey } from "@/store/foldersStore";
import { AgentList, DraftRow, RenameInput } from "./AgentRow";
import { Collapse, useGlyphFade } from "./Collapse";
import { folderKey, isModifiedClick, pointRect, suppressDoubleClickNavigation, useSidebar } from "./context";
import { sidebarSortingStrategy, useRowDnd } from "./dnd";
import { isOnPath } from "./useSidebarData";

type Bulk = ReturnType<typeof useBulkWorktrees.getState>;

export interface BulkRows {
  mode: Bulk["mode"];
  selected: Bulk["selected"];
  job: Bulk["job"];
  statusById: Map<string, BulkItemStatus> | null;
  toggle: Bulk["toggle"];
  setMany: Bulk["setMany"];
}

export function WorktreePermissionMark({ permissionChoice }: { permissionChoice?: Worktree["permissionChoice"] }) {
  const globalDefault = usePermissionsStore((s) => s.globalDefault);
  if (permissionChoice !== "ask" || globalDefault === "ask") return null;
  return (
    <span className="wt-perm-mark" role="img" aria-label="Permissions: Ask" title="Permissions: Ask">
      <Shield size={12} aria-hidden="true" />
    </span>
  );
}

export interface ProjectContent {
  /** Root agents and direct drafts after the search filter. */
  direct: Session[];
  /** Worktrees after hide-done and search. */
  worktrees: Worktree[];
  worktreeDrafts: Session[];
  /** The project itself matched the search: show everything under it. */
  matched: boolean;
  /** Live agents per worktree. */
  agentsByWorktree: Record<string, Session[]>;
  activity: Map<string, string>;
}

function agentOrder(a: Session, b: Session): number {
  if (!!a.isMain !== !!b.isMain) return a.isMain ? -1 : 1;
  return (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.createdAt || "").localeCompare(b.createdAt || "");
}

function bySortOrder(a: Session, b: Session): number {
  return (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : 1);
}

/** The composer on screen belongs to one of these agents' drafts. */
function showsDraft(agents: Session[], ui: ReturnType<typeof useSidebar>): boolean {
  return agents.some((s) => s.state === "drafting" && isOnPath(ui.pathname, ui.sessionHref(s)));
}

/** Agents of a base split between its listed folders and its root (unlisted dirs count as root). */
function splitByFolder(agents: Session[], all: Folder[] | undefined) {
  const folders = visibleFolders(all);
  const archived = new Set((all ?? []).filter((f) => f.hiddenAt).map((f) => f.dir));
  const byDir = new Map<string, Session[]>(folders.map((f) => [f.dir, []]));
  const root: Session[] = [];
  for (const s of agents) {
    const dir = sessionDir(s);
    if (archived.has(dir)) {
      // A draft has no row anywhere else: it falls back to the root list.
      if (s.state === "drafting") root.push(s);
      continue;
    }
    (byDir.get(dir) ?? root).push(s);
  }
  return { folders, byDir, root };
}

function FolderRow({ folder, agents, list, matched }: { folder: Folder; agents: Session[]; list: string; matched: boolean }) {
  const ui = useSidebar();
  const key = folderKey(folder);
  const label = `/${folder.dir}`;
  const dnd = useRowDnd(
    `folder:${key}`,
    { kind: "folder", baseKind: folder.baseKind, baseId: folder.baseId, dir: folder.dir, list },
    { disabled: ui.dragDisabled, label },
  );
  const here =
    ui.routeDir === folder.dir &&
    ui.pathname.startsWith(`/${folder.baseKind === "worktree" ? "worktree" : "project"}/${folder.baseId}`);
  // Like a worktree: no manual expand, and one agent is what the row itself opens.
  const searching = ui.query.length > 0;
  const expandable = agents.length > 1;
  const open = searching || (expandable && (here || showsDraft(agents, ui)));
  const glyph = useGlyphFade<HTMLSpanElement>(open);
  const shown = ui.query && !matched && !ui.match(`/${folder.dir}`) ? agents.filter((s) => ui.match(s.name)) : agents;
  if (ui.query && !matched && shown.length === 0 && !ui.match(`/${folder.dir}`)) return null;
  const rollup = worktreeRolledUpStatusDetail(agents, ui.sessionStates);
  const times = agents.map(sessionActivityAt).filter((t): t is string => !!t).sort();
  return (
    <div
      ref={dnd.ref}
      className="wt-row-wrap sb-row"
      data-drop={dnd.props["data-drop"]}
      data-dragging={dnd.props["data-dragging"]}
      data-sb-list={dnd.props["data-sb-list"]}
      data-sb-source={dnd.props["data-sb-source"]}
      style={dnd.style}
    >
      <div
        className="tree-row tree-row--worktree sb-folder"
        data-active={here}
        data-nav-row
        role="button"
        tabIndex={0}
        aria-expanded={expandable || searching ? open : undefined}
        aria-label={`Folder ${label}`}
        title={`${label}${folder.submodule ? " · git submodule (its own repo)" : ""}${folder.missing ? " · missing from disk" : ""}`}
        onClick={() => (here ? ui.closeDrawer() : ui.selectFolder(folder))}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "folder", folder, rect: pointRect(e.clientX, e.clientY) });
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            if (here) ui.closeDrawer();
            else ui.selectFolder(folder);
          }
        }}
        {...dnd.props}
        data-drop={undefined}
        data-dragging={undefined}
        data-sb-list={undefined}
        data-sb-source={undefined}
        style={undefined}
      >
          <div className="wt-row__expand">
            <span ref={glyph} className="wt-leading-slot">
              <StatusBadge status={rollup.status} detail={workingDriversDetail(rollup)} size={14} surface="sidebar">
                {open ? <FolderOpen size={13} aria-hidden /> : <FolderIcon size={13} aria-hidden />}
              </StatusBadge>
            </span>
            <span className="wt-row__label sb-mono">{label}</span>
            {folder.submodule ? <span className="direct-session__badge">sub</span> : null}
            {folder.missing ? <span className="direct-session__badge">missing</span> : null}
          </div>
          <div className="wt-row__trail" style={{ position: "relative", zIndex: 2 }}>
            <RelativeTime className="wt-row__time" at={times.at(-1) ?? null} />
            <button
              type="button"
              data-wt-menu-trigger
              className="icon-btn wt-menu-trigger tree-row__action"
              aria-label={`Folder actions for ${label}`}
              aria-haspopup="menu"
              title="Folder menu"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                ui.toggleMenu({ kind: "folder", folder, rect: e.currentTarget.getBoundingClientRect() });
              }}
            >
              <MoreHorizontal size={16} />
            </button>
          </div>
      </div>
      <Collapse open={open && shown.length > 0} instant={ui.query.length > 0}>
        <div className="worktree-sessions-group">
          <AgentList sessions={[...shown].sort(agentOrder)} variant="folder" />
        </div>
      </Collapse>
    </div>
  );
}

function WorktreeRow({ project, worktree: w, content, bulk }: { project: Project; worktree: Worktree; content: ProjectContent; bulk: BulkRows }) {
  const ui = useSidebar();
  const label = worktreeLabel(w);
  const selecting = bulk.mode != null;
  const dnd = useRowDnd(
    `tree:${w.id}`,
    { kind: "worktree", worktreeId: w.id, list: `sb:wt:${project.id}` },
    { disabled: ui.dragDisabled || selecting, label },
  );
  const jobStatus = bulk.statusById?.get(w.id);
  const sessions = content.agentsByWorktree[w.id] ?? [];
  const rollup = worktreeRolledUpStatusDetail(sessions, ui.sessionStates);
  const agents = sessions.filter((s) => s.type === "agent" && !isSupersededSession(s, ui.sessionById));
  const matched = content.matched || ui.match(worktreeLabel(w)) || ui.match(w.branch);
  const list = !ui.query || matched ? agents : agents.filter((s) => ui.match(sessionLabel(s)) || ui.match(s.name));
  const { folders, byDir, root } = splitByFolder(list, ui.foldersByBase[folderListKey("worktree", w.id)]);
  const here = ui.activeWorktreeId === w.id && ui.pathname.startsWith("/worktree/");
  // No manual expand: the selected worktree lists its agents when it has more than the one the row itself opens.
  const searching = ui.query.length > 0;
  // Counts done agents too, so "Hide done" cannot fold the list from under a click in it.
  const expandable = agents.length > 1 || folders.length > 0;
  // The address decides: the stored "active worktree" lags it while the next place's layout loads.
  const route = parseBasePath(ui.pathname);
  const selected = route?.kind === "worktree" ? route.id === w.id : ui.isWorktreeActive(w.id);
  const open = searching ? agents.length > 0 || folders.length > 0 : expandable && (selected || showsDraft(agents, ui));
  const editing = ui.rename?.kind === "worktree" && ui.rename.id === w.id && ui.rename.site === "tree";
  /** What the row opens on desktop. */
  const lastId = useWorkspaceStore((s) => s.lastSessionByWorktree[w.id]);
  const agent = ui.isMobile ? undefined : openingAgentOf(sessions, lastId);
  const select = () => ui.selectWorktree(project.id, w);

  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className="tree-row tree-row--worktree"
        data-active={here && !ui.routeDir}
        data-bulk-selected={selecting && bulk.selected.has(w.id) ? "true" : undefined}
        data-bulk-state={jobStatus}
        style={{ position: "relative" }}
        role="button"
        tabIndex={0}
        data-nav-row
        data-ren={`worktree:${w.id}`}
        aria-expanded={expandable || searching ? open : undefined}
        title={`${label} · ${w.branch}`}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "worktree", worktree: w, rect: pointRect(e.clientX, e.clientY) });
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            // Select mode: the row's keyboard route is the checkbox — no navigation.
            if (selecting) bulk.toggle(w.id);
            else select();
          }
        }}
        onClickCapture={suppressDoubleClickNavigation}
        onDoubleClick={(e) => {
          if (selecting) return;
          e.preventDefault();
          e.stopPropagation();
          ui.startRename("worktree", w.id, label, "tree");
        }}
      >
        <Link
          to={agent ? ui.sessionHref(agent) : `/worktree/${w.id}`}
          className="wt-row__stretch-link"
          draggable={false}
          aria-label={`Open worktree ${label}`}
          tabIndex={-1}
          onClick={(e) => {
            if (selecting) {
              e.preventDefault();
              bulk.toggle(w.id);
              return;
            }
            if (isModifiedClick(e)) return;
            if (ui.isWorktreeActive(w.id) && !ui.routeDir) e.preventDefault();
            select();
            // Selecting already navigated: the Link must not add a second history entry.
            if (agent || location.pathname + location.search === `/worktree/${w.id}`) e.preventDefault();
          }}
        />
        <div className="wt-row__expand">
          <span className="wt-leading-slot">
            <StatusBadge
              status={rollup.status}
              pr={worktreePrStatus(sessions, w.branch)}
              detail={workingDriversDetail(rollup)}
              size={14}
              surface="sidebar"
            >
              <WorktreeIcon size={13} className="row-wt-icon row-wt-icon--tree" />
            </StatusBadge>
          </span>
          {editing ? <RenameInput className="wt-row__label wt-row__rename-input" /> : <span className="wt-row__label">{label}</span>}
          {w.pinnedAt != null ? <Pin size={11} className="sb-pinmark" aria-label="Pinned" /> : null}
          <WorktreePermissionMark permissionChoice={w.permissionChoice} />
        </div>
        {selecting || jobStatus ? (
          <BulkRowTrail
            label={label}
            checked={selecting ? bulk.selected.has(w.id) : null}
            running={rollup.status === "working"}
            diffStat={<WorktreeDiffStatBadge worktreeId={w.id} />}
            jobStatus={jobStatus}
            jobAction={bulk.job?.action}
            onToggle={() => bulk.toggle(w.id)}
          />
        ) : (
          <div className="wt-row__trail" style={{ position: "relative", zIndex: 2 }}>
            <WorktreeDiffStatBadge worktreeId={w.id} />
            <RelativeTime className="wt-row__time" at={content.activity.get(w.id) ?? null} />
            <button
              type="button"
              data-wt-menu-trigger
              className="icon-btn wt-menu-trigger tree-row__action"
              aria-label={`Worktree actions for ${label}`}
              aria-expanded={ui.menu?.kind === "worktree" && ui.menu.worktree.id === w.id}
              aria-haspopup="menu"
              title="Worktree menu"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                ui.toggleMenu({ kind: "worktree", worktree: w, rect: e.currentTarget.getBoundingClientRect() });
              }}
            >
              <MoreHorizontal size={16} />
            </button>
          </div>
        )}
      </div>
      <Collapse open={open} instant={searching}>
        <div className="worktree-sessions-wrapper">
          <div className="worktree-sessions-group">
            {/* One agent is what the worktree row opens: with folders around it, only they are listed. */}
            <AgentList sessions={searching || agents.length > 1 ? [...root].sort(agentOrder) : []} variant="worktree" />
            <SortableContext items={folders.map((f) => `folder:${folderKey(f)}`)} strategy={sidebarSortingStrategy}>
              {folders.map((f) => (
                <FolderRow key={f.dir} folder={f} agents={byDir.get(f.dir) ?? []} list={`sb:folders:${w.id}`} matched={matched} />
              ))}
            </SortableContext>
          </div>
        </div>
      </Collapse>
    </div>
  );
}

/** One project's body: "N direct agents", then root folders and worktrees in one shared order. */
export function ProjectBody({ project: p, content, bulk }: { project: Project; content: ProjectContent; bulk: BulkRows }) {
  const ui = useSidebar();
  const { folders, byDir, root } = splitByFolder(content.direct, ui.foldersByBase[folderListKey("project", p.id)]);
  const direct = [...root].sort(bySortOrder);
  const expanded = !ui.closedDirectAgents.has(p.id) || ui.query.length > 0;
  const count = direct.filter((s) => s.state !== "drafting").length;
  const heading = count === 0 ? "Drafts" : `${count} ${count === 1 ? "direct agent" : "direct agents"}`;
  const items = orderBaseRows([
    ...folders.map((f) => ({ id: `d:${f.dir}`, sortOrder: f.sortOrder, folder: f })),
    ...content.worktrees.map((w) => ({ id: w.id, sortOrder: w.sortOrder ?? 0, worktree: w })),
    ...content.worktreeDrafts.map((s) => ({ id: s.id, sortOrder: s.sortOrder ?? 0, draft: s })),
  ]);

  return (
    <>
      {direct.length > 0 ? (
        <div className="direct-sessions-wrapper">
          <div
            className="tree-row tree-row--group-header tree-row--direct-agents-header"
            role="button"
            tabIndex={0}
            aria-expanded={expanded}
            aria-label={`${expanded ? "Collapse" : "Expand"} direct agents for ${p.name}`}
            onClick={() => ui.toggleDirectAgents(p.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                ui.toggleDirectAgents(p.id);
              }
            }}
          >
            <span className="tree-row__group-title">{heading}</span>
            <span className="tree-row__chevron" aria-hidden>
              <ChevronRight size={12} className="sb-chev" data-open={expanded} />
            </span>
          </div>
          <Collapse open={expanded} instant={ui.query.length > 0}>
            <div className="direct-sessions-group">
              <AgentList sessions={direct} variant="direct" />
            </div>
          </Collapse>
        </div>
      ) : null}
      <SortableContext
        items={items.map((item) => ("folder" in item ? `folder:${folderKey(item.folder)}` : `tree:${item.id}`))}
        strategy={sidebarSortingStrategy}
      >
        {items.map((item) =>
          "folder" in item ? (
            <FolderRow
              key={item.id}
              folder={item.folder}
              agents={byDir.get(item.folder.dir) ?? []}
              list={`sb:wt:${p.id}`}
              matched={content.matched}
            />
          ) : "draft" in item ? (
            <DraftRow key={item.id} session={item.draft} list={`sb:wt:${p.id}`} variant="worktree" />
          ) : (
            <WorktreeRow key={item.id} project={p} worktree={item.worktree} content={content} bulk={bulk} />
          ),
        )}
      </SortableContext>
    </>
  );
}

/** Selects, or clears, every worktree listed under one project. */
export function BulkSelectAll({ ids, bulk }: { ids: string[]; bulk: BulkRows }) {
  if (ids.length === 0) return null;
  const all = ids.every((id) => bulk.selected.has(id));
  return (
    <button
      type="button"
      className="bulk-select-all"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        bulk.setMany(ids, !all);
      }}
    >
      {all ? "Clear" : "Select all"}
    </button>
  );
}

export function ProjectRow({ project: p, content, bulk }: { project: Project; content: ProjectContent; bulk: BulkRows }) {
  const ui = useSidebar();
  const dnd = useRowDnd(`project:${p.id}`, { kind: "project", projectId: p.id, list: "sb:projects" }, { disabled: ui.dragDisabled, label: p.name });
  const visibleIds = bulk.mode ? content.worktrees.map((w) => w.id) : [];
  const open = ui.openProj.has(p.id) || ui.query.length > 0;
  const glyph = useGlyphFade<HTMLSpanElement>(open);
  const rollup = worktreeRolledUpStatusDetail(
    ui.sessions.filter((s) => s.projectId === p.id && !isSupersededSession(s, ui.sessionById)),
    ui.sessionStates,
  );
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" data-drop={dnd.props["data-drop"]} data-dragging={dnd.props["data-dragging"]} style={dnd.style}>
      <div
        className="tree-row tree-row--project"
        data-active={ui.pathname === `/project/${p.id}` && !ui.routeDir}
        role="button"
        tabIndex={0}
        data-nav-row
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            ui.selectProject(p);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "project", project: p, rect: pointRect(e.clientX, e.clientY) });
        }}
        {...dnd.props}
        data-drop={undefined}
        data-dragging={undefined}
        style={{ position: "relative" }}
      >
        <Link
          to={`/project/${p.id}`}
          className="wt-row__stretch-link"
          aria-label={`Open project ${p.name}`}
          title={`Open the ${p.name} dashboard. Right-click for more.`}
          draggable={false}
          tabIndex={-1}
          onClickCapture={suppressDoubleClickNavigation}
          onClick={(e) => {
            if (isModifiedClick(e)) return;
            e.preventDefault();
            ui.selectProject(p);
          }}
        />
        <div className="tree-row__project-main">
          <button
            type="button"
            className="tree-row__project-expand"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} project ${p.name}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              ui.toggleProj(p.id);
            }}
          >
            <span ref={glyph} className="tree-row__chevron tree-row__project-chevron" aria-hidden>
              <StatusBadge status={rollup.status} size={14} surface="sidebar">
                <ProjectIcon project={p} size={14} open={open} />
              </StatusBadge>
            </span>
          </button>
          <span className="tree-row__label">{p.name}</span>
        </div>
        {bulk.mode ? (
          <BulkSelectAll ids={visibleIds} bulk={bulk} />
        ) : (
          <>
            <button
              type="button"
              data-proj-menu-trigger
              className="icon-btn tree-row__action proj-menu-trigger"
              aria-label={`Project actions for ${p.name}`}
              aria-expanded={ui.menu?.kind === "project" && ui.menu.project.id === p.id}
              aria-haspopup="menu"
              title="Project menu"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                ui.toggleMenu({ kind: "project", project: p, rect: e.currentTarget.getBoundingClientRect() });
              }}
            >
              <MoreHorizontal size={16} />
            </button>
            <button
              type="button"
              data-plus-menu-trigger
              className="icon-btn tree-row__action"
              aria-label={`New session in ${p.name}`}
              aria-haspopup="menu"
              aria-expanded={ui.plusMenuProjectId === p.id}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                ui.openPlusMenu(p, e.currentTarget.getBoundingClientRect());
              }}
            >
              <Plus size={16} />
            </button>
          </>
        )}
      </div>
      <Collapse open={open} instant={ui.query.length > 0}>
        <ProjectBody project={p} content={content} bulk={bulk} />
      </Collapse>
    </div>
  );
}
