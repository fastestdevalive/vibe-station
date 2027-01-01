import { useEffect, useId, useRef } from "react";
import { ChevronDown, ChevronRight, Shield } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session, SessionState } from "@/api/types";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { ActivityBand } from "@/components/layout/ActivityBand";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { DoneTag, StatusBadge } from "@/components/layout/StatusBadge";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionLabel } from "@/lib/sessionLabel";
import { toolActivityLabel } from "@/lib/toolActivityLabel";
import type { WorktreeCardModel } from "@/lib/worktreeCards";
import { sessionNeedsYou, sessionStatus } from "@/lib/worktreeStatus";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useApprovalPreview } from "@/components/permissions/useSessionPermissions";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import "./worktreeCard.css";

/** Agent rows shown before the "N more agents" row. */
export const WORKTREE_CARD_ROW_CAP = 3;

export interface WorktreeCardProps {
  card: WorktreeCardModel;
  api: ApiInstance;
  /** Title link: open the worktree. */
  onOpenWorktree: (card: WorktreeCardModel) => void;
  /** Row button: open that agent's tab. */
  onOpenAgent: (card: WorktreeCardModel, session: Session) => void;
  collapsed?: boolean;
  showChevron?: boolean;
  chevronDisabled?: boolean;
  /** Tooltip for a disabled chevron (set only when the cause is being offline). */
  chevronDisabledTitle?: string;
  onToggleCollapsed?: (worktreeId: string) => void;
  /** Show the project on line two (true, Home) or no subtitle (false, Overview). */
  showProject?: boolean;
}

/** Row tooltip word for a lifecycle state; a working Rich Chat agent shows its last tool instead. */
function stateWord(state: SessionState): string {
  switch (state) {
    case "waiting_for_human":
      return "Needs you";
    case "idle":
      return "Idle";
    case "not_started":
      return "Starting";
    case "done":
      return "Done";
    case "exited":
      return "Exited";
    case "working":
      return "Working";
    default:
      return "";
  }
}

function rowWord(
  s: Session,
  liveState: SessionState,
  needsApproval: boolean,
  approvalPreview: string | null,
): string {
  if (needsApproval) {
    return approvalPreview ? `Needs approval · ${approvalPreview}` : "Needs approval";
  }
  if (liveState === "working" && s.channel === "json") {
    const act = toolActivityLabel(s.lastTool);
    if (act) return act.text;
  }
  return stateWord(liveState);
}

/**
 * The card's band, for its main agent: approval-aware, so a main agent waiting
 * on a permission prompt shows "Needs approval" there instead of its last tool.
 */
function MainAgentBand({ agent, api, pr }: { agent: Session; api: ApiInstance; pr: WorktreeCardModel["pr"] }) {
  const { needsApproval, preview } = useApprovalPreview(api, agent);
  return <ActivityBand agent={agent} pr={pr} approval={needsApproval ? { preview } : null} />;
}

export function AgentRow({
  session,
  api,
  onClick,
  where,
}: {
  session: Session;
  api: ApiInstance;
  onClick: () => void;
  /** Where the agent runs, or who started it; drawn after the name. */
  where?: string;
}) {
  const liveState = useWorkspaceStore((st) => st.sessionStates[session.id]) ?? session.state;
  const { needsApproval, preview: approvalPreview } = useApprovalPreview(api, session);
  const word = rowWord(session, liveState, needsApproval, approvalPreview);
  const label = sessionLabel(session);
  const status = sessionStatus(liveState, session.pendingApprovals, session.stateReason);
  return (
    <li className="wcard__li">
      <button
        type="button"
        className="wcard__row"
        data-agent-row={session.id}
        data-state={liveState}
        data-needs-approval={needsApproval || undefined}
        title={`${label} · ${word}`}
        onClick={onClick}
      >
        {/* Lifecycle only: the card's PR rides on the chip. */}
        <span className="wcard__agent" data-agent-icon>
          <StatusBadge status={status} size={14} surface="card">
            <SessionHarnessIcon session={session} />
          </StatusBadge>
        </span>
        <span className="wcard__label" data-agent-name>{label}</span>
        {where ? <span className="wcard__where">{where}</span> : null}
        {status === "done" ? <DoneTag /> : null}
        <AccountBadge session={session} api={api} />
        {needsApproval ? (
          <Shield size={12} className="wcard__appr" aria-label="Needs approval" />
        ) : null}
        <RelativeTime at={sessionActivityAt(session)} className="wcard__time" />
      </button>
    </li>
  );
}

/**
 * Whole-card tap target. Ignores clicks that land on (or inside) an interactive
 * child (title link, chevron, agent rows, "more", PR chip) so each keeps its own
 * action; keyboard users keep the title link, so the root needs no role.
 */
