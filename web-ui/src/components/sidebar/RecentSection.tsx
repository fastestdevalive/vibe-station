import { History, MoreHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { Session } from "@/api/types";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { useWorkspaceStore } from "@/hooks/useStore";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { isSupersededSession } from "@/lib/sessionVisibility";
import { recentOrder } from "@/lib/sidebarTree";
import { isUnread } from "@/lib/unread";
import { needsYou, sessionStatus } from "@/lib/worktreeStatus";
import { useVibesStore } from "@/store/vibesStore";
import { AgentIcon, SessionMenuButton } from "./AgentRow";
import { Collapse } from "./Collapse";
import { isModifiedClick, pointRect, useSidebar } from "./context";
import { useRowDnd } from "./dnd";
import { checkoutPlace, isOnPath } from "./useSidebarData";

function RecentRow({ session: s, focused }: { session: Session; focused: boolean }) {
  const ui = useSidebar();
  const label = sessionLabel(s);
  const dnd = useRowDnd(`rec:${s.id}`, { kind: "session", sessionId: s.id, list: "sb:recent" }, { disabled: ui.dragDisabled, noDrop: true, label });
  const vibeName = useVibesStore((st) => (s.vibeId ? st.vibes.find((v) => v.id === s.vibeId)?.name : undefined));
  const wt = ui.worktreeById.get(s.worktreeId ?? "");
  const project = focused ? "" : (ui.projectById[s.projectId ?? ""]?.name ?? "");
  const place = wt ? worktreeLabel(wt) : focused ? "project root" : "";
  const where = s.vibeId
    ? (vibeName ?? "Vibe")
    : checkoutPlace(s.dir, project, place);
  const href = ui.sessionHref(s);
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className={`tree-row pinned-row sb-recent__row${isUnread(s) ? " sb-agent--unread" : ""}`}
        data-active={isOnPath(ui.pathname, href)}
        style={{ position: "relative" }}
        title={`${label} · ${where}`}
        data-nav-row
        role="treeitem"
        tabIndex={0}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "session", session: s, rect: pointRect(e.clientX, e.clientY) });
        }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            ui.openAgent(s);
          }
        }}
      >
        <Link
          to={href}
          className="wt-row__stretch-link"
          draggable={false}
          tabIndex={-1}
          aria-label={`Open recent agent ${label}`}
          onClick={(e) => {
            if (isModifiedClick(e)) return;
            ui.closeDrawer();
            ui.focusAgent(s);
          }}
        />
        <span className="wt-leading-slot pinned-row__leading">
          <AgentIcon session={s} />
        </span>
        <div className="pinned-row__text">
          <span className="pinned-row__line">
            <span className="pinned-row__primary">{label}</span>
          </span>
          <span className="pinned-row__subhead">{where}</span>
        </div>
        <div className="wt-row__trail pinned-row__trail" style={{ position: "relative", zIndex: 2 }}>
          <RelativeTime className="wt-row__time" at={sessionActivityAt(s)} />
          <SessionMenuButton session={s} />
        </div>
      </div>
    </div>
  );
}

/** Agents by last activity: needs you first, then working, then the most recent. */
export function RecentSection({ projectId }: { projectId: string | null }) {
  const ui = useSidebar();
  const count = useWorkspaceStore((s) => s.recentCount);
  const [open, setOpen] = useState(() => localStorage.getItem("sidebar:recentOpen") !== "0");
  const [all, setAll] = useState(false);
  const previous = useRef<string[]>([]);

  const list = ui.sessions.filter(
    (s) =>
      s.type === "agent" &&
      s.state !== "drafting" &&
      (ui.sessionStates[s.id] ?? s.state) !== "done" &&
      s.archivedAt == null &&
      (s.vibeId != null || (s.projectId != null && !ui.projectById[s.projectId]?.hidden)) &&
      (!projectId || s.projectId === projectId) &&
      !(s.worktreeId && ui.worktreeById.get(s.worktreeId)?.hiddenAt) &&
      !isSupersededSession(s, ui.sessionById) &&
      (!ui.query || ui.match(sessionLabel(s))),
  );
  const rank = (s: Session) => {
    const status = sessionStatus(ui.sessionStates[s.id] ?? s.state, s.pendingApprovals, s.stateReason);
    return needsYou(status) ? 0 : status === "working" ? 1 : 2;
  };
  const ordered = recentOrder(list, rank, (s) => Date.parse(sessionActivityAt(s) ?? s.createdAt) || 0, previous.current);
  previous.current = ordered.map((s) => s.id);
  if (ordered.length === 0) return null;

  const limit = ui.query || all || count === "all" ? ordered.length : count;
  const needs = ordered.filter((s) => rank(s) === 0).length;
  const expanded = open || ui.query.length > 0;
  return (
    <section className="sb-recent" aria-label="Recent">
      <div className="sidebar-projects-heading pinned-section__heading">
        <span className="sidebar-projects-heading__gutter" aria-hidden />
        <button
          type="button"
          className="tree-row__project-expand"
          style={{ flex: 1 }}
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} Recent`}
          title="Agents by last activity, as on the phone dashboard: needs you first, then working, then the most recent"
          onClick={() => {
            localStorage.setItem("sidebar:recentOpen", open ? "0" : "1");
            setOpen(!open);
          }}
        >
          <span className="sidebar-projects-heading__icon" aria-hidden>
            <StatusBadge status={!expanded && needs ? "waiting_for_human" : "none"} size={12} surface="sidebar">
              <History size={12} />
            </StatusBadge>
          </span>
          <span className="sidebar-projects-heading__title">Recent</span>
        </button>
        <button
          type="button"
          data-recent-menu-trigger
          className="icon-btn"
          title="Recent options"
          aria-label="Recent options"
          aria-haspopup="menu"
          onClick={(e) => ui.toggleMenu({ kind: "recent", rect: e.currentTarget.getBoundingClientRect() })}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
      <Collapse open={expanded} instant={ui.query.length > 0}>
          {ordered.slice(0, limit).map((s) => (
            <RecentRow key={s.id} session={s} focused={!!projectId} />
          ))}
          {!ui.query && count !== "all" && ordered.length > count ? (
            <button type="button" className="sb-more" onClick={() => setAll((v) => !v)}>
              {all ? "Show fewer" : `Show all ${ordered.length}`}
            </button>
          ) : null}
      </Collapse>
    </section>
  );
}
