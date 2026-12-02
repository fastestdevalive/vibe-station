import type { JSX } from "react";
import type { PlanEntryStatus, PlanPriority } from "../../../api/types";

/** 14px status marks of the plan tray. Neutral hues only (currentColor / fg tokens). */
export function PlanMark({
  status,
  live,
  reducedMotion,
}: {
  status: PlanEntryStatus;
  /** Spinner only while the agent is working. */
  live: boolean;
  reducedMotion: boolean;
}): JSX.Element {
  if (status === "completed") {
    return (
      <svg className="plan-mark plan-mark--done" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" data-mark="done">
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M4.6 7.2l1.8 1.8 3-3.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === "cancelled") {
    return (
      <svg className="plan-mark plan-mark--cancelled" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" data-mark="cancelled">
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M4.8 7h4.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === "in_progress") {
    if (live && !reducedMotion) {
      return (
        <svg className="plan-mark plan-mark--spin" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" data-mark="spinner">
          <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.3" />
          <path d="M7 1.5a5.5 5.5 0 0 1 5.5 5.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    }
    // Static half mark: stopped, or reduced motion.
    return (
      <svg className="plan-mark plan-mark--half" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" data-mark="half">
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M7 1.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg className="plan-mark plan-mark--pending" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" data-mark="ring">
      <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

const LEVEL: Record<PlanPriority, number> = { low: 1, medium: 2, high: 3 };

/** Three small bars, filled by level. Rendered only when the plan carries more than one distinct priority. */
export function PriorityMark({ priority }: { priority: PlanPriority }): JSX.Element {
  const level = LEVEL[priority];
  return (
    <span className="plan-prio" role="img" aria-label={`${priority} priority`} title={`${priority} priority`} data-priority={priority}>
      {[1, 2, 3].map((n) => (
        <span key={n} className={`plan-prio__bar${n <= level ? " plan-prio__bar--on" : ""}`} />
      ))}
    </span>
  );
}

/** Progress ring for the collapsed row: `done` of `total`. */
export function ProgressRing({ done, total }: { done: number; total: number }): JSX.Element {
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const frac = total > 0 ? Math.min(1, done / total) : 0;
  return (
    <svg className="plan-ring" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" data-mark="progress">
      <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeWidth="1.4" opacity="0.28" />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeDasharray={`${c * frac} ${c}`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}
