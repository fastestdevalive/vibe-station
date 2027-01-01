import { useDndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Home, LayoutGrid, MoreHorizontal, Pin, Plus, Settings } from "lucide-react";
import { usePortalRoot } from "../../context/DemoEnv";
import type { Project, Session, SessionState, Worktree } from "@/api/types";
import { DoneTag, StatusBadge } from "@/components/layout/StatusBadge";
import { ProjectIcon } from "@/components/projects/ProjectIcon";
import { SpaceIcon } from "@/components/spaces/SpaceIcon";
import { VibeAvatar } from "@/components/vibes/VibeAvatar";
import { sidebarSortingStrategy, useNewSpaceDrop, useRowDnd } from "@/components/sidebar/dnd";
import { useDragState } from "@/components/dnd/AppDndProvider";
import { sessionPath } from "@/components/sidebar/useSidebarData";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { pointRect } from "@/components/sidebar/context";
import { openAppDialog } from "@/lib/appDialogs";
import { frame, selectFromOutside } from "@/components/map/mapNavigation";
import { openBaseInNewWindow, parseBasePath, pathForBase, pathToOpenBase } from "@/lib/baseRoutes";
import { spaceAgentCount, spaceNeedsYou, spaceSessionIds } from "@/lib/spaceMembership";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore, type WorkspaceDoc } from "@/hooks/useStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore, vibeRollup } from "@/store/vibesStore";
import type { Space, Vibe } from "@/api/types";
import { mainAgentOf } from "@/lib/sessionVisibility";
import { worktreePrStatus } from "@/lib/statusColor";
import {
  sessionStatus,
  worktreeRolledUpStatus,
  worktreeRolledUpStatusDetail,
  workingDriversDetail,
  type WorktreeRolledUpStatus,
  sessionNeedsYou,
} from "@/lib/worktreeStatus";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import pkgJson from "../../../package.json";
import { requestPaneFlash } from "@/lib/paneFlash";

export type RailPinnedItem =
  | { id: string; kind: "worktree"; data: Worktree }
  | { id: string; kind: "session"; data: Session };

/** Ctrl/cmd/shift/alt or non-primary click opens in a new tab — must not also navigate this one. */
const isModified = (e: React.MouseEvent) => e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0;

interface CollapsedProjectRailProps {
  projects: Project[];
  pinnedItems: RailPinnedItem[];
  workspaces: WorkspaceDoc[];
  worktreeMap: Record<string, Worktree[]>;
  directSessionMap: Record<string, Session[]>;
  sessionMap: Record<string, Session[]>;
  sessionStates: Record<string, SessionState | undefined>;
  activeProjectId: string | null;
  projectById: Record<string, Project | undefined>;
  onSelectProject: (p: Project) => void;
  /** Where a project's flyout title goes: the same place its tile picks with the panel open. */
  projectHref?: (p: Project) => string;
  onSelectWorktree: (p: Project, w: Worktree) => void;
  onSelectSpace?: (space: Space) => void;
  onSelectVibe?: (vibe: Vibe) => void;
  onNewSession: (p: Project, rect: DOMRect) => void;
  /** The sidebar panel is hidden: a tile opens a flyout. Otherwise a tile picks what the panel lists. */
  collapsed?: boolean;
  /** Settings tile: title and Doctor dot colour. */
  settingsTitle?: string;
  doctorDot?: "grey" | "red" | "yellow" | null;
  onHome?: () => void;
  onProjectMenu?: (p: Project, rect: DOMRect) => void;
  onSpaceMenu?: (spaceId: string, rect: DOMRect) => void;
  onSessionMenu?: (s: Session, rect: DOMRect) => void;
  onWorktreeMenu?: (w: Worktree, rect: DOMRect) => void;
}

/** Two-letter monogram for a project tile (initials of the first two words, else first two letters). */
function monogram(name: string): string {
  const words = name.trim().split(/[\s\-_./]+/).filter(Boolean);
  const raw =
    words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? "—").slice(0, 2);
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

/**
 * The desktop rail, always present: Home, Vibes, Spaces, projects, Settings. With the panel open a tile picks
 * what the panel lists; with it hidden a tile opens a flyout with what the panel would nest under it.
 */