function openOnCardClick(open: () => void) {
  return (e: React.MouseEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.button !== 0) return;
    // A modified click keeps its browser meaning (new tab/window, selection);
    // the title link is the one carrier of that semantic.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest("a, button, [role='link'], input, select, textarea")) return;
    if (window.getSelection()?.toString()) return;
    open();
  };
}

/**
 * One Worktree card. The root is a plain `div`: a title link, optional sibling
 * chevron button, and one `button` per agent row are siblings, so no
 * interactive element nests in another.
 */
export function WorktreeCard({
  card,
  api,
  onOpenWorktree,
  onOpenAgent,
  collapsed = false,
  showChevron = false,
  chevronDisabled = false,
  chevronDisabledTitle,
  onToggleCollapsed,
  showProject = true,
}: WorktreeCardProps) {
  const rowsId = useId();
  const chevRef = useRef<HTMLButtonElement>(null);
  const focusInsideRef = useRef(false);
  const prevCollapsedRef = useRef(collapsed);

  useEffect(() => {
    if (!prevCollapsedRef.current && collapsed && focusInsideRef.current) {
      focusInsideRef.current = false;
      chevRef.current?.focus();
    }
    prevCollapsedRef.current = collapsed;
  }, [collapsed]);

  const shown = card.agents.slice(0, WORKTREE_CARD_ROW_CAP);
  const hidden = card.agents.length - shown.length;
  const needsYou = card.agents.filter((a) => sessionNeedsYou(a)).length;
  // The band speaks for the main agent; `agents` carries live state.
  const mainAgent = card.agents.find((a) => a.isMain);
  // "N needs you" shows in Working and PR created (any bucket except Needs you).
  const showNeedsYou = card.bucket !== "needs-you" && needsYou > 0;
  const needsYouText = `${needsYou} ${needsYou === 1 ? "needs" : "need"} you`;
  const wtId = card.worktree?.id ?? "";
  const href = `/worktree/${wtId}`;
  // The branch is never drawn in the card; it stays reachable in the title's tooltip.
  const tooltip = card.worktree ? `${card.project.name} / ${card.worktree.branch}` : card.subtitle;
  const showLine2 = showProject || (collapsed && showNeedsYou);
  const chevLabel = `${collapsed ? "Expand" : "Collapse"} worktree ${card.title}`;

  return (
    <div
      className={`wcard${collapsed ? " wcard--collapsed" : ""}`}
      data-bucket={card.bucket}
      onClick={openOnCardClick(() => onOpenWorktree(card))}
    >
      <div className="wcard__head">
        <div className="wcard__l1">
          <span className="wcard__icon">
            <StatusBadge status={card.rolled} pr={card.pr} size={14} surface="card">
              <WorktreeIcon size={14} />
            </StatusBadge>
          </span>
          <a
            className="wcard__title"
            href={href}
            title={tooltip}
            onClick={(e) => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              onOpenWorktree(card);
            }}
          >
            {card.title}
          </a>
          {card.rolled === "done" ? <DoneTag /> : null}
          <RelativeTime at={card.activityAt} className="wcard__time" />
          {showChevron && wtId ? (
            <button
              ref={chevRef}
              type="button"
              className="wcard__chev"
              aria-expanded={!collapsed}
              aria-controls={rowsId}
              aria-label={chevLabel}
              title={chevronDisabled && chevronDisabledTitle ? chevronDisabledTitle : chevLabel}
              disabled={chevronDisabled}
              onClick={() => onToggleCollapsed?.(wtId)}
            >
              {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            </button>
          ) : null}
        </div>
        {showLine2 ? (
          <div className="wcard__path">
            {showProject ? <span className="wcard__path-text">{card.subtitle}</span> : null}
            {collapsed && showNeedsYou ? (
              <span className="wcard__needs">{needsYouText}</span>
            ) : null}
          </div>
        ) : null}
      </div>
      {!collapsed ? (
        <div
          id={rowsId}
          onFocusCapture={() => {
            focusInsideRef.current = true;
          }}
          onBlurCapture={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              focusInsideRef.current = false;
            }
          }}
        >
          <ul className="wcard__rows">
            {shown.map((s) => (
              <AgentRow
                key={s.id}
                session={s}
                api={api}
                onClick={() => onOpenAgent(card, s)}
              />
            ))}
          </ul>
          {hidden > 0 ? (
            <button
              type="button"
              className="wcard__more"
              onClick={() => onOpenWorktree(card)}
            >
              {hidden} more {hidden === 1 ? "agent" : "agents"}
            </button>
          ) : null}
          {showNeedsYou ? (
            <div className="wcard__foot">
              <span className="wcard__needs">{needsYouText}</span>
            </div>
          ) : null}
        </div>
      ) : null}
      {mainAgent ? (
        <MainAgentBand agent={mainAgent} api={api} pr={card.pr} />
      ) : (
        <ActivityBand agent={mainAgent} pr={card.pr} />
      )}
    </div>
  );
}
