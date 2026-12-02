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
import "./worktreeCard.css";

/** Agent rows shown before the "N more agents" row. */
export const WORKTREE_CARD_ROW_CAP = 3;

export interface WorktreeCardProps {
  card: WorktreeCardModel;
  api: ApiInstance;
  /** Title link: open the worktree (or the direct agent). */
  onOpenWorktree: (card: WorktreeCardModel) => void;
  /** Row button: open that agent's tab. */
  onOpenAgent: (card: WorktreeCardModel, session: Session) => void;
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

function AgentRow({
  card,
  session,
  api,
  onOpenAgent,
}: {
  card: WorktreeCardModel;
  session: Session;
  api: ApiInstance;
  onOpenAgent: WorktreeCardProps["onOpenAgent"];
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
        onClick={() => onOpenAgent(card, session)}
      >
        {/* Lifecycle only: the card's PR rides on the footer chip. */}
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
 * One Worktrees-view card. The root is a plain `div`: a title link and one
 * `button` per agent row are siblings, so no interactive element nests in
 * another. Colour and bucket come from the model (`worktreeCards.ts`); this
 * component only draws it.
 */
export function WorktreeCard({ card, api, onOpenWorktree, onOpenAgent }: WorktreeCardProps) {
  const direct = card.kind === "direct";
  const shown = card.agents.slice(0, WORKTREE_CARD_ROW_CAP);
  const hidden = card.agents.length - shown.length;
  const needsYou = card.agents.filter((a) => a.state === "waiting_for_human").length;
  const showPr = !direct && hasPrChip(card.pr);
  // A card in Working still tells you an agent in it is waiting on you.
  const showNeedsYou = card.bucket === "working" && needsYou > 0;
  const href = direct
    ? card.agents[0]?.projectId
      ? `/project/${card.agents[0].projectId}/${card.agents[0].id}`
      : `/session/${card.agents[0]?.id ?? ""}`
    : `/worktree/${card.worktree?.id ?? ""}`;

  return (
    <div className={`wcard${direct ? " wcard--direct" : ""}`} data-bucket={card.bucket}>
      <div className="wcard__head">
        <a
          className="wcard__title"
          href={href}
          title={card.subtitle}
          onClick={(e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onOpenWorktree(card);
          }}
        >
          {card.title}
        </a>
        {direct ? (
          <span className="dtag" title="Direct agent: runs in the project's own checkout, no worktree">
            direct
          </span>
        ) : null}
        <RelativeTime at={card.activityAt} className="wcard__time" />
      </div>
      <div className="wcard__path" title={card.subtitle}>
        {card.subtitle}
      </div>
      <ul className="wcard__rows">
        {shown.map((s) => (
          <AgentRow key={s.id} card={card} session={s} api={api} onOpenAgent={onOpenAgent} />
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
          {showPr ? <PrChip pr={card.pr} /> : null}
        </div>
      ) : null}
    </div>
  );
}