export function CollapsedProjectRail({
  projects,
  pinnedItems,
  workspaces,
  worktreeMap,
  directSessionMap,
  sessionMap,
  sessionStates,
  activeProjectId,
  projectById,
  onSelectProject,
  projectHref,
  onSelectWorktree,
  onSelectSpace,
  onSelectVibe,
  onNewSession,
  collapsed = true,
  settingsTitle = "Settings",
  doctorDot = null,
  onHome,
  onProjectMenu,
  onSpaceMenu,
  onSessionMenu,
  onWorktreeMenu,
}: CollapsedProjectRailProps) {
  const { pathname, search } = useLocation();
  const currentBase = parseBasePath(pathname, search);
  // A Vibe or space page belongs to no project: `activeProjectId` still holds the last one.
  const placeKind = currentBase?.kind;
  const offProject = placeKind === "vibe" || placeKind === "space" || pathname === "/vibes";
  const selectFromRow = (e: React.MouseEvent, p: Project, w: Worktree) => {
    if (isModified(e)) return;
    onSelectWorktree(p, w);
    // Selecting already navigated: the Link must not add a second history entry.
    if (mainAgentOf(sessionMap[w.id]) || window.location.pathname + window.location.search === `/worktree/${w.id}`) e.preventDefault();
  };
  const navigate = useNavigate();
  const sessions = useServerStore((s) => s.sessions);
  const vibes = useVibesStore((s) => s.vibes);
  const spaces = useSpacesStore((s) => s.spaces);
  const spaceOrder = useWorkspaceStore((s) => s.sortOrders.spaces);
  const orderedSpaces = [...spaces].sort(
    (a, b) => ((spaceOrder?.indexOf(a.id) ?? -1) + 1 || Infinity) - ((spaceOrder?.indexOf(b.id) ?? -1) + 1 || Infinity),
  );
  const orderedVibes = [...vibes].sort((a, b) => Number(!!b.pinnedAt) - Number(!!a.pinnedAt));
  const portalRoot = usePortalRoot();
  const [open, setOpen] = useState<
    { kind: "project"; projectId: string; rect: DOMRect } | { kind: "pinned" | "workspaces"; rect: DOMRect } | { kind: "space"; spaceId: string; rect: DOMRect } | null
  >(null);
  const flyoutRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const openOverlaySelector =
      "[role='menu'], [role='dialog'], [role='alertdialog'], [role='listbox'], .menu-pop, [data-project-plus-menu], [data-sess-menu-panel], [data-wt-menu-panel]";
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      // The "+" and row-action menus are separate portals opened from inside the flyout —
      // interacting with them must not dismiss the flyout underneath.
      if (flyoutRef.current?.contains(t) || t?.closest?.(`[data-rail-tile], ${openOverlaySelector}`)) return;
      setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      const hasOtherOverlay = [...document.querySelectorAll(openOverlaySelector)].some((el) => el !== flyoutRef.current);
      if (e.key === "Escape" && !hasOtherOverlay) setOpen(null);
    };
    // The flyout is positioned from a rect captured at click time, so it would drift.
    const onMove = () => setOpen(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onMove);
    document.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onMove);
      document.removeEventListener("scroll", onMove, true);
    };
  }, [open]);

  // Navigating (from a flyout row or anywhere else) dismisses the flyout.
  useEffect(() => {
    setOpen(null);
  }, [pathname]);

  // Close the Pinned flyout if the last pinned item is unpinned while it is open.
  useEffect(() => {
    if (open?.kind === "pinned" && pinnedItems.length === 0) setOpen(null);
  }, [open, pinnedItems.length]);

  // Red dots on the edge where a tile that needs you is scrolled out of sight.
  const midRef = useRef<HTMLDivElement | null>(null);
  const [off, setOff] = useState({ up: false, down: false });
  const measure = () => {
    const mid = midRef.current;
    if (!mid) return;
    const tops = [...mid.querySelectorAll<HTMLElement>("[data-need]")].map((el) => el.offsetTop);
    const up = tops.some((t) => t + 16 < mid.scrollTop);
    const down = mid.clientHeight > 0 && tops.some((t) => t + 16 > mid.scrollTop + mid.clientHeight);
    setOff((p) => (p.up === up && p.down === down ? p : { up, down }));
  };
  useEffect(measure);

  const openSpace = open?.kind === "space" ? spaces.find((x) => x.id === open.spaceId) : undefined;
  const openProject =
    open?.kind === "project" ? projects.find((p) => p.id === open.projectId) : undefined;
  const isWtActive = (id: string) => pathname === `/worktree/${id}` || pathname.startsWith(`/worktree/${id}/`);

  function projectStatus(p: Project): WorktreeRolledUpStatus {
    const all: Session[] = [
      ...(directSessionMap[p.id] ?? []),
      ...(worktreeMap[p.id] ?? []).flatMap((w) => sessionMap[w.id] ?? []),
    ];
    return worktreeRolledUpStatus(all, sessionStates as Record<string, SessionState>);
  }

  const direct = openProject ? (directSessionMap[openProject.id] ?? []) : [];
  const wts = openProject ? (worktreeMap[openProject.id] ?? []) : [];

  const needsOf = (p: Project) =>
    sessions.filter((s) => s.projectId === p.id && !s.supersededBy && !s.archivedAt && sessionNeedsYou(s, sessionStates)).length;
  const toggleFlyout = (next: NonNullable<typeof open>, el: HTMLElement) =>
    setOpen((prev) => {
      const same =
        prev?.kind === next.kind &&
        (prev.kind !== "project" || prev.projectId === (next as { projectId: string }).projectId) &&
        (prev.kind !== "space" || prev.spaceId === (next as { spaceId: string }).spaceId);
      return same ? null : { ...next, rect: el.getBoundingClientRect() };
    });

  return (
    <div className="collapsed-rail sb-rail" role="navigation" aria-label="Projects">
      <Link
        to="/"
        className={`collapsed-rail__tile${pathname === "/" ? " collapsed-rail__tile--active" : ""}`}
        aria-label="Home"
        title="Home: pinned, then every project"
        onClick={onHome}
      >
        <Home size={16} aria-hidden />
      </Link>
      <div className="collapsed-rail__divider" aria-hidden />
      <div className="sb-rail__mid" ref={midRef} onScroll={measure}>
        <div className="sb-rail__clip">
        {off.up ? <span className="sb-rail__edge sb-rail__edge--up" aria-hidden /> : null}
        {orderedVibes.map((vibe) => {
          const needs = vibeRollup(vibe.id, sessions, sessionStates as Record<string, SessionState>).needsYou;
          const href = pathForBase({ kind: "vibe", id: vibe.id, dir: "" });
          return (
            <Link
              key={vibe.id}
              to={href}
              data-need={needs ? "" : undefined}
              className={`collapsed-rail__tile sb-rail__vibe${pathname.startsWith(href) ? " collapsed-rail__tile--active" : ""}`}
              aria-label={`${vibe.name}, Vibe`}
              title={`${vibe.name} (Vibe)${needs ? " · needs you" : ""}`}
              onClick={(e) => {
                if (isModified(e)) return;
                frame(currentBase, { kind: "vibe", id: vibe.id, dir: "" });
                if (!collapsed) onSelectVibe?.(vibe);
              }}
            >
              <StatusBadge status={needs ? "waiting_for_human" : "none"} size={28} surface="rail">
                <VibeAvatar vibe={vibe} size={28} disc />
              </StatusBadge>
            </Link>
          );
        })}
        {orderedVibes.length > 0 ? <div className="collapsed-rail__divider" aria-hidden /> : null}
        <SortableContext items={orderedSpaces.map((s) => `rail:s:${s.id}`)} strategy={sidebarSortingStrategy}>
          {orderedSpaces.map((space) => (
            <SpaceTile
              key={space.id}
              space={space}
              sessions={sessions}
              sessionStates={sessionStates}
              active={pathname.startsWith(pathForBase({ kind: "space", id: space.id, dir: "" }))}
              onClick={(el, modified) => {
                const ref = { kind: "space" as const, id: space.id, dir: "" };
                if (modified) openBaseInNewWindow(ref);
                else if (collapsed) toggleFlyout({ kind: "space", spaceId: space.id, rect: el.getBoundingClientRect() }, el);
                else if (onSelectSpace) onSelectSpace(space);
                else {
                  frame(currentBase, ref);
                  navigate(pathForBase(ref));
                }
              }}
              onMenu={onSpaceMenu}
            />
          ))}
        </SortableContext>
        <NewSpaceTile />
        <div className="collapsed-rail__divider" aria-hidden />
        {pinnedItems.length > 0 ? (
          <button
            type="button"
            data-rail-tile
            className={`collapsed-rail__tile${open?.kind === "pinned" ? " collapsed-rail__tile--open" : ""}`}
            aria-label="Pinned"
            aria-haspopup="menu"
            aria-expanded={open?.kind === "pinned"}
            title="Pinned"
            onClick={(e) => toggleFlyout({ kind: "pinned", rect: {} as DOMRect }, e.currentTarget)}
          >
            <Pin size={14} aria-hidden />
          </button>
        ) : null}
        {workspaces.length > 0 ? (
          <button
            type="button"
            data-rail-tile
            className={`collapsed-rail__tile${pathname.startsWith("/workspaces/") ? " collapsed-rail__tile--active" : ""}${open?.kind === "workspaces" ? " collapsed-rail__tile--open" : ""}`}
            aria-label="Workspaces"
            aria-haspopup="menu"
            aria-expanded={open?.kind === "workspaces"}
            title="Workspaces"
            onClick={(e) => toggleFlyout({ kind: "workspaces", rect: {} as DOMRect }, e.currentTarget)}
          >
            <LayoutGrid size={14} aria-hidden />
          </button>
        ) : null}
        <SortableContext items={projects.map((p) => `rail:p:${p.id}`)} strategy={sidebarSortingStrategy}>
          {projects.map((p) => (
            <ProjectTile
              key={p.id}
              project={p}
              status={projectStatus(p)}
              needs={needsOf(p)}
              active={!offProject && p.id === activeProjectId}
              flyoutOpen={open?.kind === "project" && open.projectId === p.id}
              collapsed={collapsed}
              onClick={(el, modified) => {
                if (modified) openBaseInNewWindow({ kind: "project", id: p.id, dir: "" });
                else if (collapsed) toggleFlyout({ kind: "project", projectId: p.id, rect: el.getBoundingClientRect() }, el);
                else onSelectProject(p);
              }}
              onMenu={onProjectMenu}
            />
          ))}
        </SortableContext>
        <RailDropSpot />
        {off.down ? <span className="sb-rail__edge sb-rail__edge--down" aria-hidden /> : null}
        </div>
      </div>
      <Link
        to="/settings"
        className={`collapsed-rail__tile sb-rail__settings${pathname.startsWith("/settings") ? " collapsed-rail__tile--active" : ""}`}
        aria-label={settingsTitle}
        title={`${settingsTitle} · Vibe Station ${pkgJson.version}`}
      >
        <Settings size={16} aria-hidden />
        {doctorDot ? (
          <span className={`left-sidebar__doctor-dot left-sidebar__doctor-dot--${doctorDot}`} data-testid="settings-doctor-dot" aria-hidden="true" />
        ) : null}
      </Link>
      {open
        ? createPortal(
            <div
              ref={flyoutRef}
              className="menu-pop collapsed-rail__flyout"
              role="menu"
              aria-label={
                open.kind === "project" ? `${openProject?.name ?? "Project"} agents and worktrees` : open.kind === "space" ? (openSpace?.name ?? "Space") : open.kind === "pinned" ? "Pinned" : "Workspaces"
              }
              style={{
                position: "fixed",
                left: open.rect.right + 14,
                top: Math.max(8, Math.min(open.rect.top, window.innerHeight - 320)),
                maxHeight: window.innerHeight - Math.max(8, Math.min(open.rect.top, window.innerHeight - 320)) - 8,
                zIndex: 900,
              }}
            >
              {open.kind === "project" && openProject ? (
                <>
                  <div className="collapsed-rail__flyout-head">
                    <Link
                      to={projectHref?.(openProject) ?? `/project/${openProject.id}`}
                      className="collapsed-rail__flyout-title"
                      onClick={(e) => {
                        if (!isModified(e)) frame(currentBase, { kind: "project", id: openProject.id, dir: "" });
                        onSelectProject(openProject);
                      }}
                    >
                      {openProject.name}
                    </Link>
                    <button
                      type="button"
                      className="icon-btn collapsed-rail__flyout-add"
                      aria-label={`New session in ${openProject.name}`}
                      title="New session"
                      onClick={(e) => onNewSession(openProject, e.currentTarget.getBoundingClientRect())}
                    >
                      <Plus size={14} />
                    </button>
                  </div>
                  {direct.length > 0 ? (
                    <>
                      <div className="collapsed-rail__flyout-section">Direct agents</div>
                      {direct.map((s) => (
                        <SessionRow
                          key={s.id}
                          to={sessionPath(s)}
                          session={s}
                          active={pathname === `/project/${openProject.id}/${s.id}`}
                          status={sessionStatus(sessionStates[s.id] ?? s.state, s.pendingApprovals, s.stateReason)}
                          label={sessionLabel(s)}
                          onClick={(e) => {
                            if (!isModified(e)) selectFromOutside(s, currentBase);
                          }}
                        />
                      ))}
                    </>
                  ) : null}
                  {wts.length > 0 ? (
                    <>
                      <div className="collapsed-rail__flyout-section">Worktrees</div>
                      {wts.map((w) => (
                        <WorktreeRow
                          key={w.id}
                          w={w}
                          active={isWtActive(w.id)}
                          sessions={sessionMap[w.id] ?? []}
                          sessionStates={sessionStates}
                          onClick={(e) => selectFromRow(e, openProject, w)}
                        />
                      ))}
                    </>
                  ) : null}
                  {direct.length === 0 && wts.length === 0 ? (
                    <div className="collapsed-rail__flyout-empty">No agents or worktrees yet</div>
                  ) : null}
                </>
              ) : null}
              {open.kind === "space" && openSpace ? (
                <>
                  <div className="collapsed-rail__flyout-head">
                    <Link
                      to={pathForBase({ kind: "space", id: openSpace.id, dir: "" })}
                      className="collapsed-rail__flyout-title"
                      onClick={(e) => {
                        if (!isModified(e)) frame(currentBase, { kind: "space", id: openSpace.id, dir: "" });
                      }}
                    >
                      {openSpace.name}
                    </Link>
                  </div>
                  {spaceSessionIds(openSpace, sessions).map((id) => {
                    const s = sessions.find((x) => x.id === id);
                    if (!s) return null;
                    return (
                      <SessionRow
                        key={id}
                        to={pathForBase({ kind: "space", id: openSpace.id, dir: "" }, id)}
                        session={s}
                        active={false}
                        status={sessionStatus(sessionStates[id] ?? s.state, s.pendingApprovals, s.stateReason)}
                        label={sessionLabel(s)}
                        onClick={(e) => {
                          if (!isModified(e)) selectFromOutside(s, currentBase, { inSpace: openSpace.id });
                        }}
                      />
                    );
                  })}
                  <button type="button" role="menuitem" className="collapsed-rail__flyout-row" onClick={() => openAppDialog({ kind: "add-agents", spaceId: openSpace.id })}>
                    Add agents…
                  </button>
                  <button type="button" role="menuitem" className="collapsed-rail__flyout-row" onClick={() => openBaseInNewWindow({ kind: "space", id: openSpace.id, dir: "" })}>
                    {"__TAURI_INTERNALS__" in window ? "Open in new window" : "Open in new tab"}
                  </button>
                </>
              ) : null}
              {open.kind === "pinned" ? (
                <>
                  <div className="collapsed-rail__flyout-head">
                    <span className="collapsed-rail__flyout-title">Pinned</span>
                  </div>
                  {pinnedItems.map((item) => {
                    if (item.kind === "session") {
                      const s = item.data;
                      return (
                        <SessionRow
                          key={s.id}
                          to={sessionPath(s)}
                          session={s}
                          active={pathname.endsWith(`/${s.id}`)}
                          status={sessionStatus(sessionStates[s.id] ?? s.state, s.pendingApprovals, s.stateReason)}
                          label={sessionLabel(s)}
                          hint={s.projectId != null ? projectById[s.projectId]?.name : undefined}
                          onClick={(e) => {
                            if (!isModified(e)) selectFromOutside(s, currentBase);
                          }}
                          onMenu={onSessionMenu ? (rect) => onSessionMenu(s, rect) : undefined}
                        />
                      );
                    }
                    const w = item.data;
                    const proj = projectById[w.projectId];
                    return (
                      <WorktreeRow
                        key={w.id}
                        w={w}
                        active={isWtActive(w.id)}
                        sessions={sessionMap[w.id] ?? []}
                        sessionStates={sessionStates}
                        hint={proj?.name}
                        onClick={(e) => { if (proj) selectFromRow(e, proj, w); }}
                        onMenu={onWorktreeMenu ? (rect) => onWorktreeMenu(w, rect) : undefined}
                      />
                    );
                  })}
                </>
              ) : null}
              {open.kind === "workspaces" ? (
                <>
                  <div className="collapsed-rail__flyout-head">
                    <span className="collapsed-rail__flyout-title">Workspaces</span>
                  </div>
                  {workspaces.length === 0 ? (
                    <div className="collapsed-rail__flyout-empty">No workspaces yet</div>
                  ) : (
                    workspaces.map((ws) => (
                      <Link
                        key={ws.id}
                        to={`/workspaces/${ws.id}`}
                        role="menuitem"
                        className={`collapsed-rail__flyout-row${pathname === `/workspaces/${ws.id}` ? " collapsed-rail__flyout-row--active" : ""}`}
                        aria-current={pathname === `/workspaces/${ws.id}` ? "page" : undefined}
                      >
                        <span className="collapsed-rail__flyout-label">{ws.name}</span>
                      </Link>
                    ))
                  )}
                </>
              ) : null}
            </div>,
            portalRoot ?? document.body,
          )
        : null}
    </div>
  );
}

