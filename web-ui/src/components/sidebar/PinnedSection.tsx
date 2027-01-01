import { useWorkspaceStore } from "@/hooks/useStore";
import { SortableContext } from "@dnd-kit/sortable";
import { MoreHorizontal, Pin } from "lucide-react";
import { Link } from "react-router-dom";
import type { Session, Worktree } from "@/api/types";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { WorktreeDiffStatBadge } from "@/components/layout/WorktreeDiffStat";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { PlacedName } from "@/components/shared/PlacedName";
import { listPlace, placeText } from "@/lib/placeLabel";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { openingAgentOf } from "@/lib/sessionVisibility";
import { worktreePrStatus } from "@/lib/statusColor";
import { isUnread } from "@/lib/unread";
import { workingDriversDetail, worktreeRolledUpStatusDetail } from "@/lib/worktreeStatus";
import { useVibesStore } from "@/store/vibesStore";
import { AgentIcon, RenameInput, SessionMenuButton } from "./AgentRow";
import { Collapse } from "./Collapse";
import { isModifiedClick, pointRect, suppressDoubleClickNavigation, useSidebar } from "./context";
import { sidebarSortingStrategy, useRowDnd } from "./dnd";
import { checkoutPlace, isOnPath } from "./useSidebarData";
import { WorktreePermissionMark } from "./ProjectTree";

export type PinnedItem =
  | { id: string; kind: "worktree"; data: Worktree }
  | { id: string; kind: "session"; data: Session };

function PinnedAgent({ session: sess }: { session: Session }) {
  const ui = useSidebar();
  const label = sessionLabel(sess);
  const dnd = useRowDnd(`pin:${sess.id}`, { kind: "session", sessionId: sess.id, list: "sb:pinned" }, { disabled: ui.dragDisabled, label });
  const vibe = useVibesStore((s) => (sess.vibeId ? s.vibes.find((v) => v.id === sess.vibeId) : undefined));
  const proj = sess.projectId != null ? ui.projectById[sess.projectId] : undefined;
  const wt = ui.worktreeById.get(sess.worktreeId ?? "");
  const href = ui.sessionHref(sess);
  const editing = ui.rename?.kind === "session" && ui.rename.id === sess.id && ui.rename.site === "pinned";
  const where = sess.vibeId
    ? `Vibe · ${vibe?.name ?? "Vibe"}`
    : checkoutPlace(sess.dir, proj?.name ?? sess.projectId ?? "", wt ? worktreeLabel(wt) : "");
  const lives = ui.isMobile ? null : listPlace(sess, ui.sessions, { worktrees: ui.worktrees, projects: ui.projects });
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className={`tree-row tree-row--direct-session pinned-row${isUnread(sess) ? " sb-agent--unread" : ""}`}
        data-active={isOnPath(ui.pathname, href)}
        data-archived={sess.archivedAt != null ? "true" : undefined}
        style={{ position: "relative" }}
        title={`${label} · ${where}`}
        data-nav-row
        data-ren={`session:${sess.id}:pinned`}
        role="treeitem"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            ui.openAgent(sess);
          }
        }}
        onClickCapture={suppressDoubleClickNavigation}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "session", session: sess, fromPinned: true, rect: pointRect(e.clientX, e.clientY) });
        }}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          ui.startRename("session", sess.id, label, "pinned");
        }}
      >
        <Link
          to={href}
          className="wt-row__stretch-link"
          draggable={false}
          aria-label={sess.worktreeId == null && !sess.vibeId ? `Open pinned direct session ${label}` : `Open pinned session ${label}`}
          onClick={(e) => {
            if (isModifiedClick(e)) return;
            ui.closeDrawer();
            ui.focusAgent(sess);
          }}
          tabIndex={-1}
        />
        <span className="wt-leading-slot pinned-row__leading">
          <AgentIcon session={sess} />
        </span>
        <div className="pinned-row__text">
          <span className="pinned-row__line">
            {editing ? (
              <RenameInput className="pinned-row__primary pinned-row__rename-input" />
            ) : (
              <span className="pinned-row__primary" title={lives ? `${placeText(lives)} / ${label}` : undefined}>
                <PlacedName place={lives}>{label}</PlacedName>
              </span>
            )}
          </span>
          <span className="pinned-row__subhead" title={proj?.path}>
            {lives ? (proj?.name ?? where) : where}
          </span>
        </div>
        {sess.archivedAt != null ? <span className="direct-session__badge">archived</span> : null}
        {sess.worktreeId == null && !sess.vibeId ? <span className="direct-session__badge">direct</span> : null}
        <AccountBadge session={sess} api={ui.api} />
        <div className="wt-row__trail pinned-row__trail" style={{ position: "relative", zIndex: 2 }}>
          <RelativeTime className="wt-row__time" at={sessionActivityAt(sess)} />
          <SessionMenuButton session={sess} fromPinned />
        </div>
      </div>
    </div>
  );
}

