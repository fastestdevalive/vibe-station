import { Folder as FolderIcon, History, MoreHorizontal } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { frameOrSwapChat } from "@/components/map/mapNavigation";
import type { BaseRef } from "@/lib/baseLayout";
import { parseBasePath } from "@/lib/baseRoutes";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { VibeAvatar } from "@/components/vibes/VibeAvatar";
import { useWorkspaceStore } from "@/hooks/useStore";
import { buildRecentEntries, type RecentEntry, type RecentKind } from "@/lib/recentEntries";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { isSupersededSession } from "@/lib/sessionVisibility";
import { recentOrder } from "@/lib/sidebarTree";
import { isUnread } from "@/lib/unread";
import { worktreePrStatus } from "@/lib/statusColor";
import { needsYou, workingDriversDetail, worktreeRolledUpStatusDetail } from "@/lib/worktreeStatus";
import { folderListKey } from "@/store/foldersStore";
import { useVibesStore } from "@/store/vibesStore";
import { SessionMenuButton } from "./AgentRow";
import { Collapse } from "./Collapse";
import { isModifiedClick, pointRect, useSidebar, type SidebarMenu } from "./context";
import { useRowDnd } from "./dnd";
import { isOnPath } from "./useSidebarData";

function RecentRow({ entry, focused }: { entry: RecentEntry; focused: boolean }) {
  const ui = useSidebar();
  const location = useLocation();
  const navigate = useNavigate();
  const { kind, lead, agents } = entry;
  const dest: BaseRef | null =
    kind === "worktree"
      ? { kind: "worktree", id: entry.ref, dir: "" }
      : kind === "folder" && entry.projectId
        ? { kind: "project", id: entry.projectId, dir: entry.ref }
        : kind === "vibe"
          ? { kind: "vibe", id: entry.ref, dir: "" }
          : null;
  const worktree = kind === "worktree" ? ui.worktreeById.get(entry.ref) : undefined;
  const folder =
    kind === "folder" ? ui.foldersByBase[folderListKey("project", entry.projectId ?? "")]?.find((f) => f.dir === entry.ref) : undefined;
  const vibe = useVibesStore((st) => (kind === "vibe" ? st.vibes.find((v) => v.id === entry.ref) : undefined));
  const project = focused ? "" : (ui.projectById[entry.projectId ?? ""]?.name ?? "");
  // A direct row is named after its thread's first agent, so it shows, opens, drags and menus that one, even while
  // a subagent is the more urgent `lead`. Other kinds' `ref` is not an agent id, so they get `lead`.
  const namedAgent = agents.find((s) => s.id === entry.ref) ?? lead;
  const label = worktree
    ? worktreeLabel(worktree)
    : kind === "folder"
      ? `/${entry.ref}`
      : kind === "vibe"
        ? (vibe?.name ?? "Vibe")
        : sessionLabel(namedAgent);
  // A focused project drops its name; only a direct agent is then "project root".
  const where =
    kind === "vibe" ? "Vibe" : project || (kind === "direct" ? "project root" : worktree && worktree.branch !== label ? worktree.branch : "");
  const item =
    kind === "worktree"
      ? { kind: "worktree" as const, worktreeId: entry.ref, list: "sb:recent" }
      : kind === "folder"
        ? { kind: "folder" as const, baseKind: "project" as const, baseId: entry.projectId ?? "", dir: entry.ref, list: "sb:recent" }
        : { kind: "session" as const, sessionId: namedAgent.id, list: "sb:recent" };
  const dnd = useRowDnd(`rec:${entry.id}`, item, { disabled: ui.dragDisabled || kind === "vibe", noDrop: true, label });
  const href = ui.sessionHref(namedAgent);
  const menu = (rect: DOMRect): SidebarMenu | null =>
    worktree
      ? { kind: "worktree", worktree, rect }
      : folder
        ? { kind: "folder", folder, rect }
        : kind === "direct"
          ? { kind: "session", session: namedAgent, rect }
          : null;
  const rollup = worktreeRolledUpStatusDetail(agents, ui.sessionStates);
  const badge = (icon: ReactNode) => (
    <StatusBadge
      // Worktree, folder and thread rows show the same rollup as the tree, Pinned and the dashboard, so one can sort
      // first (an agent waits) yet show working. A Vibe says who needs you first, as its list row and rail tile do.
      status={kind === "vibe" && entry.rank === 0 && !needsYou(rollup.status) ? "waiting_for_human" : rollup.status}
      pr={worktree ? worktreePrStatus(ui.sessions.filter((s) => s.worktreeId === worktree.id), worktree.branch) : undefined}
      detail={workingDriversDetail(rollup)}
      size={14}
      surface="sidebar"
    >
      {icon}
    </StatusBadge>
  );
  return (
    <div ref={dnd.ref} className="wt-row-wrap sb-row" {...dnd.props}>
      <div
        className={`tree-row pinned-row sb-recent__row${agents.some(isUnread) ? " sb-agent--unread" : ""}`}
        data-active={agents.some((s) => isOnPath(ui.pathname, ui.sessionHref(s)))}
        data-recent-kind={kind}
        style={{ position: "relative" }}
        title={where ? `${label} · ${where}` : label}
        data-nav-row
        role="treeitem"
        tabIndex={0}
        onContextMenu={(e) => {
          e.preventDefault();
          const next = menu(pointRect(e.clientX, e.clientY));
          if (next) ui.openMenu(next);
        }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            if (kind === "direct") {
              ui.openAgent(namedAgent);
            } else if (dest) {
              frameOrSwapChat(parseBasePath(location.pathname, location.search), dest, ui.isMobile ? undefined : namedAgent);
              ui.closeDrawer();
              ui.activateAgent(namedAgent);
              navigate(href, { replace: href === location.pathname + location.search });
            }
          }
        }}
      >
        <Link
          to={href}
          className="wt-row__stretch-link"
          draggable={false}
          tabIndex={-1}
          aria-label={`Open recent ${KIND_NAME[kind]} ${label}`}
          onClick={(e) => {
            if (isModifiedClick(e)) return;
            ui.closeDrawer();
            if (kind === "direct") {
              ui.focusAgent(namedAgent);
            } else if (dest) {
              frameOrSwapChat(parseBasePath(location.pathname, location.search), dest, ui.isMobile ? undefined : namedAgent);
              ui.activateAgent(namedAgent);
            }
          }}
        />
        <span className="wt-leading-slot pinned-row__leading">
          {kind === "direct" ? (
            badge(<SessionHarnessIcon session={namedAgent} size={14} />)
          ) : kind === "worktree" ? (
            badge(<WorktreeIcon size={13} className="row-wt-icon row-wt-icon--tree" />)
          ) : kind === "folder" ? (
            badge(<FolderIcon size={13} aria-hidden />)
          ) : (
            badge(<VibeAvatar vibe={vibe ?? { name: label, icon: "" }} size={14} disc />)
          )}
        </span>
        <div className="pinned-row__text">
          <span className="pinned-row__line">
            <span className="pinned-row__primary">{label}</span>
          </span>
          <span className="pinned-row__subhead">{where}</span>
        </div>
        <div className="wt-row__trail pinned-row__trail" style={{ position: "relative", zIndex: 2 }}>
          <RelativeTime className="wt-row__time" at={new Date(entry.at).toISOString()} />
          {kind === "direct" ? <SessionMenuButton session={namedAgent} /> : null}
          {worktree || folder ? (
            <button
              type="button"
              data-wt-menu-trigger
              className="icon-btn wt-menu-trigger tree-row__action"
              aria-label={`${worktree ? "Worktree" : "Folder"} actions for ${label}`}
              aria-haspopup="menu"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                ui.toggleMenu(menu(e.currentTarget.getBoundingClientRect())!);
              }}
            >
              <MoreHorizontal size={16} />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const KIND_NAME: Record<RecentKind, string> = { worktree: "worktree", folder: "folder", direct: "agent", vibe: "Vibe" };

/** What the phone app's Home lists, by last activity: needs you first, then working, then the most recent. */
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
      (!ui.query ||
        ui.match(sessionLabel(s)) ||
        ui.match(s.worktreeId ? ui.worktreeById.get(s.worktreeId)?.branch : s.dir)),
  );
  const entries = buildRecentEntries({
    agents: list,
    sessionStates: ui.sessionStates,
    parentOf: ui.parentOf,
    worktreeProject: (id) => ui.worktreeById.get(id)?.projectId ?? null,
  });
  const ordered = recentOrder(entries, (e) => e.rank, (e) => e.at, previous.current);
  previous.current = ordered.map((e) => e.id);
  if (ordered.length === 0) return null;

  const limit = ui.query || all || count === "all" ? ordered.length : count;
  const needs = ordered.filter((e) => e.rank === 0).length;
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
          title="Worktrees, folders, direct agents and Vibes, as on the phone dashboard: needs you first, then working, then the most recent"
          onClick={() => {
            localStorage.setItem("sidebar:recentOpen", open ? "0" : "1");
            // Reopened, the list is always the short one again.
            setAll(false);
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
          {ordered.slice(0, limit).map((e) => (
            <RecentRow key={e.id} entry={e} focused={!!projectId} />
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
