import type { NormalizedEvent } from "@/api/types";
import type { RenderItem } from "@/components/chat/renderItem";

/** What the end-of-turn row shows for one finished agent turn. */
export interface TurnSummary {
  turnId: string;
  /** ISO time the turn finished (result/error event, else the last agent event). */
  endTs: string;
  /** Present only when the turn's user event is loaded and the span is non-zero. */
  durationMs?: number;
  /** The turn's assistant replies as original Markdown, joined "\n\n" (no tools/thinking). */
  copyText: string;
  /** The turn's start is not loaded, so `copyText` may be only part of the reply. */
  partial?: true;
}

/** How the loaded window relates to the whole chat. */
export interface TurnWindow {
  /** A historical (`around`) window: it can end inside a turn. */
  detached?: boolean;
  /** Older rows exist: the window can start inside a turn. */
  hasMore?: boolean;
}

/**
 * `turnId` of the first/last live row that has one. `agentOnly` skips `user` rows:
 * a steer's `user` row can sit inside another turn, so at a window edge it does
 * not say which turn the window cuts.
 */
function edgeTurnId(events: NormalizedEvent[], last: boolean, agentOnly = false): string | undefined {
  for (let i = 0; i < events.length; i++) {
    const ev = events[last ? events.length - 1 - i : i]!;
    if (!ev.superseded && ev.turnId && !(agentOnly && ev.kind === "user")) return ev.turnId;
  }
  return undefined;
}

/** Event kinds that count as the AGENT working in a turn (they set the turn's end time). Allowlist: a new kind is not agent activity until added here. */
const AGENT_ACTIVITY_KINDS: ReadonlySet<NormalizedEvent["kind"]> = new Set([
  "text",
  "thinking",
  "tool_use",
  "tool_result",
  "usage",
  "result",
  "error",
  "status",
  "mode_update",
  "message_generated",
  "session_break",
]);
export const isAgentActivity = (ev: Pick<NormalizedEvent, "kind">): boolean => AGENT_ACTIVITY_KINDS.has(ev.kind);

const ms = (ts: string): number => new Date(ts).getTime();

/**
 * One summary per finished turn, grouped by turnId only (a steered message gets
 * a new turnId). A turn with no agent events has none; the active turn has none.
 * `grouped` are the unfiltered grouped items (original assistant text).
 * In a detached window the last turn has none until its result/error is loaded.
 */
export function buildTurnSummaries(
  events: NormalizedEvent[],
  grouped: RenderItem[],
  activeTurnId?: string,
  { detached = false, hasMore = false }: TurnWindow = {},
): Map<string, TurnSummary> {
  // Silent rows count too: any user row means the turn's start is loaded.
  const userRows = new Set<string>();
  const userTs = new Map<string, string>();
  const finishTs = new Map<string, string>();
  const lastTs = new Map<string, string>();
  for (const ev of events) {
    if (ev.superseded || !ev.turnId) continue;
    if (ev.kind === "user") {
      userRows.add(ev.turnId);
      if (!ev.silent && !userTs.has(ev.turnId)) userTs.set(ev.turnId, ev.ts);
      continue;
    }
    if (!isAgentActivity(ev)) continue;
    lastTs.set(ev.turnId, ev.ts);
    if (ev.kind === "result" || ev.kind === "error") finishTs.set(ev.turnId, ev.ts);
  }
  const copy = new Map<string, string[]>();
  for (const it of grouped) {
    if (it.type === "assistant" && it.turnId && it.text.trim().length > 0) {
      const arr = copy.get(it.turnId) ?? [];
      arr.push(it.text);
      copy.set(it.turnId, arr);
    }
  }
  const openTurn = detached ? edgeTurnId(events, true, true) : undefined;
  const headTurn = hasMore ? edgeTurnId(events, false, true) : undefined;
  const out = new Map<string, TurnSummary>();
  for (const [turnId, last] of lastTs) {
    if (turnId === activeTurnId) continue;
    if (turnId === openTurn && !finishTs.has(turnId)) continue;
    const endTs = finishTs.get(turnId) ?? last;
    const end = ms(endTs);
    if (Number.isNaN(end)) continue;
    const startTs = userTs.get(turnId);
    const start = startTs ? ms(startTs) : NaN;
    const summary: TurnSummary = { turnId, endTs, copyText: (copy.get(turnId) ?? []).join("\n\n") };
    if (!Number.isNaN(start) && end > start) summary.durationMs = end - start;
    if (turnId === headTurn && !userRows.has(turnId)) summary.partial = true;
    out.set(turnId, summary);
  }
  return out;
}

