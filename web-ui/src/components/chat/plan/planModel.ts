import type { NormalizedEvent, PlanEntry, SessionPlan } from "../../../api/types";

export type PlanPhase = "empty" | "running" | "waiting" | "earlier" | "stopped" | "done";

export interface PlanSummary {
  total: number;
  done: number;
  current: PlanEntry | null;
  runningCount: number;
  hasMultiPriority: boolean;
  allDone: boolean;
}

/** What `PlanTray` renders; derived from `SessionPlan` + liveness + dismissal. */
export interface PlanView {
  plan: SessionPlan;
  entries: PlanEntry[];
  summary: PlanSummary;
  phase: PlanPhase;
  /** true: draw the small "Plan 3 of 7" chip instead of the row (dismissed, or decayed). */
  dismissed: boolean;
  dismiss(): void;
  restore(): void;
  /**
   * Hold the decay: while on (pointer over the row/chip, or its list open) a row/chip does not step
   * down or leave; it catches up when released. A plan update still shows at once.
   */
  hold(on: boolean): void;
}

/** A leading run of completed entries longer than this folds to "N steps done". */
export const FOLD_LEADING_DONE_OVER = 3;

/** Plain-text copy of the wire entries (index position is identity; content never is). */
export function normaliseEntries(entries: readonly PlanEntry[] | undefined): PlanEntry[] {
  return entries ? entries.map((e) => ({ ...e })) : [];
}

export function summarise(entries: readonly PlanEntry[]): PlanSummary {
  const total = entries.length;
  const done = entries.filter((e) => e.status === "completed").length;
  const running = entries.filter((e) => e.status === "in_progress");
  const priorities = new Set(entries.map((e) => e.priority).filter(Boolean));
  return {
    total,
    done,
    current: running[0] ?? entries.find((e) => e.status === "pending") ?? null,
    runningCount: running.length,
    hasMultiPriority: priorities.size > 1,
    allDone: total > 0 && entries.every((e) => e.status === "completed" || e.status === "cancelled"),
  };
}

/** Dismissal value: normalised content + status per entry (priority excluded). */
export function dismissKey(entries: readonly PlanEntry[]): string {
  return JSON.stringify(entries.map((e) => [e.content.trim(), e.status]));
}

/** Storage-key prefixes (single definition; `usePlanUi` prunes by them). */
export const DISMISSED_PREFIX = "vst.plan.dismissed.";
export const OPEN_PREFIX = "vst.plan.open.";

export function dismissStorageKey(sessionId: string): string {
  return `${DISMISSED_PREFIX}${sessionId}`;
}

export function openStorageKey(sessionId: string): string {
  return `${OPEN_PREFIX}${sessionId}`;
}

/**
 * - running: `live` with an `in_progress` entry
 * - waiting: `live`, none running (shows "Next <first pending>")
 * - stopped: not live and not all done (a leftover `in_progress` counts as stopped)
 * - done: every entry completed or cancelled
 */
export function phaseOf(plan: SessionPlan | undefined, live: boolean, earlier = false): PlanPhase {
  if (!plan || plan.entries.length === 0) return "empty";
  const s = summarise(plan.entries);
  if (s.allDone) return "done";
  if (!live) return "stopped";
  if (earlier) return "earlier";
  return s.runningCount > 0 ? "running" : "waiting";
}

/** Collapsed row text for a phase (muted "Next" handled by the caller via `phase === "waiting"`). */
export function rowText(phase: PlanPhase, summary: PlanSummary, entries: readonly PlanEntry[]): string {
  if (phase === "done") return "Done";
  const current = summary.current?.content ?? "";
  if (phase === "stopped") return current ? `Stopped at: ${current}` : "Stopped";
  if (phase === "earlier") return current ? `Earlier plan ${current}` : "Earlier plan";
  if (phase === "waiting") return `Next ${current}`.trim();
  if (summary.runningCount > 1) {
    const first = entries.find((e) => e.status === "in_progress")?.content ?? current;
    return `${first} and ${summary.runningCount - 1} more`;
  }
  return current;
}

/** Number of leading `completed` entries to fold, or 0 when the run is short. */
export function leadingDoneFold(entries: readonly PlanEntry[]): number {
  let n = 0;
  while (n < entries.length && entries[n]!.status === "completed") n += 1;
  return n > FOLD_LEADING_DONE_OVER && n < entries.length ? n : 0;
}

