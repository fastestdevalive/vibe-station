import type { KeyboardEvent, ReactNode } from "react";
import type { VcsCommitDetailProps } from "./VcsCommitDetail";
import { VcsCommitDetail } from "./VcsCommitDetail";
import { VcsCommitList, type VcsCommitListProps } from "./VcsCommitList";
import type { StepDir } from "./useSidebarLevel";

export interface VcsSidebarProps {
  /** `commit`: the open commit's details and files. `list`: the compact commit list (a commit may or may not be open). */
  level: "commit" | "list";
  list: Omit<VcsCommitListProps, "compact" | "tail">;
  detail: VcsCommitDetailProps;
  /** The open commit, marked in the compact list; null when nothing is open. */
  activeSha: string | null;
  /** Rendered at list level after the commits (the Submodules section). Not shown at the commit level. */
  footer?: ReactNode;
  /** Esc at list level with a commit open: clear the selection (the content column goes back to its empty state). */
  onClearSelection?: () => void;
  /** Step counter from `useSidebarLevel` (-1 = no step yet): its parity restarts the step fade without a remount. */
  tick?: number;
  stepDir?: StepDir | null;
  /** Live-region text ("Commit 3 of 12: subject"); "" stays silent. */
  announce?: string;
}

/**
 * The docked sidebar: BOTH levels stay mounted inside one stage and CSS slides between them (`data-level`). The
 * hidden level is `inert` + `aria-hidden` in the same commit as the flip, so focus and AT never reach it. The
 * list node is the same element at every level (never remounted); the detail renders once a commit is open, but
 * its wrapper is always there so the first open has a prior style to transition from.
 */
export function VcsSidebar({
  level,
  list,
  detail,
  activeSha,
  footer,
  onClearSelection,
  tick = -1,
  stepDir = null,
  announce = "",
}: VcsSidebarProps) {
  // Esc at list level clears an open commit. Only keys that start inside this sidebar count (a portaled menu's
  // Esc closes the menu); with nothing open the key is left alone so the tools pane's own Esc ladder still runs.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape" || level !== "list" || activeSha === null || !onClearSelection) return;
    if (e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return;
    e.stopPropagation();
    onClearSelection();
  };
  return (
    <div
      className="vcs-sidebar__stage"
      data-level={level}
      data-step={stepDir ?? undefined}
      data-tick={tick < 0 ? undefined : tick % 2}
      onKeyDown={onKeyDown}
    >
      <div className="vcs-sidebar__level vcs-sidebar__level--list" inert={level !== "list"} aria-hidden={level !== "list"}>
        <VcsCommitList {...list} compact activeSha={activeSha} tail={footer} hostActive={level === "list"} />
      </div>
      <div
        className="vcs-sidebar__level vcs-sidebar__level--commit"
        inert={level !== "commit"}
        aria-hidden={level !== "commit"}
      >
        {detail.sha !== "" ? <VcsCommitDetail {...detail} hostActive={level === "commit"} /> : null}
      </div>
      <div className="vcs-sr-only" role="status" aria-live="polite">
        {announce}
      </div>
    </div>
  );
}
