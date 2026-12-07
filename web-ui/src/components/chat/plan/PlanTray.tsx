import { ListTodo } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { DockRow } from "../dock/DockRow";
import { useChatDock } from "../dock/dockContext";
import { PlanMark, PriorityMark, ProgressRing } from "./PlanMarks";
import { changedIndices, leadingDoneFold, rowText, type PlanView } from "./planModel";
import { readPlanOpen, writePlanOpen } from "./usePlanUi";
import "./plan.css";

export interface PlanTrayProps {
  sessionId: string;
  live: boolean;
  /** Built once by the owner (`usePlanView`); null when there is nothing to show. */
  view: PlanView | null;
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** Plan row of the chat dock. Plain text only; the owner passes the `usePlanView` result. */
export function PlanTray({ sessionId, live, view }: PlanTrayProps): JSX.Element | null {
  if (!view) return null;
  return <PlanTrayBody sessionId={sessionId} live={live} view={view} />;
}

function PlanTrayBody({ sessionId, live, view }: { sessionId: string; live: boolean; view: PlanView }): JSX.Element {
  const dock = useChatDock();
  const reducedMotion = useMediaQuery(REDUCED_MOTION);
  const { summary, phase, entries } = view;

  // Restore the persisted open state once per session, then persist changes.
  const restoredFor = useRef<string | null>(null);
  const pendingRestore = useRef(false);
  useEffect(() => {
    if (!dock || restoredFor.current === sessionId) return;
    restoredFor.current = sessionId;
    if (readPlanOpen(sessionId) && dock.openId === null) {
      pendingRestore.current = true;
      dock.setOpenId("plan");
    }
  }, [dock, sessionId]);
  const isOpen = dock?.openId === "plan";
  // Hold the decay while the pointer is over the row/chip or its list is open (see `PlanView.hold`).
  const [hovered, setHovered] = useState(false);
  const { hold } = view;
  useEffect(() => {
    hold(hovered || isOpen);
    return () => hold(false);
  }, [hold, hovered, isOpen]);
  const pointer = { onPointerEnter: () => setHovered(true), onPointerLeave: () => setHovered(false) };
  useEffect(() => {
    if (!dock || restoredFor.current !== sessionId) return;
    if (pendingRestore.current) {
      if (isOpen) pendingRestore.current = false; // restore landed; persist from the next change on
      return;
    }
    writePlanOpen(sessionId, isOpen);
  }, [dock, isOpen, sessionId]);

  // Announce progress once per `done` change (one polite region, text updates only when `done` does).
  const announce = `Plan: ${summary.done} of ${summary.total} done`;

  if (view.dismissed) {
    return (
      <div className="chat-dock-row plan-restore" data-dock-row="plan" data-plan-phase={phase} {...pointer}>
        <button
          type="button"
          className="plan-restore__chip"
          onClick={view.restore}
          aria-label={`Show plan, ${summary.done} of ${summary.total} done`}
        >
          <ProgressRing done={summary.done} total={summary.total} />
          {`Plan ${summary.done} of ${summary.total}`}
        </button>
      </div>
    );
  }

  const canDismiss = phase === "stopped" || (phase === "done" && !live);
  const text = rowText(phase, summary, entries);
  const muted = phase === "waiting" || phase === "earlier";
  const mark =
    phase === "done" ? (
      <PlanMark status="completed" live={false} reducedMotion={reducedMotion} />
    ) : phase === "stopped" ? (
      <PlanMark status="in_progress" live={false} reducedMotion={reducedMotion} />
    ) : (
      <ProgressRing done={summary.done} total={summary.total} />
    );

  return (
    <div style={{ display: "contents" }} {...pointer}>
      <DockRow
        id="plan"
        className="plan-tray"
        icon={<ListTodo size={14} aria-hidden="true" />}
        title="Plan"
        label={
          <span className="plan-tray__text" data-muted={muted ? "true" : undefined} title={text}>
            {text}
          </span>
        }
        mark={mark}
        count={`${summary.done} of ${summary.total}`}
        ariaLabel={`Plan, ${summary.done} of ${summary.total} done`}
        trailing={
          canDismiss ? (
            <button type="button" className="plan-tray__dismiss" aria-label="Dismiss plan" onClick={view.dismiss}>
              ✕
            </button>
          ) : undefined
        }
      >
        <PlanList view={view} live={live} reducedMotion={reducedMotion} />
      </DockRow>
      <span className="sr-only" role="status" aria-live="polite">
        {announce}
      </span>
    </div>
  );
}

function PlanList({ view, live, reducedMotion }: { view: PlanView; live: boolean; reducedMotion: boolean }): JSX.Element {
  const { entries, summary } = view;
  const [expandedDone, setExpandedDone] = useState(false);
  const [openEntries, setOpenEntries] = useState<ReadonlySet<number>>(new Set());
  const listRef = useRef<HTMLUListElement>(null);
  const userScrolled = useRef(false);
  const prevEntries = useRef<typeof entries | undefined>(undefined);

  const changed = useMemo(() => changedIndices(prevEntries.current, entries), [entries]);
  useEffect(() => {
    prevEntries.current = entries;
  }, [entries]);

  // Keep the running entry in view on plan change unless the user scrolled the list.
  useEffect(() => {
    if (userScrolled.current) return;
    const el = listRef.current?.querySelector<HTMLElement>('[data-status="in_progress"]');
    el?.scrollIntoView?.({ block: "nearest" });
  }, [entries]);

  const fold = expandedDone ? 0 : leadingDoneFold(entries);
  const items: JSX.Element[] = [];
  if (fold > 0) {
    items.push(
      <li key="fold" className="plan-entry plan-entry--fold">
        <button type="button" className="plan-entry__fold" onClick={() => setExpandedDone(true)}>
          {fold} steps done
        </button>
      </li>,
    );
  }
  entries.forEach((e, i) => {
    if (i < fold) return;
    const expanded = openEntries.has(i);
    items.push(
      <li
        // Index keys: claude swaps text into the running entry, so content is never identity.
        key={i}
        className={`plan-entry${changed.has(i) ? " plan-entry--changed" : ""}`}
        data-status={e.status}
      >
        <PlanMark status={e.status} live={live} reducedMotion={reducedMotion} />
        <span
          className="plan-entry__text"
          dir="auto"
          data-clamp={expanded ? "off" : "on"}
          title={e.content}
          onClick={() =>
            setOpenEntries((prev) => {
              const next = new Set(prev);
              if (next.has(i)) next.delete(i);
              else next.add(i);
              return next;
            })
          }
        >
          {e.content}
        </span>
        {summary.hasMultiPriority && e.priority ? <PriorityMark priority={e.priority} /> : null}
      </li>,
    );
  });

  return (
    <ul
      ref={listRef}
      className="plan-list"
      aria-label="Plan steps"
      onWheel={() => (userScrolled.current = true)}
      onTouchMove={() => (userScrolled.current = true)}
      onPointerDown={() => (userScrolled.current = true)}
    >
      {items}
    </ul>
  );
}
