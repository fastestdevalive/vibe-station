import { useRef, useState } from "react";
import { GitBranch } from "lucide-react";
import { PrChip } from "@/components/layout/PrChip";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { MenuItem, PopupMenu } from "@/components/sidebar/PopupMenu";
import { VibeAvatar } from "@/components/vibes/VibeAvatar";
import { formatTimeAgo } from "@/lib/timeAgo";
import type { NeedGroup } from "./model/needYou";
import type { MapAgent } from "./model/types";

interface NeedYouMenuProps {
  groups: NeedGroup[];
  onPickAgent: (agent: MapAgent) => void;
  onPickWorktree: (worktreeId: string, agentIds: string[]) => void;
}

/** "N need you": opens the list of who waits. Not drawn when nobody does. */
export function NeedYouMenu({ groups, onPickAgent, onPickWorktree }: NeedYouMenuProps) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const count = groups.reduce((n, g) => n + g.agents.length, 0);
  // The last one stopped waiting with the menu open: it must not reopen by itself later.
  if (count === 0 && rect) setRect(null);
  if (count === 0) return null;

  const words = count === 1 ? "needs you" : "need you";
  const pick = (act: () => void) => {
    setRect(null);
    buttonRef.current?.focus({ preventScroll: true });
    act();
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn--sm map-topbar__need"
        aria-haspopup="menu"
        aria-expanded={rect !== null}
        aria-label={`${count} need you`}
        title={`${count} ${words}: show the list`}
        data-map-need-trigger
        onClick={(e) => {
          // The menu hands focus back to whatever had it; a click alone does not focus a button everywhere.
          e.currentTarget.focus({ preventScroll: true });
          setRect(rect ? null : e.currentTarget.getBoundingClientRect());
        }}
      >
        <span className="map-topbar__need-dot" aria-hidden="true">
          !
        </span>
        <span>
          <b>{count}</b>
          <span className="map-topbar__label"> {words}</span>
        </span>
      </button>
      {rect ? (
        <PopupMenu
          rect={rect}
          label="Agents that need you"
          panelAttr="data-map-need-menu"
          triggerAttr="data-map-need-trigger"
          width={280}
          height={320}
          onClose={() => setRect(null)}
        >
          {groups.map((group, i) => (
            <div key={group.id} role="group" aria-label={group.title}>
              {i > 0 ? <div className="sb-menu__sep" role="separator" /> : null}
              {group.kind === "worktree" ? (
                <div className="map-need__head">
                  <MenuItem
                    icon={<GitBranch size={14} aria-hidden />}
                    onClick={() => pick(() => onPickWorktree(group.id, group.agents.map((a) => a.id)))}
                  >
                    <span className="map-need__name">{group.title}</span>
                  </MenuItem>
                  <PrChip pr={group.pr} />
                </div>
              ) : (
                <div className="map-need__label" role="presentation">
                  {group.kind === "vibe" ? <VibeAvatar vibe={group.vibe} size={14} /> : null}
                  <span className="map-need__name">{group.title}</span>
                </div>
              )}
              {group.agents.map((agent) => (
                <div key={agent.id} className="map-need__agent">
                  <MenuItem
                    icon={
                      // The dashboard's row rule: an agent row never takes the PR (it is on the heading's chip).
                      <StatusBadge status={agent.status} pr={null} size={14} surface="card">
                        <SessionHarnessIcon session={agent.session} size={14} />
                      </StatusBadge>
                    }
                    // Only a finished turn says since when; an approval asked mid-turn has no time of its own.
                    hint={agent.status === "waiting_for_human" ? formatTimeAgo(agent.session.lastTurnEndedAt) || undefined : undefined}
                    onClick={() => pick(() => onPickAgent(agent))}
                  >
                    <span className="map-need__name">{agent.name}</span>
                  </MenuItem>
                </div>
              ))}
            </div>
          ))}
        </PopupMenu>
      ) : null}
    </>
  );
}