/** Indices whose status changed while the entry text at that index stayed the same (animation gate). */
export function changedIndices(prev: readonly PlanEntry[] | undefined, next: readonly PlanEntry[]): Set<number> {
  const out = new Set<number>();
  if (!prev) return out;
  next.forEach((e, i) => {
    const p = prev[i];
    if (p && p.content === e.content && p.status !== e.status) out.add(i);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Plan lifecycle (board 2a "When the plan goes away"): row -> chip -> gone.
// ---------------------------------------------------------------------------

/** User turns since the plan row, counted from the loaded transcript window. */
export interface PlanTurns {
  /** Distinct user turns that started after the plan row. */
  started: number;
  /** Of those, the ones that are over (the running turn, if any, is not). */
  ended: number;
  /** The turn running now is a user turn that came after the plan (state 6, "Earlier plan"). */
  running: boolean;
}

export const NO_PLAN_TURNS: PlanTurns = { started: 0, ended: 0, running: false };

/** Ended turns without a plan update after which an unfinished plan shows as a chip / is gone. */
export const PLAN_CHIP_AFTER_TURNS = 1;
export const PLAN_GONE_AFTER_TURNS = 2;
/** A finished plan, and a chip made by Dismiss, leave on their own after this long. */
export const PLAN_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Counts the user turns after the plan row. The server's `turnsSincePlan` wins when present (it
 * counts the whole chat, so a detached or partial window cannot skew it). Without it (an old
 * daemon) the loaded window is counted, but only when it holds the plan row itself: a window
 * without it may be an older slice whose turns come BEFORE the plan, so nothing is counted (the
 * plan then decays late, never early). Silent rows (subagent notices) and steered messages (same
 * turn id) never add a turn. `activeTurnId` is the turn running now, or undefined when idle; it
 * is "running" when it is a user turn after the plan (found in the window).
 */
export function countPlanTurns(
  events: readonly Pick<NormalizedEvent, "id" | "kind" | "turnId" | "silent">[],
  planEventId: string | undefined,
  activeTurnId: string | undefined,
  serverTurns?: number,
): PlanTurns {
  if (!planEventId) return NO_PLAN_TURNS;
  const at = events.findIndex((e) => e.id === planEventId);
  const turns = new Set<string>();
  for (let i = at + 1; i < events.length; i++) {
    const e = events[i]!;
    if (e.kind !== "user" || e.silent) continue;
    turns.add(e.turnId ?? e.id);
  }
  const running = activeTurnId !== undefined && turns.has(activeTurnId) && (at >= 0 || serverTurns !== undefined);
  if (serverTurns !== undefined) {
    const started = Math.max(0, Math.floor(serverTurns));
    const isRunning = running && started > 0;
    return { started, ended: started - (isRunning ? 1 : 0), running: isRunning };
  }
  if (at < 0) return NO_PLAN_TURNS;
  return { started: turns.size, ended: turns.size - (running ? 1 : 0), running };
}

/** What a device remembers about a plan it hid or brought back (per device, Plan Decision 7). */
export interface PlanMark {
  /** `dismissKey` of the plan the choice was made on; any change to the plan voids it. */
  key: string;
  /** `ended` turns when the choice was made, minus the step it put the plan at (see `markFor`). */
  base: number;
  /** `chip`: Dismiss made the chip. `row`: the chip was clicked and the row came back. */
  mode: "chip" | "row";
  /** Epoch ms the chip appeared (its 24 hour clock). */
  at: number;
}

/** The mark Dismiss (`chip`) or a click on the chip (`row`) leaves: one step down from `ended`. */
export function markFor(key: string, mode: PlanMark["mode"], turns: PlanTurns, now: number): PlanMark {
  return { key, base: turns.ended - PLAN_CHIP_AFTER_TURNS, mode, at: now };
}

export type PlanDecay = "row" | "chip" | "gone";

export interface PlanDecayInput {
  phase: PlanPhase;
  turns: PlanTurns;
  /** This device's mark for the CURRENT plan (null when none, or for an older plan). */
  mark: PlanMark | null;
  /** `plan.ts` as epoch ms (NaN when unparsable: then no age limit applies). */
  planAt: number;
  now: number;
}

/**
 * The one decay rule. Every user turn that ends without a plan update moves an unfinished plan one
 * step down: row (0) -> chip (1) -> gone (2); any plan update puts it back at the top (turns are
 * counted since the newest plan row, so a new row resets them). A finished plan has no chip: it
 * stays until your next turn STARTS, Dismiss, or 24 hours. Dismiss / a chip click shift the plan
 * one step (see `markFor`), so a chip from Dismiss leaves at the end of the next turn without an
 * update and a restored row too. A stopped plan has no time limit; a Dismiss chip has 24 hours.
 */
export function planDecay({ phase, turns, mark, planAt, now }: PlanDecayInput): PlanDecay {
  if (phase === "empty") return "gone";
  if (phase === "done") {
    if (mark || turns.started >= 1) return "gone";
    return Number.isFinite(planAt) && now - planAt > PLAN_STALE_MS ? "gone" : "row";
  }
  const level = turns.ended - (mark?.base ?? 0);
  if (level >= PLAN_GONE_AFTER_TURNS) return "gone";
  if (mark?.mode === "chip") return now - mark.at > PLAN_STALE_MS ? "gone" : "chip";
  if (mark?.mode === "row") return "row";
  return level >= PLAN_CHIP_AFTER_TURNS ? "chip" : "row";
}

const DECAY_RANK: Record<PlanDecay, number> = { row: 0, chip: 1, gone: 2 };

/** The held decay: while held, a plan never steps DOWN past what is on screen (`shown`); it can still go back up. */
export function holdDecay(computed: PlanDecay, shown: PlanDecay | null, held: boolean): PlanDecay {
  if (!held || !shown || shown === "gone") return computed;
  return DECAY_RANK[computed] > DECAY_RANK[shown] ? shown : computed;
}

/**
 * Epoch ms at which `planDecay` changes by the clock alone (the 24 hour limits), or null when only
 * a turn can change it. Pure: the owner arms ONE timeout for it (no polling).
 */
export function planExpiry({ phase, turns, mark, planAt }: Omit<PlanDecayInput, "now">): number | null {
  if (phase === "empty") return null;
  if (phase === "done") {
    if (mark || turns.started >= 1) return null;
    return Number.isFinite(planAt) ? planAt + PLAN_STALE_MS : null;
  }
  if (turns.ended - (mark?.base ?? 0) >= PLAN_GONE_AFTER_TURNS) return null;
  return mark?.mode === "chip" ? mark.at + PLAN_STALE_MS : null;
}
