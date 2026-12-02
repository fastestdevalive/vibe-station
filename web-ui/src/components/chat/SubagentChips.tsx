import { useEffect } from "react";
import type { ReactNode, RefObject } from "react";
import type { Session, SessionState } from "@/api/types";
import { sessionStatus } from "@/lib/worktreeStatus";
import { StatusDot } from "@/components/layout/StatusDot";
import { sessionLabel } from "@/lib/sessionLabel";

/** needs-you first, then working, then the rest (stable within a group). */
export function orderChips(children: Session[], stateOf: (s: Session) => SessionState): Session[] {
  const rank = (s: Session) => {
    const st = stateOf(s);
    return st === "waiting_for_human" ? 0 : st === "working" ? 1 : 2;
  };
  return children
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map((x) => x.c);
}

/**
 * Keeps the order the user last saw while the pointer/focus is in the chips or the list is open:
 * known ids keep their place, an agent that is gone leaves at once, a new one goes last.
 */
export function freezeOrder(fresh: Session[], frozenIds: readonly string[] | null): Session[] {
  if (!frozenIds) return fresh;
  const byId = new Map(fresh.map((s) => [s.id, s]));
  const kept = frozenIds.flatMap((id) => {
    const s = byId.get(id);
    return s ? [s] : [];
  });
  const known = new Set(frozenIds);
  return [...kept, ...fresh.filter((s) => !known.has(s.id))];
}

export interface SubagentChipsProps {
  /** `useFitChips` measures the `[data-chip-key]` items in here. */
  lineRef: RefObject<HTMLSpanElement | null>;
  /** The agents that did not fit the line (the `+N` list). */
  hidden: Session[];
  /** Some hidden agent waits for an answer: `+N` carries the mark. */
  urgent: boolean;
  open: boolean;
  /** No chip fits the line: `+N` reads as the bare count, with a red `!` when an agent waits (boards 2a-2c). */
  countForm?: boolean;
  /** Count form: the subagents' total (the parent is not counted). 0 with a parent link = a parent-only line. */
  total?: number;
  /** Count form: the parent link rides in the segment as an up arrow (or, parent only, as its dot). */
  parentState?: SessionState | null;
  /** Count form: the segment's accessible name. */
  countLabel?: string;
  onToggle: () => void;
  /** Pointer or focus entered / left the chips (the order holds while it is in). */
  onHold: (holding: boolean) => void;
  /** The `SubagentItem` chips (the fitting ones visible, the rest measured off-flow). */
  children: ReactNode;
}

/**
 * The subagents row's bar content: chips on ONE line (as many as fit), then `+N`, which is the
 * button that opens only what did not fit. Chips are the agents themselves (`SubagentItem`).
 */
export function SubagentChips({ lineRef, hidden, urgent, open, countForm = false, total, parentState = null, countLabel, onToggle, onHold, children }: SubagentChipsProps) {
  // Terminal header: the open list floats under (or, in the lower half, over) its row and never
  // runs past the viewport.
  useEffect(() => {
    if (!open) return;
    const host = lineRef.current?.closest<HTMLElement>(".agent-pane-header__subagents");
    const list = host?.querySelector<HTMLElement>(".chat-dock-row__list");
    if (!host || !list) return;
    const r = host.getBoundingClientRect();
    const vh = host.ownerDocument.defaultView?.innerHeight ?? 0;
    const below = vh - r.bottom - 12;
    const above = r.top - 12;
    const want = Math.min(280, list.scrollHeight);
    const flip = below < want && above > below;
    if (flip) list.setAttribute("data-flip", "up");
    list.style.maxHeight = `${Math.max(88, Math.min(280, flip ? above : below))}px`;
  }, [open]);


  return (
    <span
      ref={lineRef}
      className="chat-subagent-chips"
      data-testid="subagent-chips"
      onPointerEnter={() => onHold(true)}
      onPointerLeave={() => onHold(false)}
      onFocus={() => onHold(true)}
      onBlur={() => onHold(false)}
    >
      {children}
      {hidden.length > 0 ? (
        <button
          type="button"
          className="chat-dock-row__plus"
          aria-expanded={open}
          data-form={countForm ? "count" : undefined}
          aria-label={countLabel && countForm ? countLabel : `${hidden.length} more ${hidden.length === 1 ? "subagent" : "subagents"}: ${hidden.map(sessionLabel).join(", ")}`}
          onClick={onToggle}
        >
          {countForm && total === 0 && parentState ? (
            // A parent-only line with no room for its name: the dot stays (board 2b).
            <StatusDot status={sessionStatus(parentState)} pr={null} />
          ) : countForm ? (
            <>
              {parentState ? <span className="chat-dock-row__plus-arrow" aria-hidden="true">↑</span> : null}
              {total ?? hidden.length}
              {urgent ? <span className="chat-dock-row__plus-alert" data-testid="subagent-urgent" aria-hidden="true"><StatusDot status="waiting_for_human" pr={null} /></span> : null}
            </>
          ) : (
            <>
              {urgent ? <StatusDot status="waiting_for_human" pr={null} /> : null}+{hidden.length}
            </>
          )}
        </button>
      ) : null}
    </span>
  );
}
