import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { useDashboardLayout } from "@/hooks/useDashboardLayout";
import "./dashboard.css";

export interface CollapseAllButtonsProps {
  scopeIds: string[];
  /** Phone Home renders a single flipping button instead of two buttons. */
  flip?: boolean;
}

/**
 * Collapse all / Expand all worktree card controls. Hidden when layout doc is
 * not loaded/supported or when `scopeIds` is empty.
 */
export function CollapseAllButtons({ scopeIds, flip = false }: CollapseAllButtonsProps) {
  const { hasDoc, disabled, offline, isExpanded, setScope } = useDashboardLayout();

  if (!hasDoc || scopeIds.length === 0) return null;

  const anyExpanded = scopeIds.some((id) => isExpanded(id));
  const anyCollapsed = scopeIds.some((id) => !isExpanded(id));

  if (flip) {
    const label = anyExpanded ? "Collapse all worktrees" : "Expand all worktrees";
    return (
      <button
        type="button"
        className="icon-btn dash-collapse-btn"
        aria-label={label}
        title={offline ? "Offline" : label}
        disabled={disabled}
        onClick={() => setScope(scopeIds, !anyExpanded)}
      >
        {anyExpanded ? <ChevronsDownUp size={16} /> : <ChevronsUpDown size={16} />}
      </button>
    );
  }

  const collapseIdle = disabled || !anyExpanded;
  const expandIdle = disabled || !anyCollapsed;

  return (
    <span className="dash-collapse-btns">
      <button
        type="button"
        className={`icon-btn dash-collapse-btn${collapseIdle ? " dash-collapse-btn--dim" : ""}`}
        aria-label="Collapse all worktrees"
        aria-disabled={collapseIdle || undefined}
        title={offline ? "Offline" : "Collapse all worktrees"}
        onClick={() => {
          if (!collapseIdle) setScope(scopeIds, false);
        }}
      >
        <ChevronsDownUp size={16} />
      </button>
      <button
        type="button"
        className={`icon-btn dash-collapse-btn${expandIdle ? " dash-collapse-btn--dim" : ""}`}
        aria-label="Expand all worktrees"
        aria-disabled={expandIdle || undefined}
        title={offline ? "Offline" : "Expand all worktrees"}
        onClick={() => {
          if (!expandIdle) setScope(scopeIds, true);
        }}
      >
        <ChevronsUpDown size={16} />
      </button>
    </span>
  );
}
