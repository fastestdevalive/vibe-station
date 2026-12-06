import { Folder } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import type { WorktreeCardModel } from "@/lib/worktreeCards";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { AgentRow, WORKTREE_CARD_ROW_CAP, openOnCardClick } from "./WorktreeCard";
import "./worktreeCard.css";

export interface ProjectCardProps {
  card: WorktreeCardModel;
  api: ApiInstance;
  onOpenProject: (card: WorktreeCardModel) => void;
  onOpenAgent: (card: WorktreeCardModel, session: Session) => void;
}

/**
 * Home-only card representing all live direct agents of a project.
 * Never collapsible, never carries a PR chip.
 */
export function ProjectCard({ card, api, onOpenProject, onOpenAgent }: ProjectCardProps) {
  const shown = card.agents.slice(0, WORKTREE_CARD_ROW_CAP);
  const hidden = card.agents.length - shown.length;
  const needsYou = card.agents.filter((a) => a.state === "waiting_for_human").length;
  // Project cards show the footer only while in Working.
  const showNeedsYou = card.bucket === "working" && needsYou > 0;
  const href = `/project/${card.project.id}`;

  return (
    <div
      className="wcard wcard--project"
      data-bucket={card.bucket}
      onClick={openOnCardClick(() => onOpenProject(card))}
    >
      <div className="wcard__head">
        <span className="wcard__ptile" aria-hidden="true">
          <Folder size={13} />
        </span>
        <a
          className="wcard__title"
          href={href}
          title={card.title}
          onClick={(e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onOpenProject(card);
          }}
        >
          {card.title}
        </a>
        <RelativeTime at={card.activityAt} className="wcard__time" />
      </div>
      <div className="wcard__path">
        <span
          className="dtag"
          title="Direct agents: run in the project's own checkout, no worktree"
        >
          project
        </span>
      </div>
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
          onClick={() => onOpenProject(card)}
        >
          {hidden} more {hidden === 1 ? "agent" : "agents"}
        </button>
      ) : null}
      {showNeedsYou ? (
        <div className="wcard__foot">
          <span className="wcard__needs">{needsYou} needs you</span>
          <span />
        </div>
      ) : null}
    </div>
  );
}