function PinnedWorktree({ worktree: w, activity }: { worktree: Worktree; activity: Map<string, string> }) {
  const ui = useSidebar();
  const label = worktreeLabel(w);
  const dnd = useRowDnd(`pin:${w.id}`, { kind: "worktree", worktreeId: w.id, list: "sb:pinned" }, { disabled: ui.dragDisabled, label });
  const proj = ui.projectById[w.projectId];
  const sessions = ui.sessions.filter((s) => s.worktreeId === w.id);
  const lastId = useWorkspaceStore((s) => s.lastSessionByWorktree[w.id]);
  const agent = ui.isMobile ? undefined : openingAgentOf(sessions, lastId);
  const rollup = worktreeRolledUpStatusDetail(sessions, ui.sessionStates);
  const editing = ui.rename?.kind === "worktree" && ui.rename.id === w.id && ui.rename.site === "pinned";
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className="tree-row tree-row--worktree pinned-row"
        data-active={ui.activeWorktreeId === w.id && ui.pathname.startsWith("/worktree/")}
        style={{ position: "relative" }}
        role="button"
        tabIndex={0}
        data-nav-row
        data-ren={`worktree:${w.id}:pinned`}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            ui.selectWorktree(w.projectId, w);
          }
        }}
        onClickCapture={suppressDoubleClickNavigation}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "worktree", worktree: w, fromPinned: true, rect: pointRect(e.clientX, e.clientY) });
        }}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          ui.startRename("worktree", w.id, label, "pinned");
        }}
      >
        <Link
          to={agent ? ui.sessionHref(agent) : `/worktree/${w.id}`}
          className="wt-row__stretch-link"
          draggable={false}
          aria-label={`Open pinned worktree ${label}`}
          onClick={(e) => {
            if (isModifiedClick(e)) return;
            ui.selectWorktree(w.projectId, w);
            // Selecting already navigated: the Link must not add a second history entry.
            if (agent || location.pathname + location.search === `/worktree/${w.id}`) e.preventDefault();
          }}
          tabIndex={-1}
        />
        <span className="wt-leading-slot pinned-row__leading">
          <StatusBadge status={rollup.status} pr={worktreePrStatus(sessions, w.branch)} detail={workingDriversDetail(rollup)} size={14} surface="sidebar">
            <WorktreeIcon size={13} className="row-wt-icon row-wt-icon--pinned" />
          </StatusBadge>
        </span>
        <div className="pinned-row__text">
          <span className="pinned-row__line">
            {editing ? (
              <RenameInput className="pinned-row__primary pinned-row__rename-input" />
            ) : (
              <span className="pinned-row__primary">{label}</span>
            )}
            <WorktreePermissionMark permissionChoice={w.permissionChoice} />
          </span>
          <span className="pinned-row__subhead" title={proj?.path}>
            {proj?.name ?? w.projectId}
          </span>
        </div>
        <div className="wt-row__trail pinned-row__trail" style={{ position: "relative", zIndex: 2 }}>
          <WorktreeDiffStatBadge worktreeId={w.id} />
          <RelativeTime className="wt-row__time" at={activity.get(w.id) ?? null} />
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
              ui.toggleMenu({ kind: "worktree", worktree: w, fromPinned: true, rect: e.currentTarget.getBoundingClientRect() });
            }}
          >
            <MoreHorizontal size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}

export function PinnedSection({
  items,
  open,
  onToggle,
  activity,
}: {
  items: PinnedItem[];
  open: boolean;
  onToggle: () => void;
  activity: Map<string, string>;
}) {
  const ui = useSidebar();
  return (
    <section className="pinned-section" aria-label="Pinned">
      <div className="sidebar-projects-heading pinned-section__heading">
        <span className="sidebar-projects-heading__gutter" aria-hidden />
        <button
          type="button"
          className="tree-row__project-expand"
          style={{ flex: 1 }}
          aria-expanded={open}
          aria-label={`${open ? "Collapse" : "Expand"} Pinned`}
          onClick={onToggle}
        >
          <span className={`sidebar-projects-heading__icon pinned-section__pin${open ? "" : " pinned-section__pin--closed"}`} aria-hidden>
            <Pin size={12} />
          </span>
          <span className="sidebar-projects-heading__title">Pinned</span>
        </button>
      </div>
      <Collapse open={open} instant={ui.query.length > 0}>
        <SortableContext items={items.map((item) => `pin:${item.id}`)} strategy={sidebarSortingStrategy}>
          {items.map((item) =>
            item.kind === "session" ? (
              <PinnedAgent key={`pinned-sess-${item.id}`} session={item.data} />
            ) : (
              <PinnedWorktree key={`pinned-${item.id}`} worktree={item.data} activity={activity} />
            ),
          )}
        </SortableContext>
      </Collapse>
    </section>
  );
}