const modifiedOpen = (e: React.MouseEvent) => e.metaKey || e.ctrlKey;

function ProjectTile({
  project: p,
  status,
  needs,
  active,
  flyoutOpen,
  collapsed,
  onClick,
  onMenu,
}: {
  project: Project;
  status: WorktreeRolledUpStatus;
  needs: number;
  active: boolean;
  flyoutOpen: boolean;
  collapsed: boolean;
  onClick: (el: HTMLElement, modified: boolean) => void;
  onMenu?: (p: Project, rect: DOMRect) => void;
}) {
  const dnd = useRowDnd(`rail:p:${p.id}`, { kind: "rail-tile", tile: "project", id: p.id, list: "rail:project" }, { label: p.name });
  return (
    <button
      ref={dnd.ref}
      {...dnd.props}
      type="button"
      data-rail-tile
      data-need={needs ? "" : undefined}
      className={`collapsed-rail__tile${active ? " collapsed-rail__tile--active" : ""}${flyoutOpen ? " collapsed-rail__tile--open" : ""}`}
      aria-label={`${collapsed ? `${p.name} — agents and worktrees` : p.name}${needs ? `, ${needs} need${needs === 1 ? "s" : ""} you` : ""}`}
      aria-haspopup={collapsed ? "menu" : undefined}
      aria-expanded={collapsed ? flyoutOpen : undefined}
      title={`${p.name}${needs ? ` · ${needs} need${needs === 1 ? "s" : ""} you` : ""}`}
      onClick={(e) => onClick(e.currentTarget, modifiedOpen(e))}
      onContextMenu={(e) => {
        if (!onMenu) return;
        e.preventDefault();
        onMenu(p, pointRect(e.clientX, e.clientY));
      }}
    >
      <StatusBadge status={needs ? "waiting_for_human" : status} count={needs} size={28} surface="rail">
        <ProjectIcon project={p} size={20} fallback={<span className="collapsed-rail__mono">{monogram(p.name)}</span>} />
      </StatusBadge>
    </button>
  );
}

