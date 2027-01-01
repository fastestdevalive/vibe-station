import { SortableContext } from "@dnd-kit/sortable";
import { ChevronRight, MoreHorizontal, Orbit, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Session, Space } from "@/api/types";
import { SpaceIcon } from "@/components/spaces/SpaceIcon";
import { ProjectIcon } from "@/components/projects/ProjectIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { RelativeTime } from "@/components/layout/RelativeTime";
import type { WorkspaceDoc } from "@/hooks/useStore";
import { useIsMobile } from "@/hooks/useIsMobile";
import { parseBasePath, pathForBase } from "@/lib/baseRoutes";
import { frame, selectFromOutside } from "@/components/map/mapNavigation";
import { PlacedName } from "@/components/shared/PlacedName";
import { listPlace } from "@/lib/placeLabel";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { coveringMember, spaceAgentCount, spaceNeedsYou, spaceSessionIds } from "@/lib/spaceMembership";
import { isUnread } from "@/lib/unread";
import { sessionPlace } from "@/components/spaces/spaceData";
import { showDashboard } from "@/store/baseLayoutStore";
import { AgentIcon, RenameInput, SessionMenuButton } from "./AgentRow";
import { Collapse } from "./Collapse";
import { pointRect, useSidebar } from "./context";
import { sidebarSortingStrategy, useNewSpaceDrop, useRowDnd } from "./dnd";
import { requestPaneFlash } from "@/lib/paneFlash";

export const spaceHref = (spaceId: string, sessionId?: string) =>
  pathForBase({ kind: "space", id: spaceId, dir: "" }, sessionId);

function MemberRow({ space, session: s }: { space: Space; session: Session }) {
  const ui = useSidebar();
  const navigate = useNavigate();
  // Rule-joined agents have no row of their own: the same `rule:` id the daemon gives them.
  const memberId = space.members.find((m) => m.kind === "session" && m.sessionId === s.id)?.id ?? `rule:${s.id}`;
  const label = sessionLabel(s);
  const dnd = useRowDnd(
    `space:${space.id}:${s.id}`,
    { kind: "space-member", spaceId: space.id, memberId, list: `sb:space:${space.id}` },
    { disabled: ui.dragDisabled, label },
  );
  const wt = ui.worktreeById.get(s.worktreeId ?? "");
  const rule = coveringMember(space, { kind: "session", sessionId: s.id }, ui.sessions);
  const via = rule && rule.kind !== "session" ? (rule.kind === "folder" ? "whole folder" : "whole worktree") : "";
  const place = s.vibeId ? sessionPlace(s) : wt ? worktreeLabel(wt) : "project root";
  const where = [place, s.dir ? `/${s.dir}` : "", via].filter(Boolean).join(" · ");
  const lives = ui.isMobile ? null : listPlace(s, ui.sessions, { worktrees: ui.worktrees, projects: ui.projects });
  const under = lives ? [ui.projectById[s.projectId ?? ""]?.name, via].filter(Boolean).join(" · ") : where;
  const open = () => {
    requestPaneFlash(s.id);
    selectFromOutside(s, parseBasePath(ui.pathname, window.location.search), { inSpace: space.id });
    navigate(spaceHref(space.id, s.id));
    ui.closeDrawer();
  };
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className={`tree-row pinned-row sb-member${isUnread(s) ? " sb-agent--unread" : ""}`}
        data-active={ui.pathname === spaceHref(space.id, s.id)}
        style={{ position: "relative" }}
        title={`${label} · ${where}. Opens it in ${space.name}.`}
        data-nav-row
        role="treeitem"
        tabIndex={0}
        onClick={open}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "session", session: s, spaceId: space.id, rect: pointRect(e.clientX, e.clientY) });
        }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            open();
          }
        }}
      >
        <span className="wt-leading-slot pinned-row__leading">
          <AgentIcon session={s} />
        </span>
        <div className="pinned-row__text">
          <span className="pinned-row__line">
            <span className="pinned-row__primary">
              <PlacedName place={lives}>{label}</PlacedName>
            </span>
          </span>
          <span className="pinned-row__subhead">{under}</span>
        </div>
        <div className="wt-row__trail pinned-row__trail" style={{ position: "relative", zIndex: 2 }}>
          <RelativeTime className="wt-row__time" at={sessionActivityAt(s)} />
          <SessionMenuButton session={s} spaceId={space.id} />
        </div>
      </div>
    </div>
  );
}

