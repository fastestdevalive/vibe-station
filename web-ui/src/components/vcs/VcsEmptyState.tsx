import { GitCommitHorizontal } from "lucide-react";
import { forwardRef } from "react";

export interface VcsEmptyStateProps {
  /** The commit dock is hidden: line 2 says so and a `Show commits` button reopens it. */
  dockHidden: boolean;
  /** Calls the existing dock-visibility setter (this component keeps no state of its own). */
  onShowCommits: () => void;
}

/**
 * The VCS tab's content column while no commit is open. The commit list is always in the right dock, so this is
 * a pointer to it, never a second toggle: `Show commits` only forwards to the one visibility setter. The ref
 * goes to that button so `VcsPanel` can focus it when the dock is hidden.
 * No live region here: the sidebar's own status line announces commits.
 */
export const VcsEmptyState = forwardRef<HTMLButtonElement, VcsEmptyStateProps>(function VcsEmptyState(
  { dockHidden, onShowCommits },
  ref,
) {
  return (
    <div className="vcs-empty">
      <GitCommitHorizontal size={24} aria-hidden className="vcs-empty__icon" />
      <div className="vcs-empty__title">Pick a commit</div>
      <div className="vcs-empty__hint">{dockHidden ? "The commit list is hidden." : "Choose one from the commit list."}</div>
      {dockHidden ? (
        <button ref={ref} type="button" className="vcs-empty__show" onClick={onShowCommits}>
          Show commits
        </button>
      ) : null}
    </div>
  );
});