function SpaceTile({
  space,
  sessions,
  sessionStates,
  active,
  onClick,
  onMenu,
}: {
  space: Space;
  sessions: Session[];
  sessionStates: Record<string, SessionState | undefined>;
  active: boolean;
  onClick: (el: HTMLElement, modified: boolean) => void;
  onMenu?: (spaceId: string, rect: DOMRect) => void;
}) {
  const dnd = useRowDnd(`rail:s:${space.id}`, { kind: "rail-tile", tile: "space", id: space.id, list: "rail:space" }, { spaceId: space.id, label: space.name });
  const needs = spaceNeedsYou(space, sessions, sessionStates as Record<string, SessionState>);
  const count = spaceAgentCount(space, sessions);
  return (
    <button
      ref={dnd.ref}
      {...dnd.props}
      type="button"
      data-rail-tile
      data-need={needs ? "" : undefined}
      className={`collapsed-rail__tile sb-rail__space${active ? " collapsed-rail__tile--active" : ""}`}
      aria-label={`${space.name}, space${needs ? `, ${needs} need${needs === 1 ? "s" : ""} you` : ""}`}
      title={`${space.name} (Space) · ${count} ${count === 1 ? "agent" : "agents"}${needs ? ` · ${needs} need${needs === 1 ? "s" : ""} you` : ""}. Drop an agent or worktree here to add it.`}
      onClick={(e) => onClick(e.currentTarget, modifiedOpen(e))}
      onContextMenu={(e) => {
        if (!onMenu) return;
        e.preventDefault();
        onMenu(space.id, pointRect(e.clientX, e.clientY));
      }}
    >
      <StatusBadge status={needs ? "waiting_for_human" : "none"} count={needs} size={28} surface="rail">
        <SpaceIcon space={space} size={28} />
      </StatusBadge>
    </button>
  );
}

