import { SortableContext } from "@dnd-kit/sortable";
import { Bot, Eye, EyeOff, Link2, MoreHorizontal } from "lucide-react";
import { useMemo } from "react";
import { Link, useLocation } from "react-router-dom";
import type { Session } from "@/api/types";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { DoneTag, StatusBadge } from "@/components/layout/StatusBadge";
import { hideTab, unhideTab } from "@/lib/baseLayout";
import { baseOfSession, parseBasePath } from "@/lib/baseRoutes";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { draftLabel, sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { nestAgents, placeKey } from "@/lib/sidebarTree";
import { useSessionStatus } from "@/lib/statusBadge";
import { isUnread } from "@/lib/unread";
import { useBaseLayoutStore, useBaseView } from "@/store/baseLayoutStore";
import { useVibesStore } from "@/store/vibesStore";
import { isModifiedClick, pointRect, suppressDoubleClickNavigation, useSidebar } from "./context";
import { sidebarSortingStrategy, useRowDnd } from "./dnd";
import { isOnPath, sessionPath } from "./useSidebarData";

/** The inline rename input, at whichever row site started it. */
export function RenameInput({ className }: { className: string }) {
  const ui = useSidebar();
  return (
    <input
      ref={ui.renameRef}
      className={className}
      aria-label="Rename"
      value={ui.renameValue}
      autoFocus
      maxLength={60}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onChange={(e) => ui.setRenameValue(e.target.value)}
      onBlur={ui.commitRename}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          ui.commitRename();
        }
        if (e.key === "Escape") {
          e.preventDefault();
          ui.cancelRename();
        }
      }}
    />
  );
}

export function SessionMenuButton({ session, spaceId, fromPinned }: { session: Session; spaceId?: string; fromPinned?: boolean }) {
  const ui = useSidebar();
  const label = sessionLabel(session);
  return (
    <button
      type="button"
      data-sess-menu-trigger
      className="icon-btn wt-menu-trigger tree-row__action"
      aria-label={`Session actions for ${label}`}
      aria-haspopup="menu"
      aria-expanded={ui.menu?.kind === "session" && ui.menu.session.id === session.id}
      title="Session menu"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        ui.toggleMenu({ kind: "session", session, spaceId, fromPinned, rect: e.currentTarget.getBoundingClientRect() });
      }}
    >
      <MoreHorizontal size={16} />
    </button>
  );
}

export function AgentIcon({ session }: { session: Session }) {
  const { status, pr } = useSessionStatus(session);
  return (
    <span className="direct-session__icon">
      <StatusBadge status={status} pr={pr} size={14} surface="sidebar">
        <SessionHarnessIcon session={session} size={14} />
      </StatusBadge>
    </span>
  );
}

/** Where a parent in another place lives, as short as tells them apart. */
function useParentHint(session: Session): { text: string; title: string } | null {
  const ui = useSidebar();
  const vibes = useVibesStore((s) => s.vibes);
  const parent = ui.sessionById.get(ui.parentOf(session) ?? "");
  if (!parent) return null;
  const local = placeKey(parent) === placeKey(session);
  if (parent.vibeId) {
    const vibe = vibes.find((v) => v.id === parent.vibeId)?.name ?? "Vibe";
    return { text: `→ chat · ${vibe}`, title: `reports to ${sessionLabel(parent)} (${vibe})` };
  }
  if (local) return { text: "", title: `subagent of ${sessionLabel(parent)}` };
  const wt = ui.worktreeById.get(parent.worktreeId ?? "");
  const loc =
    parent.projectId !== session.projectId
      ? (ui.projectById[parent.projectId ?? ""]?.name ?? "")
      : parent.worktreeId !== session.worktreeId
        ? wt
          ? worktreeLabel(wt)
          : "project root"
        : parent.dir
          ? `/${parent.dir}`
          : "root";
  return { text: `→ ${sessionLabel(parent)} · ${loc}`, title: `reports to ${sessionLabel(parent)} (${loc})` };
}

/** The eye: hide or show this agent's tab, only for agents of the place on screen. */
function useTabEye(session: Session): { hidden: boolean; toggle: () => void } | null {
  const ui = useSidebar();
  const { pathname, search } = useLocation();
  const ref = useMemo(() => parseBasePath(pathname, search), [pathname, search]);
  const view = useBaseView(ref);
  const own = baseOfSession(session);
  if (ui.isMobile || !ref || !view || !own) return null;
  if (own.kind !== ref.kind || own.id !== ref.id || own.dir !== ref.dir) return null;
  const tabId = `agent:${session.id}`;
  const tab = view.tabs[tabId] as { hidden?: boolean } | undefined;
  if (!tab) return null;
  const hidden = !!tab.hidden;
  return { hidden, toggle: () => useBaseLayoutStore.getState().applyOp(ref, hidden ? unhideTab(tabId) : hideTab(tabId)) };
}

interface AgentRowProps {
  session: Session;
  variant: "direct" | "worktree" | "folder";
  depth?: number;
  cont?: boolean[];
  last?: boolean;
}

