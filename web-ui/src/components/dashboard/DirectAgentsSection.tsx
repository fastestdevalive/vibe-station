import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronRight, Folder } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { AgentRow, WORKTREE_CARD_ROW_CAP } from "@/components/dashboard/WorktreeCard";
import { StatusDot } from "@/components/layout/StatusDot";
import { useDashboardLayout } from "@/hooks/useDashboardLayout";
import { useHoverFrozenOrder } from "@/hooks/useHoverFrozenOrder";
import { useWorkspaceStore } from "@/hooks/useStore";
import { directAgentsOf } from "@/lib/worktreeCards";
import { worktreeRolledUpStatus, type WorktreeRolledUpStatus } from "@/lib/worktreeStatus";
import "./worktreeCard.css";

const COLS2_MAX_PX = 960;
const COLS1_MAX_PX = 520;

function rolledWord(status: WorktreeRolledUpStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "waiting_for_human":
      return "Needs you";
    case "idle":
      return "Idle";
    default:
      return "Finished";
  }
}

export interface DirectAgentsSectionProps {
  api: ApiInstance;
  projectId: string;
  sessions: Session[];
  headerRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * Collapsible "Direct agents" section on the Project Overview.
 * Open/closed state is one global server setting (`directAgentsOpen`, default open).
 * Absent when the project has no live direct agents.
 */
export function DirectAgentsSection({
  api,
  projectId,
  sessions,
  headerRef,
}: DirectAgentsSectionProps) {
  const bodyId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const [cols, setCols] = useState<1 | 2 | 3>(3);
  const [showAll, setShowAll] = useState(false);

  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const { status, hasDoc, disabled, offline, directAgentsOpen, setDirectAgentsOpen } = useDashboardLayout();

  const agents = useMemo(
    () => directAgentsOf(sessions, sessionStates, projectId),
    [sessions, sessionStates, projectId],
  );

  const agentIds = useMemo(() => agents.map((a) => a.id), [agents]);
  const { order, hoverProps } = useHoverFrozenOrder(agentIds);
  const orderedAgents = useMemo(() => {
    const byId = new Map(agents.map((a) => [a.id, a]));
    return order.map((id) => byId.get(id)).filter((a): a is Session => a != null);
  }, [agents, order]);

  useEffect(() => {
    const el = sectionRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setCols(w < COLS1_MAX_PX ? 1 : w < COLS2_MAX_PX ? 2 : 3);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [agents.length]);

  if (agents.length === 0) return null;

  // Never render a transient closed state while loading or when unsupported.
  const open = status === "unsupported" ? true : hasDoc ? directAgentsOpen : true;
  // Unsupported / loading: open and not collapsible, but the header stays focusable
  // (the "needs you elsewhere" jump focuses it).
  const collapsible = status !== "unsupported" && hasDoc;

  const rolled = worktreeRolledUpStatus(agents, sessionStates);
  const needsYouCount = agents.filter(
    (s) => (sessionStates[s.id] ?? s.state) === "waiting_for_human",
  ).length;

  const visible = showAll ? orderedAgents : orderedAgents.slice(0, WORKTREE_CARD_ROW_CAP);
  const hidden = orderedAgents.length - visible.length;

  return (
    <section
      ref={sectionRef}
      className={`dsec${cols === 1 ? " dsec--cols1" : cols === 2 ? " dsec--cols2" : ""}`}
      aria-label="Direct agents"
    >
      <button
        ref={headerRef}
        type="button"
        className="dsec__head"
        {...(collapsible
          ? {
              "aria-expanded": open,
              "aria-controls": bodyId,
              // aria-disabled, not disabled: the "needs you elsewhere" jump must
              // still be able to focus the header while offline; onClick no-ops.
              "aria-disabled": disabled || undefined,
              title: offline
                ? "Offline"
                : open
                  ? "Collapse direct agents"
                  : "Expand direct agents",
            }
          : { "aria-disabled": true })}
        data-needs-you-elsewhere={needsYouCount > 0 ? "true" : undefined}
        onClick={() => {
          if (collapsible && !disabled) setDirectAgentsOpen(!open);
        }}
      >
        {collapsible ? (
          <span className="dsec__chev" aria-hidden="true">
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        ) : null}
        <span className="wcard__ptile" aria-hidden="true">
          <Folder size={13} />
        </span>
        <span className="dsec__title">Direct agents</span>
        <span className="dsec__count">{agents.length}</span>
        <span className="dsec__cap">project checkout</span>
        <span className="dsec__sep" aria-hidden="true">·</span>
        <span className="dsec__status">
          <StatusDot status={rolled} pr={null} />
          <span className="dsec__word">{rolledWord(rolled)}</span>
        </span>
        {needsYouCount > 0 ? (
          <span className="wcard__needs dsec__needs">{needsYouCount} needs you</span>
        ) : null}
      </button>

      {open ? (
        <div id={bodyId} className="dsec__body" {...hoverProps}>
          <ul className="dsec__grid">
            {visible.map((s) => (
              <AgentRow
                key={s.id}
                session={s}
                api={api}
                onClick={() => useWorkspaceStore.getState().setActiveSession(s.id)}
              />
            ))}
          </ul>
          {hidden > 0 ? (
            <button
              type="button"
              className="wcard__more dsec__more"
              onClick={() => setShowAll(true)}
            >
              {hidden} more {hidden === 1 ? "agent" : "agents"}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