/** Item key → summary, attached to the LAST item of each turn in `items`. */
export function turnEndsByItemKey(
  items: RenderItem[],
  summaries: Map<string, TurnSummary>,
  keyOf: (item: RenderItem) => string,
): Map<string, TurnSummary> {
  const lastIdx = new Map<string, number>();
  items.forEach((it, i) => {
    if (it.type !== "user" && "turnId" in it && it.turnId && summaries.has(it.turnId)) lastIdx.set(it.turnId, i);
  });
  const out = new Map<string, TurnSummary>();
  for (const [turnId, i] of lastIdx) out.set(keyOf(items[i]!), summaries.get(turnId)!);
  return out;
}

/**
 * Memoizes the summaries of FINISHED turns across streaming deltas. Everything before the active turn's
 * events is immutable while it streams, so the scan reruns only when that prefix changes (a turn finishes,
 * history loads/prepends, a turn is superseded) — not on every delta of the active turn.
 */
export function createTurnSummaryCache(): (
  events: NormalizedEvent[],
  grouped: RenderItem[],
  activeTurnId?: string,
  window?: TurnWindow,
) => Map<string, TurnSummary> {
  let key: { end: number; activeTurnId?: string; cutAtEnd: boolean; hasMore: boolean } | null = null;
  let prefix: NormalizedEvent[] = [];
  let copySig: Array<string | undefined> = [];
  let cached = new Map<string, TurnSummary>();
  // What feeds copyText: assistant text per turn in `grouped` (strings compare by value, no deep walk).
  const sigOf = (grouped: RenderItem[], activeTurnId?: string): Array<string | undefined> => {
    const out: Array<string | undefined> = [];
    for (const it of grouped) if (it.type === "assistant" && it.turnId !== activeTurnId) out.push(it.turnId, it.text);
    return out;
  };
  return (events, grouped, activeTurnId, { detached = false, hasMore = false } = {}) => {
    // The finished prefix ends at the last event of any OTHER turn (turn-less events never count).
    let end = events.length;
    if (activeTurnId) {
      while (end > 0 && (!events[end - 1]!.turnId || events[end - 1]!.turnId === activeTurnId)) end--;
    }
    const sig = sigOf(grouped, activeTurnId);
    // When the window ends in the active turn, the finished prefix's last turn is complete.
    const cutAtEnd = detached && !(activeTurnId !== undefined && edgeTurnId(events, true) === activeTurnId);
    let same = key !== null && key.end === end && key.activeTurnId === activeTurnId && key.cutAtEnd === cutAtEnd && key.hasMore === hasMore && prefix.length === end && sig.length === copySig.length;
    for (let i = 0; same && i < end; i++) if (events[i] !== prefix[i]) same = false;
    for (let i = 0; same && i < sig.length; i++) if (sig[i] !== copySig[i]) same = false;
    if (same) return cached;
    const slice = end === events.length ? events : events.slice(0, end);
    cached = buildTurnSummaries(slice, grouped, activeTurnId, { detached: cutAtEnd, hasMore });
    prefix = slice.slice();
    copySig = sig;
    key = { end, cutAtEnd, hasMore, ...(activeTurnId ? { activeTurnId } : {}) };
    return cached;
  };
}
