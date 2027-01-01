import { memo } from "react";
import type { PrStatus } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { badgeFor } from "@/lib/statusBadge";
import type { MapAgent } from "../model/types";

interface MapStopProps {
  agent: MapAgent;
  /** Where it stands and whom it reports to, said in its accessible name. */
  placeName?: string;
  leadName?: string;
  pr: PrStatus | null;
  x: number;
  y: number;
  nw: number;
  selected: boolean;
  finished: boolean;
  outside: boolean;
  side: boolean;
  isChat?: boolean;
  vibeColor?: string;
  dimmed?: boolean;
  /** Its name stands on the main plate, or in a folder box: it takes that ground, not the canvas's. */
  onPlate?: boolean;
  inFold?: boolean;
  onSelect: (agent: MapAgent) => void;
}

/** The scene is rebuilt on any change, every agent anew: a stop redraws only when something it shows changed. */
function sameStop(a: MapStopProps, b: MapStopProps): boolean {
  return (Object.keys(b) as (keyof MapStopProps)[]).every((key) => {
    if (key !== "agent") return a[key] === b[key];
    const x = a.agent;
    const y = b.agent;
    return (
      x.session === y.session &&
      x.name === y.name &&
      x.status === y.status &&
      x.needsYou === y.needsYou &&
      x.doneMeta === y.doneMeta &&
      x.placeId === y.placeId &&
      x.parentId === y.parentId
    );
  });
}

export const MapStop = memo(function MapStop({
  agent,
  placeName,
  leadName,
  pr,
  x,
  y,
  nw,
  selected,
  finished,
  outside,
  side,
  isChat = false,
  vibeColor,
  dimmed = false,
  onPlate = false,
  inFold = false,
  onSelect,
}: MapStopProps) {
  // An agent that needs you says so itself: the branch already carries the PR's colour and chip.
  const badgePr = agent.needsYou ? null : pr;
  const showRing = badgeFor(agent.status, badgePr)?.shape === "alert";
  const cls = [
    "map-stop",
    selected ? "is-sel" : "",
    showRing ? "is-need" : "",
    finished ? "is-finished" : "",
    outside ? "is-out" : "",
    side ? "is-side" : "",
    isChat ? "is-chat" : "",
    dimmed ? "is-dimmed" : "",
    onPlate ? "on-plate" : "",
    inFold ? "in-folder" : "",
    `s-${agent.status}`,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      type="button"
      className={cls}
      data-testid={`map-agent-${agent.id}`}
      data-agent={agent.id}
      data-place-of={agent.placeId}
      aria-haspopup="menu"
      style={{
        left: x,
        top: y,
        ["--nw" as string]: `${nw}px`,
        ...(vibeColor ? { ["--vc" as string]: vibeColor } : {}),
      }}
      aria-label={[
        agent.name,
        agent.status.replace(/_/g, " "),
        placeName ? `on ${placeName}` : "",
        leadName ? `reports to ${leadName}` : "",
      ]
        .filter(Boolean)
        .join(", ")}
      onClick={() => onSelect(agent)}
    >
      <span className="map-stop__tile">
        <StatusBadge status={agent.status} pr={badgePr} size={38} surface="card">
          <SessionHarnessIcon session={agent.session} size={18} />
        </StatusBadge>
      </span>
      <span className="map-stop__lab">
        <span className="map-stop__nm">
          {/* No "done" word: the badge and the dimming say it, and it cut the name short. */}
          {agent.name}
        </span>
        {agent.session.lastLine ? <span className="map-stop__sl">{agent.session.lastLine}</span> : null}
        {agent.doneMeta ? <span className="map-stop__wn">{agent.doneMeta}</span> : null}
      </span>
    </button>
  );
}, sameStop);