/** A space's agents under project headers, then its Vibe chats. */
export function SpaceMembers({ space }: { space: Space }) {
  const ui = useSidebar();
  const ids = spaceSessionIds(space, ui.sessions);
  const members = ids
    .map((id) => ui.sessionById.get(id))
    .filter((s): s is Session => !!s && !s.supersededBy && (!ui.query || ui.match(sessionLabel(s)) || ui.match(ui.projectById[s.projectId ?? ""]?.name)));
  const byProject = new Map<string, Session[]>();
  for (const s of members) if (!s.vibeId) byProject.set(s.projectId ?? "", [...(byProject.get(s.projectId ?? "") ?? []), s]);
  const chats = members.filter((s) => s.vibeId);
  return (
    <div className="sb-space__members">
      {[...byProject].map(([pid, list]) => {
        const project = ui.projectById[pid];
        return (
          <div key={pid}>
            <div className="sb-group">
              {project ? <ProjectIcon project={project} size={12} /> : null}
              <span className="sb-group__name">{project?.name ?? pid}</span>
              <span className="sb-count">{list.length}</span>
            </div>
            <SortableContext items={list.map((s) => `space:${space.id}:${s.id}`)} strategy={sidebarSortingStrategy}>
              {list.map((s) => (
                <MemberRow key={s.id} space={space} session={s} />
              ))}
            </SortableContext>
          </div>
        );
      })}
      {chats.length > 0 ? (
        <>
          <div className="sb-group">
            <Orbit size={12} aria-hidden />
            <span className="sb-group__name">Vibes</span>
            <span className="sb-count">{chats.length}</span>
          </div>
          <SortableContext items={chats.map((s) => `space:${space.id}:${s.id}`)} strategy={sidebarSortingStrategy}>
            {chats.map((s) => (
              <MemberRow key={s.id} space={space} session={s} />
            ))}
          </SortableContext>
        </>
      ) : null}
    </div>
  );
}

function SpaceRow({ space }: { space: Space }) {
  const ui = useSidebar();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const expanded = open || ui.query.length > 0;
  const dnd = useRowDnd(`spacerow:${space.id}`, { kind: "rail-tile", tile: "space", id: space.id, list: "sb:spaces" }, { disabled: ui.dragDisabled, spaceId: space.id, label: space.name });
  const count = spaceAgentCount(space, ui.sessions);
  const needs = spaceNeedsYou(space, ui.sessions, ui.sessionStates);
  const go = () => {
    frame(parseBasePath(ui.pathname, window.location.search), { kind: "space", id: space.id, dir: "" });
    // Like a project row: a tap goes to the space's dashboard; on the dashboard it shows or hides the agents.
    if (ui.pathname === spaceHref(space.id)) {
      if (isMobile || !showDashboard({ kind: "space", id: space.id, dir: "" })) setOpen((v) => !v);
      return;
    }
    navigate(spaceHref(space.id));
    ui.closeDrawer();
  };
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
        className="tree-row sb-space"
        data-active={ui.pathname.startsWith(spaceHref(space.id))}
        data-nav-row
        role="treeitem"
        aria-expanded={expanded}
        tabIndex={0}
        title={`${space.name} (Space) · ${count} agents${needs ? ` · ${needs} need you` : ""}`}
        onClick={go}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "space", spaceId: space.id, rect: pointRect(e.clientX, e.clientY) });
        }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            go();
          }
        }}
        {...dnd.props}
        data-drop={undefined}
        data-dragging={undefined}
        data-sb-list={undefined}
        data-sb-source={undefined}
        style={undefined}
      >
          <button
            type="button"
            className="sb-space__toggle"
            aria-label={`${expanded ? "Hide" : "Show"} ${space.name}'s agents`}
            aria-expanded={expanded}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setOpen((v) => !v);
            }}
          >
            <ChevronRight size={12} className="sb-chev" data-open={expanded} aria-hidden />
            <StatusBadge status={needs ? "waiting_for_human" : "none"} size={16} surface="sidebar">
              <SpaceIcon space={space} size={16} />
            </StatusBadge>
          </button>
          <span className="tree-row__label">{space.name}</span>
          <span className="sb-count">{count}</span>
          <button
            type="button"
            data-space-menu-trigger
            data-proj-menu-trigger
            className="icon-btn tree-row__action"
            aria-label={`Space actions for ${space.name}`}
            aria-haspopup="menu"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              ui.toggleMenu({ kind: "space", spaceId: space.id, rect: e.currentTarget.getBoundingClientRect() });
            }}
          >
            <MoreHorizontal size={16} />
          </button>
      </div>
      <Collapse open={expanded} instant={ui.query.length > 0}>
        {spaceSessionIds(space, ui.sessions).length === 0 ? <div className="sb-note">Empty. Drop agents here.</div> : <SpaceMembers space={space} />}
      </Collapse>
    </div>
  );
}

