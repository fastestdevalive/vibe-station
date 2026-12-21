import { useEffect, useId, useRef } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { ModeIcon } from "@/components/agent/ModeIcon";
import { ActivityBand } from "@/components/layout/ActivityBand";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { StatusDot } from "@/components/layout/StatusDot";
import { sessionModeId } from "@/lib/modeIcon";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionLabel } from "@/lib/sessionLabel";
import { toolActivityLabel } from "@/lib/toolActivityLabel";
import type { WorktreeCardModel } from "@/lib/worktreeCards";
import { sessionStatus } from "@/lib/worktreeStatus";
import { useModeIcon } from "@/store/modesStore";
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

/** Row word for a lifecycle state; a working Rich Chat agent shows its last tool instead. */
function stateWord(s: Session): string {
  switch (s.state) {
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

function rowWord(s: Session): string {
  if (s.state === "working" && s.channel === "json") {
    const act = toolActivityLabel(s.lastTool);
    if (act) return act.text;
  }
  return stateWord(s);
}

export function AgentRow({
  session,
  api,
  onClick,
}: {
  session: Session;
  api: ApiInstance;
  onClick: () => void;
}) {
  const modeIconKey = useModeIcon(sessionModeId(session), api, session.modeIcon);
  const word = rowWord(session);
  const label = sessionLabel(session);
  return (
    <li className="wcard__li">
      <button
        type="button"
        className="wcard__row"
        data-state={session.state}
        title={`${label} · ${word}`}
        onClick={onClick}
      >
        {/* Lifecycle only: the card's PR rides on the chip. */}
        <StatusDot status={sessionStatus(session.state)} pr={null} />
        <span className={`wcard__agent${session.channel !== "json" ? " wcard__agent--tty" : ""}`}>
          <ModeIcon iconKey={modeIconKey ?? undefined} channel={session.channel} size={14} />
        </span>
        <span className="wcard__label">{label}</span>
        <AccountBadge session={session} api={api} />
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
  const needsYou = card.agents.filter((a) => a.state === "waiting_for_human").length;
  // The band speaks for the main agent; `agents` carries live state.
  const mainAgent = card.agents.find((a) => a.isMain);
  // "N needs you" shows in Working and PR created (any bucket except Needs you).
  const showNeedsYou = card.bucket !== "needs-you" && needsYou > 0;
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
          <WorktreeIcon size={14} className="wcard__icon" />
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
          <span className="wcard__status">
            <StatusDot status={card.rolled} pr={card.pr} />
          </span>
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
              <span className="wcard__needs">{needsYou} needs you</span>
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
              <span className="wcard__needs">{needsYou} needs you</span>
            </div>
          ) : null}
        </div>
      ) : null}
      <ActivityBand agent={mainAgent} pr={card.pr} />
    </div>
  );
}
