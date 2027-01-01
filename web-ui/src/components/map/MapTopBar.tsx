import { useEffect, useLayoutEffect, useRef } from "react";
import { GitMerge, Layers, Search } from "lucide-react";
import { ActionsHost } from "@/components/layout/TopActionsSlot";
import { HOST_PRIORITY } from "@/context/TopActionsContext";
import type { NeedGroup } from "./model/needYou";
import type { MapAgent } from "./model/types";
import { NeedYouMenu } from "./NeedYouMenu";

interface MapTopBarProps {
  canWholeProject: boolean;
  wholeProject: boolean;
  onToggleWholeProject: () => void;
  needYou: NeedGroup[];
  onPickAgent: (agent: MapAgent) => void;
  onPickWorktree: (worktreeId: string, agentIds: string[]) => void;
  onOpenFind: () => void;
  showMergedToggle: boolean;
  showMerged: boolean;
  finishedCount: number;
  onToggleMerged: () => void;
  isMobile: boolean;
  paneOpen: boolean;
}

/**
 * Sets `data-compact` on the bar when its full buttons do not fit (they drop to icon and count). Measured on the bar
 * itself: the agent pane narrows it, not the window.
 */
function useCompactWhenFull(barRef: React.RefObject<HTMLDivElement | null>): void {
  const fit = () => {
    const bar = barRef.current;
    if (!bar) return;
    bar.removeAttribute("data-compact");
    if (bar.scrollWidth > bar.clientWidth) bar.setAttribute("data-compact", "");
  };
  // After every commit (a count or a button changed), and when the bar or something in it changes size.
  useLayoutEffect(fit);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit);
    [bar, ...bar.children].forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  });
}

export function MapTopBar({
  canWholeProject,
  wholeProject,
  onToggleWholeProject,
  needYou,
  onPickAgent,
  onPickWorktree,
  onOpenFind,
  showMergedToggle,
  showMerged,
  finishedCount,
  onToggleMerged,
  isMobile,
  paneOpen,
}: MapTopBarProps) {
  const barRef = useRef<HTMLDivElement>(null);
  useCompactWhenFull(barRef);
  return (
    <div ref={barRef} className="map-topbar">
      {canWholeProject ? (
        <button
          type="button"
          className={`btn btn--sm map-topbar__btn${wholeProject ? " is-on" : ""}`}
          aria-pressed={wholeProject}
          aria-label="Whole project"
          title={wholeProject ? "Exit whole project mode" : "Keep the whole project in view"}
          onClick={onToggleWholeProject}
        >
          <Layers size={isMobile ? 13 : 12} aria-hidden />
          {isMobile ? null : <span className="map-topbar__label">Whole project</span>}
        </button>
      ) : null}

      <div className="map-topbar__spacer" />

      <NeedYouMenu groups={needYou} onPickAgent={onPickAgent} onPickWorktree={onPickWorktree} />

      <button
        type="button"
        className="btn btn--sm map-topbar__btn"
        aria-label="Find on map"
        title="Find an agent or branch (/)"
        onClick={onOpenFind}
      >
        <Search size={13} aria-hidden />
        {isMobile ? null : <span className="map-topbar__label">Find</span>}
      </button>

      {showMergedToggle ? (
        <button
          type="button"
          className={`btn btn--sm map-topbar__btn map-topbar__switch${showMerged ? " is-on" : ""}`}
          aria-pressed={showMerged}
          aria-label={showMerged ? "Hide merged and done worktrees" : `Show ${finishedCount} merged and done worktrees`}
          title={showMerged ? "Hide merged and done worktrees" : `Show ${finishedCount} merged and done worktrees`}
          onClick={onToggleMerged}
        >
          <GitMerge className={isMobile ? undefined : "map-topbar__compact-icon"} size={13} aria-hidden />
          {isMobile ? null : <span className="map-topbar__label">Merged and done</span>}
          <span className="map-topbar__count">{finishedCount}</span>
        </button>
      ) : null}

      {!isMobile && !paneOpen ? <ActionsHost zone="map" priority={HOST_PRIORITY.default} /> : null}
    </div>
  );
}