function EmptySpaces() {
  const drop = useNewSpaceDrop("sb:new-space-empty");
  return (
    <div ref={drop.ref} className="sb-note" data-drop={drop.over ? "inside" : undefined}>
      Drop an agent, worktree or folder here to start a space.
    </div>
  );
}

export function SpacesSection({ spaces, open, onToggle }: { spaces: Space[]; open: boolean; onToggle: () => void }) {
  const ui = useSidebar();
  const drop = useNewSpaceDrop("sb:new-space-header");
  const shown = ui.query ? spaces.filter((sp) => ui.match(sp.name)) : spaces;
  return (
    <section aria-label="Spaces">
      <div ref={drop.ref} className="sidebar-projects-heading pinned-section__heading" data-drop={drop.over ? "inside" : undefined}>
        <span className="sidebar-projects-heading__gutter" aria-hidden />
        <button type="button" className="tree-row__project-expand" style={{ flex: 1 }} aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} Spaces`} onClick={onToggle}>
          <span className="tree-row__chevron" aria-hidden>
            <ChevronRight size={12} className="sb-chev" data-open={open} />
          </span>
          <span className="sidebar-projects-heading__title">Spaces</span>
        </button>
        <button
          type="button"
          className="icon-btn"
          title="New space: save the layout on screen (⇧⌘S), or start empty"
          aria-label="New space"
          data-new-space-trigger
          aria-haspopup="menu"
          onClick={(e) => ui.toggleMenu({ kind: "new-space", rect: e.currentTarget.getBoundingClientRect() })}
        >
          <Plus size={14} />
        </button>
      </div>
      <Collapse open={open} instant={ui.query.length > 0}>
        <SortableContext items={shown.map((sp) => `spacerow:${sp.id}`)} strategy={sidebarSortingStrategy}>
          {shown.map((sp) => (
            <SpaceRow key={sp.id} space={sp} />
          ))}
        </SortableContext>
        {spaces.length === 0 ? <EmptySpaces /> : null}
      </Collapse>
    </section>
  );
}

/** Saved workspace layouts not yet imported as spaces; disappears once the import has them. */
export function LegacyWorkspaces({
  docs,
  open,
  onToggle,
  onDelete,
}: {
  docs: WorkspaceDoc[];
  open: boolean;
  onToggle: () => void;
  onDelete: (doc: WorkspaceDoc) => void;
}) {
  const ui = useSidebar();
  const navigate = useNavigate();
  return (
    <section className="workspaces-section" aria-label="Workspaces">
      <div className="sidebar-projects-heading pinned-section__heading">
        <span className="sidebar-projects-heading__gutter" aria-hidden />
        <button type="button" className="tree-row__project-expand" style={{ flex: 1 }} aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} Workspaces`} onClick={onToggle}>
          <span className="tree-row__chevron" aria-hidden>
            <ChevronRight size={12} className="sb-chev" data-open={open} />
          </span>
          <span className="sidebar-projects-heading__title">Workspaces</span>
        </button>
      </div>
      <Collapse open={open} instant={ui.query.length > 0}>
        {docs.map((ws) => {
            const go = () => {
              ui.closeDrawer();
              navigate(`/workspaces/${ws.id}`);
            };
            const editing = ui.rename?.kind === "workspace" && ui.rename.id === ws.id;
            return (
              <div key={ws.id} className="wt-row-wrap">
                <div
                  className="tree-row tree-row--worktree"
                  data-active={ui.pathname === `/workspaces/${ws.id}`}
                  style={{ position: "relative" }}
                  role="button"
                  tabIndex={0}
                  data-nav-row
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      go();
                    }
                  }}
                  onClick={go}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    ui.startRename("workspace", ws.id, ws.name, "tree");
                  }}
                >
                  <div className="wt-row__expand">
                    {editing ? <RenameInput className="wt-row__label wt-row__rename-input" /> : <span className="wt-row__label">{ws.name}</span>}
                  </div>
                  <div className="wt-row__trail" style={{ position: "relative", zIndex: 2 }}>
                    <button
                      type="button"
                      className="icon-btn wt-menu-trigger tree-row__action"
                      aria-label={`Delete workspace ${ws.name}`}
                      title="Delete workspace"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onDelete(ws);
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              </div>
            );
        })}
        {docs.length === 0 ? <p className="sb-note">No matching workspaces</p> : null}
      </Collapse>
    </section>
  );
}