/** Only while something that can start a space is dragged; otherwise collapsed (not unmounted, so it stays a drop target). */
function NewSpaceTile(): ReactNode {
  const drop = useNewSpaceDrop("rail:new-space");
  const dragging = useDragState((s) => !!s.source && s.source.kind !== "rail-tile" && s.source.kind !== "project");
  // Showing this tile moves the ones below it: have dnd-kit measure every drop target again.
  const { droppableContainers, measureDroppableContainers } = useDndContext();
  const remeasure = useRef(() => {});
  remeasure.current = () => measureDroppableContainers(droppableContainers.toArray().map((c) => c.id));
  useEffect(() => {
    if (dragging) remeasure.current();
  }, [dragging]);
  return (
    <button
      ref={drop.ref}
      type="button"
      className={`collapsed-rail__tile sb-rail__new${dragging ? "" : " sb-rail__new--idle"}`}
      data-drop={drop.over ? "inside" : undefined}
      aria-label="New space"
      title="Drop here: a new space with it"
    >
      <Plus size={14} aria-hidden />
    </button>
  );
}

/** The rail's empty stretch: also a "new space" spot. */
function RailDropSpot() {
  const drop = useNewSpaceDrop("rail:new-space-empty");
  return <div ref={drop.ref} className="sb-rail__spot" data-drop={drop.over ? "inside" : undefined} aria-hidden />;
}