export function AgentRow({ session: sess, variant, depth = 0, cont = [], last = true }: AgentRowProps) {
  const ui = useSidebar();
  const label = sessionLabel(sess);
  const dnd = useRowDnd(`tree:${sess.id}`, { kind: "session", sessionId: sess.id, list: "sb:agents" }, { disabled: ui.dragDisabled, label });
  const eye = useTabEye(sess);
  const parent = useParentHint(sess);
  const done = (ui.sessionStates[sess.id] ?? sess.state) === "done";
  const away = ui.sessions.filter(
    (s) => s.type === "agent" && !s.supersededBy && ui.parentOf(s) === sess.id && placeKey(s) !== placeKey(sess),
  ).length;
  const active =
    sess.worktreeId == null
      ? isOnPath(ui.pathname, sessionPath(sess))
      : ui.pathname.startsWith("/worktree") && ui.activeWorktreeId === sess.worktreeId && ui.activeSessionId === sess.id;
  const editing = ui.rename?.kind === "session" && ui.rename.id === sess.id && ui.rename.site === "tree";
  const rowClass = `tree-row ${variant === "direct" ? "tree-row--direct-session" : "tree-row--worktree-session"} sb-agent${done ? " sb-agent--done" : ""}${isUnread(sess) ? " sb-agent--unread" : ""}${eye?.hidden ? " sb-agent--hidden" : ""}`;

  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className={rowClass}
        data-active={active}
        data-archived={sess.archivedAt != null ? "true" : undefined}
        style={{ position: "relative" }}
        title={[label, parent?.title].filter(Boolean).join(" · ")}
        data-nav-row
        data-ren={`session:${sess.id}`}
        role="treeitem"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            ui.openAgent(sess);
          }
        }}
        onClickCapture={suppressDoubleClickNavigation}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "session", session: sess, rect: pointRect(e.clientX, e.clientY) });
        }}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          ui.startRename("session", sess.id, label, "tree");
        }}
      >
        <Link
          to={ui.sessionHref(sess)}
          className="wt-row__stretch-link"
          draggable={false}
          aria-label={sess.worktreeId == null ? `Open direct session ${label}` : `Open session ${label}`}
          tabIndex={-1}
          onClick={(e) => {
            if (isModifiedClick(e)) return;
            ui.closeDrawer();
            ui.focusAgent(sess);
          }}
        />
        {depth > 0 ? (
          <span className="sb-guides" aria-hidden>
            {cont.map((on, i) => (
              <span key={i} className={on ? "sb-guide sb-guide--line" : "sb-guide"} />
            ))}
            <span className={`sb-guide sb-guide--elbow${last ? " sb-guide--last" : ""}`} />
          </span>
        ) : null}
        <AgentIcon session={sess} />
        {editing ? (
          <RenameInput className="direct-session__label direct-session__rename-input" />
        ) : (
          <span className="direct-session__label">{label}</span>
        )}
        {done ? <DoneTag /> : null}
        {parent?.text ? <span className="sb-parent">{parent.text}</span> : null}
        {sess.archivedAt != null ? <span className="direct-session__badge">archived</span> : null}
        <AccountBadge session={sess} api={ui.api} />
        {away > 0 ? (
          <span className="sb-kids" title={`${away} agent${away > 1 ? "s" : ""} report here`}>
            <Link2 size={11} aria-hidden />
            {away}
          </span>
        ) : null}
        <div className="wt-row__trail" style={{ position: "relative", zIndex: 2 }}>
          {eye ? (
            <button
              type="button"
              className={`icon-btn sb-eye${eye.hidden ? " sb-eye--off" : ""}`}
              title={eye.hidden ? "Hidden, still running. Show its tab again (clicking the row does too)" : "Hide its tab (keeps running)"}
              aria-label={`${eye.hidden ? "Show" : "Hide"} ${label}`}
              aria-pressed={!eye.hidden}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                eye.toggle();
              }}
            >
              {eye.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          ) : null}
          <RelativeTime className="wt-row__time" at={sessionActivityAt(sess)} />
          <SessionMenuButton session={sess} />
        </div>
      </div>
    </div>
  );
}

/** A draft agent in the tree (no session to open yet beyond its composer). */
export function DraftRow({ session: sess, list, variant }: { session: Session; list: string; variant: "direct" | "worktree" }) {
  const ui = useSidebar();
  const label = sess.name?.trim() || draftLabel(sess.draftPrompt);
  const dnd = useRowDnd(`tree:${sess.id}`, { kind: "session", sessionId: sess.id, list }, { disabled: ui.dragDisabled, label });
  const href = ui.sessionHref(sess);
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className={`tree-row ${variant === "direct" ? "tree-row--direct-session" : "tree-row--worktree"} draft-row`}
        data-active={isOnPath(ui.pathname, href)}
        style={{ position: "relative" }}
        title={label}
      >
        <Link to={href} className="wt-row__stretch-link" draggable={false} tabIndex={-1} onClick={ui.closeDrawer} />
        <div className="wt-row__expand">
          <span className="wt-leading-slot">
            <Bot size={10} aria-hidden />
          </span>
          <span className="wt-row__label draft-row__label">{label}</span>
        </div>
        <div className="wt-row__trail draft-row__trail">
          <span className="draft-chip">Draft</span>
          <button
            type="button"
            className="draft-row__discard icon-btn tree-row__action"
            title="Discard draft"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              ui.discardDraft(sess);
            }}
          >
            ×
          </button>
        </div>
      </div>
    </div>
  );
}

/** One place's agents, subagents nested under their parent. */
export function AgentList({ sessions, variant }: { sessions: Session[]; variant: AgentRowProps["variant"] }) {
  const ui = useSidebar();
  const shown = ui.hideDone ? sessions.filter((s) => (ui.sessionStates[s.id] ?? s.state) !== "done") : sessions;
  const nested = nestAgents(shown, ui.parentOf);
  return (
    <SortableContext items={nested.map((n) => `tree:${n.session.id}`)} strategy={sidebarSortingStrategy}>
      {nested.map((n) =>
        n.session.state === "drafting" ? (
          <DraftRow key={n.session.id} session={n.session} list="sb:agents" variant="direct" />
        ) : (
          <AgentRow key={n.session.id} session={n.session} variant={variant} depth={n.depth} cont={n.cont} last={n.last} />
        ),
      )}
    </SortableContext>
  );
}
