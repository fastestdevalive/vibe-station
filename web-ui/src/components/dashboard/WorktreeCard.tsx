import { useEffect, useId, useRef } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { ModeIcon } from "@/components/agent/ModeIcon";
import { PrChip, hasPrChip } from "@/components/layout/PrChip";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { StatusDot } from "@/components/layout/StatusDot";
import { sessionModeId } from "@/lib/modeIcon";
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
  /** Show "project / branch" (true, Home) or only "branch" (false, Overview). */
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
        <span className="wcard__word">{word}</span>
      </button>
    </li>
  );
}

/**
 * Whole-card tap target. Ignores clicks that land on (or inside) an interactive
 * child (title link, chevron, agent rows, "more", PR chip) so each keeps its own
 * action; keyboard users keep the title link, so the root needs no role.
 */
export function openOnCardClick(open: () => void) {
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
  const showPr = hasPrChip(card.pr);
  // "N needs you" shows in Working and PR created (any bucket except Needs you).
  const showNeedsYou = card.bucket !== "needs-you" && needsYou > 0;
  const wtId = card.worktree?.id ?? "";
  const href = `/worktree/${wtId}`;
  const line2 = showProject ? card.subtitle : (card.worktree?.branch ?? card.subtitle);
  const chevLabel = `${collapsed ? "Expand" : "Collapse"} worktree ${card.title}`;

  return (
    <div
      className={`wcard${collapsed ? " wcard--collapsed" : ""}`}
      data-bucket={card.bucket}
      onClick={openOnCardClick(() => onOpenWorktree(card))}
    >
      <div className="wcard__head">
        <WorktreeIcon size={14} className="wcard__icon" />
        <a
          className="wcard__title"
          href={href}
          title={line2}
          onClick={(e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onOpenWorktree(card);
          }}
        >
          {card.title}
        </a>
        {collapsed ? <StatusDot status={card.rolled} pr={card.pr} /> : null}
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
      <div className="wcard__path" title={line2}>
        <span className="wcard__path-text">{line2}</span>
        {collapsed && showNeedsYou ? (
          <span className="wcard__needs">{needsYou} needs you</span>
        ) : null}
        {collapsed && showPr ? <PrChip pr={card.pr} className="wcard__pr" /> : null}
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
          {showPr || showNeedsYou ? (
            <div className="wcard__foot">
              {showNeedsYou ? <span className="wcard__needs">{needsYou} needs you</span> : <span />}
              {showPr ? <PrChip pr={card.pr} className="wcard__pr" /> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