function SessionRow({
  to,
  session,
  active,
  status,
  label,
  hint,
  onClick,
  onMenu,
}: {
  to: string;
  session: Session;
  active: boolean;
  status: WorktreeRolledUpStatus;
  label: string;
  hint?: string;
  onClick?: (e: React.MouseEvent) => void;
  onMenu?: (rect: DOMRect) => void;
}) {
  // These rows are plain links, outside `focusAgent`.
  const click = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!isModified(e)) requestPaneFlash(session.id);
    onClick?.(e);
  };
  const content = (
    <>
      <StatusBadge status={status} size={14} surface="menu">
        <SessionHarnessIcon session={session} size={14} />
      </StatusBadge>
      <span className="collapsed-rail__flyout-label">{label}</span>
      {status === "done" ? <DoneTag /> : null}
      {onMenu ? (
        <div className="collapsed-rail__flyout-trail">
          {hint ? <span className="collapsed-rail__flyout-hint">{hint}</span> : null}
          <button
            type="button"
            data-sess-menu-trigger
            className="icon-btn collapsed-rail__flyout-action"
            aria-label={`Session actions for ${label}`}
            aria-haspopup="menu"
            title="Session menu"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onMenu(e.currentTarget.getBoundingClientRect());
            }}
          >
            <MoreHorizontal size={14} />
          </button>
        </div>
      ) : (
        hint ? <span className="collapsed-rail__flyout-hint">{hint}</span> : null
      )}
    </>
  );
  if (onMenu) {
    return (
      <div
        className={`collapsed-rail__flyout-row${active ? " collapsed-rail__flyout-row--active" : ""}`}
        style={{ position: "relative" }}
        onContextMenu={(e) => {
          e.preventDefault();
          onMenu(pointRect(e.clientX, e.clientY));
        }}
      >
        <Link
          to={to}
          role="menuitem"
          className="wt-row__stretch-link"
          aria-label={label}
          aria-current={active ? "page" : undefined}
          onClick={click}
        />
        {content}
      </div>
    );
  }
  return (
    <Link
      to={to}
      role="menuitem"
      className={`collapsed-rail__flyout-row${active ? " collapsed-rail__flyout-row--active" : ""}`}
      aria-current={active ? "page" : undefined}
      onClick={click}
    >
      {content}
    </Link>
  );
}

