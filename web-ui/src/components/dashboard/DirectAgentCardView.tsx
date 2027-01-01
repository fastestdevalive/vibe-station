import type { ReactNode } from "react";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { ActivityBand, agentActivity, approvalText, type BandApproval } from "@/components/layout/ActivityBand";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { DoneTag, StatusBadge } from "@/components/layout/StatusBadge";
import { formatFullTimestamp } from "@/lib/timeAgo";
import { sessionLabel } from "@/lib/sessionLabel";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionStatus } from "@/lib/worktreeStatus";
import "@/components/layout/AgentCard.css";

/**
 * Dashboard card of one direct agent (no worktree). Line one: harness icon
 * (carrying the status badge) + name, then on the right the "direct" tag, "done"
 * tag, account initials and time. Line two: the project, omitted where the page already names it. Then
 * the activity band. Never a chevron or a PR chip.
 *
 * Plain data in, no store access. The card is an `<article>`, not an `<a>`: the
 * name is a stretched link (`.acard__name::after`).
 */
export interface DirectAgentCardViewProps {
  /** The agent, carrying its LIVE state in `state`. */
  session: Session;
  /** Project name for line two; omit on the project's own dashboard. */
  projectLabel?: string | null;
  /** The session's account mark (`AccountBadge`); renders nothing for a one-account CLI. */
  accountMark?: ReactNode;
  /** Set while the agent waits on a permission prompt (`useApprovalPreview`). */
  approval?: BandApproval | null;
  href: string;
  onClick: () => void;
}

export function DirectAgentCardView({ session, projectLabel, accountMark, approval, href, onClick }: DirectAgentCardViewProps) {
  const status = sessionStatus(session.state, session.pendingApprovals, session.stateReason);
  const statusText = status.replace(/_/g, " ");
  const label = sessionLabel(session);
  const activity = agentActivity(session);
  const bandSummary = approval ? approvalText(approval) : activity?.text ?? null;
  const activityAt = sessionActivityAt(session);

  // The stretched ::after covers the card, so the tooltips of the icon, path,
  // activity and time never receive hover; fold them into the name link's title.
  const fullTime = activityAt ? formatFullTimestamp(activityAt) : "";
  const nameTitle =
    `${label} · ${statusText}` +
    (projectLabel ? ` — ${projectLabel}` : "") +
    (bandSummary ? ` — ${bandSummary}` : "") +
    (fullTime ? ` · Last activity ${fullTime}` : "");

  return (
    <article className="acard acard--direct" data-agent-row={session.id}>
      <div className="acard__head">
        <div className="acard__l1">
          <span className="acard__agent" data-agent-icon data-status={statusText}>
            <StatusBadge status={status} size={14} surface="card">
              <SessionHarnessIcon session={session} />
            </StatusBadge>
          </span>
          <a
            className="acard__name"
            data-agent-name
            title={nameTitle}
            href={href}
            onClick={(e) => {
              // Plain left-click only; modified clicks keep the browser's open-in-new-tab.
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              onClick();
            }}
          >
            {label}
          </a>
          <span className="acard__trail">
            <span className="dtag" title="Direct agent: runs in the project's own checkout, no worktree">
              direct
            </span>
            {status === "done" ? <DoneTag /> : null}
            {accountMark}
            <RelativeTime at={activityAt} className="acard__time" />
          </span>
        </div>
        {projectLabel ? (
          <div className="acard__path acard__path--direct" title={projectLabel}>
            <span className="acard__project">{projectLabel}</span>
          </div>
        ) : null}
      </div>
      <ActivityBand agent={session} approval={approval} />
    </article>
  );
}