function WorktreeRow({
  w,
  active,
  sessions,
  sessionStates,
  hint,
  onClick,
  onMenu,
}: {
  w: Worktree;
  active: boolean;
  sessions: Session[];
  sessionStates: Record<string, SessionState | undefined>;
  hint?: string;
  onClick: (e: React.MouseEvent) => void;
  onMenu?: (rect: DOMRect) => void;
}) {
  const rollup = worktreeRolledUpStatusDetail(sessions, sessionStates as Record<string, SessionState>);
  const label = worktreeLabel(w);
  const content = (
    <>
      <StatusBadge
        status={rollup.status}
        pr={worktreePrStatus(sessions, w.branch)}
        detail={workingDriversDetail(rollup)}
        size={14}
        surface="menu"
      >
        <WorktreeIcon size={14} />
      </StatusBadge>
      <span className="collapsed-rail__flyout-label">{label}</span>
      {rollup.status === "done" ? <DoneTag /> : null}
      {onMenu ? (
        <div className="collapsed-rail__flyout-trail">
          {hint ? <span className="collapsed-rail__flyout-hint">{hint}</span> : null}
          <button
            type="button"
            data-wt-menu-trigger
            className="icon-btn collapsed-rail__flyout-action"
            aria-label={`Worktree actions for ${label}`}
            aria-haspopup="menu"
            title="Worktree menu"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onMenu(e.currentTarget.getBoundingClientRect());
            }}
          >
            <MoreHorizontal size={14} />
          </button>
        </div>
      ) : (
        hint ? <span className="collapsed-rail__flyout-hint">{hint}</span> : null
      )}
    </>
  );
  if (onMenu) {
    return (
      <div
        className={`collapsed-rail__flyout-row${active ? " collapsed-rail__flyout-row--active" : ""}`}
        style={{ position: "relative" }}
        onContextMenu={(e) => {
          e.preventDefault();
          onMenu(pointRect(e.clientX, e.clientY));
        }}
      >
        <Link
          to={pathToOpenBase({ kind: "worktree", id: w.id, dir: "" })}
          role="menuitem"
          className="wt-row__stretch-link"
          aria-label={label}
          aria-current={active ? "page" : undefined}
          onClick={onClick}
        />
        {content}
      </div>
    );
  }
  return (
    <Link
      to={pathToOpenBase({ kind: "worktree", id: w.id, dir: "" })}
      role="menuitem"
      className={`collapsed-rail__flyout-row${active ? " collapsed-rail__flyout-row--active" : ""}`}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
    >
      {content}
    </Link>
  );
}
