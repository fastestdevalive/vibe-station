import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useVirtualizer, defaultRangeExtractor, type Virtualizer } from "@tanstack/react-virtual";
import type { ApiInstance } from "@/api";
import type { Attachment, CarryOver, Command, FileScope, NormalizedEvent, ReviewRecord } from "@/api/types";
import type { PendingTurn } from "@/hooks/useChat";
import { TextMessage } from "./TextMessage";
import { QueuedTurnEditor } from "./QueuedTurnEditor";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolRunSummary } from "./ToolRunSummary";
import { ErrorCard } from "./ErrorCard";
import { WorkingDots } from "./WorkingDots";
import { RowUiStateProvider, createRowUiStore } from "./rowUiState";
import { blocksToPlaceholder, isTaskName, type ToolCallEntry } from "./toolFormat";
import { SessionBreakCard } from "./SessionBreakCard";
import { fromWire } from "@/lib/mentions";
import { looksLikeReviewText, parseReviewText } from "@/components/comments/parseReviewText";
import { itemAnchorKey, type MessageNav } from "./messageNav";
import { useChatOutline } from "./useChatOutline";
import { useLoadLater } from "./useLoadLater";
import type { OutlineSource } from "./outline/outlineSource";

/** A user row's text and review: the stored snapshot, else the Appendix A block parsed out of imported history. */
type UserReview = { text: string; review?: ReviewRecord; reviewParsed?: boolean };
/** Parsed imported blocks per event object, so a streaming delta re-uses the same `review` (keeps `memo` rows still). */
const parsedReviews = new WeakMap<object, { text: string; result: UserReview }>();

function userReview(ev: Pick<NormalizedEvent, "review" | "cancelled">, text: string): UserReview {
  if (ev.cancelled) return { text };
  if (ev.review) return { text, review: ev.review };
  if (!looksLikeReviewText(text)) return { text };
  const hit = parsedReviews.get(ev);
  if (hit && hit.text === text) return hit.result;
  const parsed = parseReviewText(text);
  const result: UserReview = parsed ? { text: parsed.message, review: parsed.record, reviewParsed: true } : { text };
  parsedReviews.set(ev, { text, result });
  return result;
}

export type RenderItem =
  | {
      type: "user";
      id: string;
      text: string;
      attachments?: Attachment[];
      turnId?: string;
      /** The event's seq, set on a persisted turn (absent on a row not in the log yet). */
      seq?: number;
      cancelled?: boolean;
      ts?: string;
      /** The turn's review comments (stored snapshot, or parsed from imported history). Never on cancelled rows. */
      review?: ReviewRecord;
      reviewParsed?: boolean;
    }
  | { type: "assistant"; id: string; text: string; turnId?: string; ts?: string }
  | {
      type: "thinking";
      id: string;
      text: string;
      turnId?: string;
      startedTs: string;
      endedTs?: string;
      /** True when at least one tool call happened while this group was open —
       *  the completed label then reads "Worked for Xs" instead of "Thought
       *  for Xs", since the span covered real work, not just reasoning. */
      hadToolCall?: boolean;
      /** Whether this group is still empty AT THE POSITION IT OCCUPIES —
       *  set at push time, and cleared only by an append that lands while the
       *  group is still the trailing item (so its position is honest).
       *  `mergeToolRuns` drops such groups between tool calls, so an empty blip
       *  never fragments one logical tool run. Testing the item's current text
       *  at merge time instead would let text appended after an intervening
       *  tool call resurrect the group at its stale, too-early position. */
      openedEmpty: boolean;
    }
  | ({ type: "tool" } & ToolCallEntry)
  | { type: "toolRun"; id: string; tools: ToolCallEntry[] }
  | { type: "error"; id: string; text: string; ts?: string }
  | { type: "status"; id: string; text: string; ts?: string }
  | { type: "system_event"; id: string; text: string; agentName?: string; ts?: string }
  | {
      type: "session_break";
      id: string;
      kind: "reset" | "switch";
      carryOver?: CarryOver;
      fromMode?: string;
      toMode?: string;
      fromProvider?: string;
      toProvider?: string;
      fromAccount?: string;
      toAccount?: string;
      text?: string;
      ts?: string;
    };

/**
 * Consecutive `tool` items (no text/user message, and no turn boundary,
 * between them) collapse into one `toolRun` item — rendered as a single
 * integrated, borderless summary line (e.g. "Read 1 file, ran 2 shell
 * commands") instead of separately-bordered tool cards, matching Claude
 * Code's native terminal transcript. Even a lone tool call becomes a
 * (single-entry) `toolRun` so its look is consistent regardless of whether
 * anything ran alongside it.
 *
 * An empty/signature-only `thinking` item (no text — a redacted or
 * signature-only reasoning block, common between near-every tool call in
 * some sessions) carries no information, so it's transparent to an
 * in-progress run: it's dropped rather than splitting one logical burst of
 * tool calls into several single-tool runs. The drop tests `openedEmpty`
 * (emptiness AT CREATION, see the RenderItem field) rather than the item's
 * current text: `groupEvents` can append later text into a group that was
 * empty when it took its position, and dropping THAT would render real,
 * late-arriving reasoning at a stale, too-early spot in the transcript.
 */
export function mergeToolRuns(items: RenderItem[]): RenderItem[] {
  const out: RenderItem[] = [];
  let run: Extract<RenderItem, { type: "tool" }>[] = [];
  const flushRun = () => {
    if (run.length === 0) return;
    out.push(run.length === 1 ? { type: "toolRun", id: run[0]!.id, tools: [run[0]!] } : { type: "toolRun", id: run[0]!.id, tools: [...run] });
    run = [];
  };
  for (const item of items) {
    if (item.type === "thinking" && item.openedEmpty && run.length > 0) {
      continue;
    }
    // A run never spans a turn boundary — two tool calls from different
    // turns just happening to be adjacent (nothing else rendered between
    // them) shouldn't visually merge into one group.
    if (item.type === "tool" && (run.length === 0 || run[run.length - 1]!.turnId === item.turnId)) {
      run.push(item);
    } else {
      flushRun();
      if (item.type === "tool") run.push(item);
      else out.push(item);
    }
  }
  flushRun();
  return out;
}

/**
 * Fold the flat normalized-event stream into renderable items: consecutive
 * assistant `text` / `thinking` events collapse into one bubble, and each
 * `tool_result` attaches to its `tool_use` by `toolId`. Meta-only kinds
 * (session_init / usage / result) feed the status bar, not the list. A `status`
 * event carrying text (e.g. a stopped-turn marker) renders as a subtle note so a
 * stopped turn reads as terminal rather than truncated.
 */
/** Benign claude rate-limit heartbeats that were persisted into old transcripts
 *  before RA6 stopped emitting them — noise, not actionable throttling. */
function isBenignRateLimit(text: string): boolean {
  return /^rate limit:\s*(unknown|allowed)/i.test(text.trim());
}

export function groupEvents(events: NormalizedEvent[], seqIndex?: Map<number, string>): RenderItem[] {
  const items: RenderItem[] = [];
  // Maps a toolId to the ACTUAL tool RenderItem object (not an index) — a
  // nested (Task-bracketed) tool call lives inside another item's `children`
  // array, not in `items` itself, so an index into `items` couldn't find it
  // again for its `tool_result`. Object identity works regardless of nesting.
  type ToolItem = Extract<RenderItem, { type: "tool" }>;
  const toolRefById = new Map<string, ToolItem>();
  // Phase 6 (Decision 4) — native `Task` sub-thread bracketing. Display-only:
  // positional bracketing renders a sub-thread and never decides identity,
  // navigation, or lifecycle. Matches on toolName, NEVER toolKind (Task's
  // `toolKind` is "think", shared with the plain Think tool).
  let openTask: ToolItem | null = null;
  let openTaskTurnId: string | undefined;
  function closeOpenTask(): void {
    openTask = null;
    openTaskTurnId = undefined;
  }
  // A repeated `user` event carrying the same turnId (e.g. a cancelled queued
  // turn, whose `cancelled: true` row is now the ONLY row for that turnId —
  // there is no enqueue-time row to supersede; Decision 7) keeps the bubble at
  // its FIRST position but updates to the LATEST text/attachments (A7).
  const userIndexByTurnId = new Map<string, number>();
  // Same-turn thinking bursts merge into ONE RenderItem across intervening
  // tool_use/tool_result (a turn can reason, call a tool, then keep
  // reasoning about the result — that's still one logical "thinking" span
  // from the user's perspective). The group is closed DETERMINISTICALLY
  // inside this pure function — never by a later effect mutating the
  // memoized result (see MessageList's primary render for why that would be
  // unsound: it wouldn't survive the next `events` change, and it would
  // never resolve for a cold-loaded/replayed transcript at all).
  const thinkingOpenByTurnId = new Map<string, number>();
  function closeOpenThinking(turnId: string | undefined, ts: string) {
    if (!turnId) return;
    const openIdx = thinkingOpenByTurnId.get(turnId);
    const open = openIdx != null ? items[openIdx] : undefined;
    if (open && open.type === "thinking" && !open.endedTs) open.endedTs = ts;
    thinkingOpenByTurnId.delete(turnId);
  }
  /** Pure bookkeeping: mark the still-open thinking group of `turnId` (if any)
   *  as having spanned a tool call. Never touches control flow — tool events
   *  deliberately do NOT close the group (see the thinking case). */
  function markToolCallDuringThinking(turnId: string | undefined) {
    if (!turnId) return;
    const openIdx = thinkingOpenByTurnId.get(turnId);
    const open = openIdx != null ? items[openIdx] : undefined;
    if (open && open.type === "thinking" && !open.endedTs) open.hadToolCall = true;
  }

  for (const ev of events) {
    // Guard: a superseded (forked-away) event never renders (R3.4). The daemon
    // already excludes these from replay; this is a belt-and-suspenders filter.
    if (ev.superseded) continue;
    // Any event belonging to a DIFFERENT turn than a currently-open thinking
    // group implies that prior turn's reasoning is over (turns are strictly
    // sequential — one active turnId at a time per session) — close it before
    // handling this event, regardless of this event's own kind.
    if (ev.turnId) {
      for (const openTurnId of thinkingOpenByTurnId.keys()) {
        if (openTurnId !== ev.turnId) closeOpenThinking(openTurnId, ev.ts);
      }
      // Guard 1 (Decision 4) — an unterminated Task closes at the end of its
      // own turnId rather than swallowing every later turn's events too.
      if (openTask && ev.turnId !== openTaskTurnId) closeOpenTask();
    }
    switch (ev.kind) {
      case "user": {
        // Silent user events (subagent-ux-v2 notice turns) must not render as
        // human bubbles — they are daemon-internal turn inputs, not real messages.
        if (ev.silent) break;
        if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `u:${ev.turnId ?? ev.id}`);
        if (ev.turnId) {
          const existingIdx = userIndexByTurnId.get(ev.turnId);
          if (existingIdx != null) {
            const existing = items[existingIdx];
            if (existing && existing.type === "user") {
              const u = userReview(ev, fromWire(ev.text ?? "", ev.mentions));
              existing.text = u.text;
              existing.review = u.review;
              existing.reviewParsed = u.reviewParsed;
              existing.attachments = ev.attachments;
              existing.id = ev.id;
              existing.cancelled = ev.cancelled;
              existing.ts = ev.ts;
            }
            break;
          }
        }
        const u = userReview(ev, fromWire(ev.text ?? "", ev.mentions));
        items.push({
          type: "user",
          id: ev.id,
          text: u.text,
          ...(u.review ? { review: u.review } : {}),
          ...(u.reviewParsed ? { reviewParsed: true } : {}),
          attachments: ev.attachments,
          ts: ev.ts,
          ...(ev.turnId ? { turnId: ev.turnId } : {}),
          ...(ev.logSeq != null ? { seq: ev.logSeq } : {}),
          ...(ev.cancelled ? { cancelled: true } : {}),
        });
        if (ev.turnId) userIndexByTurnId.set(ev.turnId, items.length - 1);
        break;
      }
      case "text": {
        // A real reply closes any open thinking group for this turn (Decision 3).
        closeOpenThinking(ev.turnId, ev.ts);
        const last = items[items.length - 1];
        // Merge streaming deltas WITHIN a turn, but a new turn always starts a
        // fresh bubble — otherwise back-to-back replies (e.g. answers to several
        // queued messages, with only meta events between them) run together.
        const incomingText = ev.text ?? (ev.blocks && ev.blocks.length > 0 ? blocksToPlaceholder(ev.blocks) : "");
        if (last && last.type === "assistant" && last.turnId === ev.turnId) {
          last.text += incomingText;
          if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `a:${last.id}`);
        } else {
          items.push({ type: "assistant", id: ev.id, text: incomingText, turnId: ev.turnId, ts: ev.ts });
          if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `a:${ev.id}`);
        }
        break;
      }
      case "thinking": {
        // Empty/signature-only thinking events (no text) DO open a group: they
        // are the common case for real Claude reasoning, and dropping them here
        // meant "Thought for Xs" never rendered for such a turn at all
        // (`ThinkingBlock`'s static, non-expandable branch was unreachable).
        // The noisy case — an empty blip sitting between two tool calls, which
        // would otherwise fragment one logical tool run — is already handled
        // downstream by `mergeToolRuns`' drop-rule above.
        const openIdx = ev.turnId ? thinkingOpenByTurnId.get(ev.turnId) : undefined;
        const open = openIdx != null ? items[openIdx] : undefined;
        const incoming = ev.text ?? (ev.blocks && ev.blocks.length > 0 ? blocksToPlaceholder(ev.blocks) : "");
        // Real text arriving into a group that opened EMPTY and no longer sits
        // at the end of the feed (a tool call has rendered since) must NOT be
        // appended: that group's position is stale, so the reasoning would show
        // up EARLIER than it was actually emitted — and, being empty at
        // creation, it may also be dropped outright by `mergeToolRuns`. Start a
        // fresh group at the current position instead. The abandoned empty
        // placeholder is either merged away between tool calls or hidden by the
        // render gate (empty + never closed → nothing to show).
        const staleEmptyGroup =
          open != null &&
          open.type === "thinking" &&
          open.openedEmpty &&
          incoming.trim().length > 0 &&
          openIdx !== items.length - 1;
        if (open && open.type === "thinking" && !open.endedTs && !staleEmptyGroup) {
          // Appends even across intervening tool_use/tool_result — those cases
          // don't call closeOpenThinking, so the group stays open through them.
          open.text += incoming;
          if (open.openedEmpty && open.text.trim().length > 0) open.openedEmpty = false;
          if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `th:${open.id}`);
        } else {
          items.push({
            type: "thinking",
            id: ev.id,
            text: incoming,
            turnId: ev.turnId,
            startedTs: ev.ts,
            openedEmpty: incoming.trim().length === 0,
          });
          if (ev.turnId) thinkingOpenByTurnId.set(ev.turnId, items.length - 1);
          if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `th:${ev.id}`);
        }
        break;
      }
      case "tool_use": {
        markToolCallDuringThinking(ev.turnId);
        const toolItem: ToolItem = {
          type: "tool",
          id: ev.id,
          toolName: ev.toolName ?? "tool",
          toolInput: ev.toolInput,
          turnId: ev.turnId,
          status: ev.toolStatus,
          diffs: ev.toolDiffs,
          locations: ev.toolLocations,
          toolKind: ev.toolKind,
          ts: ev.ts,
        };
        const opensTask = isTaskName(ev.toolName);
        if (openTask) {
          // Guard 2 — a second Task opening while one is open closes the
          // first and stops nesting (never task-in-task).
          if (opensTask) {
            closeOpenTask();
            items.push(toolItem);
            openTask = toolItem;
            openTaskTurnId = ev.turnId;
          } else {
            (openTask.children ??= []).push(toolItem);
          }
        } else {
          items.push(toolItem);
          if (opensTask) {
            openTask = toolItem;
            openTaskTurnId = ev.turnId;
          }
        }
        if (ev.toolId) toolRefById.set(ev.toolId, toolItem);
        if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `t:${toolItem.id}`);
        break;
      }
      case "tool_result": {
        markToolCallDuringThinking(ev.turnId);
        const target = ev.toolId ? toolRefById.get(ev.toolId) : undefined;
        if (target) {
          if (ev.toolInput != null) target.toolInput = ev.toolInput;
          if (ev.toolResult !== undefined) {
            target.result = { content: ev.toolResult.content, isError: ev.toolResult.isError };
          }
          if (ev.toolStatus !== undefined) target.status = ev.toolStatus;
          if (ev.toolDiffs !== undefined) target.diffs = ev.toolDiffs;
          if (ev.toolLocations !== undefined) target.locations = ev.toolLocations;
          if (ev.toolKind !== undefined) target.toolKind = ev.toolKind;
          if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `t:${target.id}`);
          // A Task's OWN completed/failed result closes its bracket — this is
          // the terminal signal the research found: a subagent's tool calls
          // appear strictly between the Task's tool_use and its completed
          // tool_result (never after).
          // Closed on ANY result for the Task's own toolId, not only a
          // terminal status: an imported/cold-loaded transcript can carry
          // events with no turnId (so the end-of-turn guard never fires) and
          // an adapter may omit `status` on its terminal update — together
          // those would leave the bracket open and nest the entire rest of the
          // transcript under this Task.
          if (openTask === target) {
            closeOpenTask();
          }
        } else {
          const toolItem: ToolItem = {
            type: "tool", id: ev.id, toolName: ev.toolName ?? "tool", turnId: ev.turnId,
            result: ev.toolResult !== undefined ? { content: ev.toolResult.content, isError: ev.toolResult.isError } : undefined,
            status: ev.toolStatus, diffs: ev.toolDiffs, locations: ev.toolLocations, toolKind: ev.toolKind, ts: ev.ts,
          };
          if (openTask) (openTask.children ??= []).push(toolItem);
          else items.push(toolItem);
          if (ev.toolId) toolRefById.set(ev.toolId, toolItem);
          if (ev.logSeq != null) seqIndex?.set(ev.logSeq, `t:${toolItem.id}`);
        }
        break;
      }
      case "task_signal":
        // Harness task lifecycle payload for the daemon's task registry — never
        // rendered, and not a turn boundary (must not close an open thinking group).
        break;
      case "plan":
        // Plan snapshot (read via SessionMeta.plan) — never rendered, never a status line.
        break;
      case "error":
        closeOpenThinking(ev.turnId, ev.ts);
        items.push({ type: "error", id: ev.id, text: ev.text ?? "", ts: ev.ts });
        break;
      case "status":
        // Only surface a status marker that carries text (e.g. "Turn stopped");
        // transient/empty status signals stay meta-only. Benign claude rate-limit
        // heartbeats (RA6 stops emitting these, but old transcripts persisted
        // "rate limit: unknown"/"allowed" noise) are filtered on render too so
        // history reads clean — real throttles (rejected/throttled/queued) show.
        // The close call lives INSIDE this same condition, not unconditionally:
        // a benign heartbeat carries no visible content, so closing the open
        // thinking group on it would split one reasoning burst into
        // "Thought for Xs" + a fresh "Thinking…" with nothing rendered in
        // between to explain why — a real status (or any other event kind)
        // still closes the group as before.
        if (ev.text && !isBenignRateLimit(ev.text)) {
          closeOpenThinking(ev.turnId, ev.ts);
          items.push({ type: "status", id: ev.id, text: ev.text, ts: ev.ts });
        }
        break;
      case "mode_update":
        closeOpenThinking(ev.turnId, ev.ts);
        items.push({ type: "status", id: ev.id, text: `Mode changed${ev.modeId ? ` to ${ev.modeId}` : ""}`, ts: ev.ts });
        break;
      case "commands_update": {
        closeOpenThinking(ev.turnId, ev.ts);
        const names = (ev.commands ?? []).map((c) => c.name);
        const CAP = 8;
        const shown = names.slice(0, CAP).join(", ");
        const more = names.length > CAP ? ` (+${names.length - CAP} more)` : "";
        items.push({
          type: "status",
          id: ev.id,
          text: `${names.length} command${names.length === 1 ? "" : "s"} available${shown ? `: ${shown}${more}` : ""}`,
          ts: ev.ts,
        });
        break;
      }
      case "message_generated": {
        // FIX-B: discriminate annotation pills (ev.text set) from notification
        // pills (ev.text empty — backend sends "" for notification pills so the
        // frontend can compose the human-readable copy). Annotation pills
        // (dismiss "wake-up for X dismissed", abort "wake-up dropped; X still
        // waiting", cap warning "auto-wake paused…") carry their text directly;
        // notification pills show the agent name as a chip + a short predicate
        // that does NOT repeat the name (the chip already carries it).
        const pillText =
          ev.text && ev.text.trim().length > 0
            ? ev.text
            : ev.subagentName
              ? `paused — waiting for you`
              : "";
        // Guard: if neither text nor chip name is set, the pill is empty — skip
        // rather than pushing a blank div into the feed.
        const pillAgentName = ev.text && ev.text.trim().length > 0 ? undefined : ev.subagentName;
        if (!pillText && !pillAgentName) break;
        // Annotation pills carry their own text (ev.text set) — suppress the
        // chip so the name does not appear twice (text already names the agent).
        // Notification pills have empty ev.text — show the chip so the name
        // appears once, as the chip, beside "paused — waiting for you".
        items.push({
          type: "system_event",
          id: ev.id,
          text: pillText,
          agentName: pillAgentName,
          ts: ev.ts,
        });
        break;
      }
      case "session_break": {
        // A hard era boundary: the carried rows before it and the new
        // conversation after it never merge, so close any open group.
        closeOpenThinking(ev.turnId, ev.ts);
        items.push({
          type: "session_break",
          id: ev.id,
          kind: ev.breakKind ?? "reset",
          carryOver: ev.carryOver,
          fromMode: ev.fromMode,
          toMode: ev.toMode,
          fromProvider: ev.fromProvider,
          toProvider: ev.toProvider,
          fromAccount: ev.fromAccount,
          toAccount: ev.toAccount,
          text: ev.text,
          ts: ev.ts,
        });
        break;
      }
      default:
        // session_init / usage / result — not rendered as bubbles, but a
        // `result` event marks the turn as over, so close any open group.
        closeOpenThinking(ev.turnId, ev.ts);
        break;
    }
  }
  return items;
}

/** Persistent "agent is working" affordance pinned as the LAST item in the
 *  feed while a turn is active — the footer `StatusBar` spinner (near Stop)
 *  is easy to miss when scrolled up or glancing away from the composer; this
 *  is the same `turnActive` signal, just anchored where the eye actually
 *  lands. The dot-cycle itself lives in the shared `WorkingDots` (also used
 *  by the footer `StatusBar` when the user has scrolled away from this
 *  indicator); this component only adds the live region and the label. */
function WorkingIndicator({ label }: { label?: string }) {
  return (
    // The accessible name tracks `label`: a STATIC name on a live-region root
    // is what most assistive tech announces on change, which would suppress
    // the actual (changing) "Thinking"/"Running tool" text entirely.
    <div className="chat-working-indicator" role="status" aria-live="polite" aria-label={label ?? "Agent is working"}>
      {label ? <span className="chat-working-indicator__label">{label}</span> : null}
      <WorkingDots />
    </div>
  );
}

/** Loaded-turn count above which the "load all" escape hatch warns (R2.5). */
const LOAD_ALL_WARN_TURNS = 200;

/** Distance (px) from the TOP of the scroll container within which scrolling
 *  auto-triggers `onLoadEarlier` (infinite-scroll-upward). Deliberately the
 *  same 80px scale as the near-BOTTOM guard used by the auto-scroll effects
 *  below, so both edges feel symmetric. `onLoadAll` never auto-triggers — it
 *  is a guarded escape hatch (R2.5) and stays manual-only. */
const NEAR_TOP_PX = 80;

/** Minimum loaded item count below which the chat renders every row in normal
 *  flow (no DOM windowing). Above it, `useVirtualizer` mounts only the rows
 *  inside the viewport + overscan. Mirrors `VIRTUALIZE_MIN_LINES` for code. */
const VIRTUALIZE_MIN_ITEMS = 100;

/** Stable, order-independent key for a `RenderItem` — the same key the
 *  virtualizer's `getItemKey` uses (so the measurement cache and the prepend
 *  anchor survive an index shift), and the key each `.chat-vrow` carries. */
function itemKey(item: RenderItem): string {
  return item.type === "user" ? item.turnId ?? item.id : item.id;
}

/** Ballpark per-type row height used by `estimateSize`. `measureElement`
 *  replaces each estimate once the row actually mounts, so these only need to
 *  be close enough to keep the scrollbar sane before rows measure. */
function estimateItemSize(item: RenderItem): number {
  switch (item.type) {
    case "user":
      return 80;
    case "toolRun":
      return 120;
    case "assistant":
    case "thinking":
      return 100;
    default:
      return 48;
  }
}

interface MessageListProps {
  events: NormalizedEvent[];
  /** Optimistic user turns that are NOT queued (queued ones live in the tray). */
  pending: PendingTurn[];
  /** True while a turn is active — the trailing tool card shows a spinner. */
  turnActive?: boolean;
  /** True while the active turn is in the pre-stream "thinking" state. No
   *  longer drives any rendering choice directly (the old `ThinkingHint` that
   *  consumed it as a boolean was removed) — kept only as a dependency of the
   *  primary auto-scroll effect below, so a thinking↔responding/tool flip
   *  still re-triggers that effect. */
  thinking?: boolean;
  /** Turn-state label (e.g. "Thinking"/"Responding"/"Running tool" — no
   *  trailing ellipsis; the animated dots carry the "in progress" sense) shown
   *  next to the dots in the trailing `WorkingIndicator` (Decision 8) — computed
   *  by `ChatPane` via the shared `turnLabel` export from `StatusBar.tsx`. */
  workingLabel?: string;
  /** turnIds shown in the queued tray — filtered out of the inline chat log. */
  hiddenTurnIds?: ReadonlySet<string>;
  /** True when older history exists before the loaded window (R2.2). */
  hasMore?: boolean;
  /** True while a load-earlier / load-all fetch is in flight. */
  loadingEarlier?: boolean;
  /** Fetch + prepend the previous keyset page. May return a promise — when it
   *  does, THAT promise (not the `loadingEarlier` prop's render transitions)
   *  is what releases the internal prepend-pending state. `limit` is the page
   *  size in events (the outline asks for larger pages); omitted, the default. */
  onLoadEarlier?: (limit?: number) => void | Promise<void>;
  /** Guarded escape hatch: load the whole transcript. */
  onLoadAll?: () => void;
  onRetry?: () => void;
  /** API + session for the inline fork editor (edit an answered message). */
  api?: ApiInstance;
  sessionId?: string;
  /** Repo-image resolution context — forwarded to markdown in messages so
   *  relative, root-relative and (registered / in-root) absolute image paths resolve through the daemon's read gate (`components/chat/images`). */
  worktreeId?: string | null;
  scope?: FileScope;
  /** Edit an already-answered user turn → fork (R3.1). When provided, answered
   *  user bubbles show an Edit affordance; only enabled while the session is idle. */
  onForkTurn?: (turnId: string, message: string, attachmentIds: string[]) => Promise<void> | void;
  /** Notified whenever the tracked near-bottom state changes (the same signal
   *  that drives the jump-to-bottom button). `ChatPane` mirrors it so the
   *  footer `StatusBar` can show busy dots exactly when the in-feed
   *  `WorkingIndicator` is scrolled out of view. */
  onAtBottomChange?: (atBottom: boolean) => void;
  /** Absolute working directory — tool-call paths are shown relative to it. */
  cwd?: string;
  /** Session's slash-command/skill catalog, threaded into the fork editor's
   *  `QueuedTurnEditor` mount. */
  commands?: Command[];
  /** turnIds that came from scheduled sends — those user bubbles get a clock badge. */
  scheduledTurnIds?: string[];
  /** Opens the Previous sessions dialog (break-card "Previous sessions" link). */
  onOpenPrevious?: () => void;
  /** Element where overlays (such as the turn chain and label panel) should be portaled. */
  overlayHost?: HTMLElement | null;
  /** The outline is open or just loaded earlier turns: live trimming must not drop them. */
  onOutlineHoldTrim?: (hold: boolean) => void;
  /** Whole-chat outline skeleton and window loaders; absent or not complete: the outline covers the loaded window. */
  outlineSource?: OutlineSource;
  /** Ref where MessageNav is exposed for outer components (such as find bar or Alt+arrow navigation). */
  navRef?: MutableRefObject<MessageNav | null>;
  /** Number of user turns before the loaded window, or null if all history is loaded. */
  turnsBefore?: number | null;
  /** Whether the chat is currently viewing an older turn window away from the live edge. */
  detached?: boolean;
  /** Callback to return to the live tail from a detached window. */
  onReturnToLatest?: () => void;
  /** Bumped by the parent on every explicit return-to-latest; scrolls to the bottom once live. */
  returnSeq?: number;
  /** Detached window: append the next newer page; true when the window moved forward. */
  onLoadLater?: () => Promise<boolean>;
  /** Turn anchors containing search matches */
  hitTurns?: Set<string>;
  /** Anchor of the turn containing the current match */
  currentTurn?: string;
  /** Anchor of the turn under hover in results dropdown */
  peekTurn?: string;
  /** Sequence number of the current find match */
  currentSeq?: number;
  /** Whether find bar is currently open */
  findOpen?: boolean;
}

export function MessageList({
  events,
  pending,
  turnActive,
  thinking,
  workingLabel,
  hiddenTurnIds,
  hasMore,
  loadingEarlier,
  onLoadEarlier,
  onLoadAll,
  onRetry,
  api,
  sessionId,
  worktreeId,
  scope,
  onForkTurn,
  onAtBottomChange,
  cwd,
  commands,
  scheduledTurnIds,
  onOpenPrevious,
  overlayHost,
  onOutlineHoldTrim,
  outlineSource,
  navRef,
  turnsBefore,
  detached,
  onReturnToLatest,
  returnSeq = 0,
  onLoadLater,
  hitTurns,
  currentTurn,
  peekTurn,
  currentSeq,
  findOpen,
}: MessageListProps) {
  const scheduledTurnIdSet = useMemo(
    () => (scheduledTurnIds ? new Set(scheduledTurnIds) : null),
    [scheduledTurnIds],
  );
  // Which answered user turn (if any) this tab is editing → fork. Local to the
  // list; a fork closes the editor and the daemon truncates + re-runs (R3.1).
  const [forkEditingTurnId, setForkEditingTurnId] = useState<string | null>(null);
  // Forking is only offered when the session is idle (no turn in flight) — an
  // "answered" message (J6). Attachments/composer reuse the queued-turn editor.
  const canFork = !!onForkTurn && !!api && !!sessionId && !turnActive;
  const seqIndex = useMemo(() => new Map<number, string>(), []);
  const grouped = useMemo(() => {
    seqIndex.clear();
    return groupEvents(events, seqIndex);
  }, [events, seqIndex]);
  // The turnId of the turn that is actually running RIGHT NOW — the last
  // event carrying one, since turns are strictly sequential (one active
  // turnId at a time per session). Only meaningful while `turnActive`.
  const activeTurnId = useMemo(() => {
    if (!turnActive) return undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const id = events[i]?.turnId;
      if (id) return id;
    }
    return undefined;
  }, [events, turnActive]);
  // Queued / editing user turns render in the tray above the composer, not in
  // the log. Filter after grouping so the A7 edited-turn dedupe still applies.
  // 2.2b — the null-render thinking predicate (see the primary render's old
  // `thinking` case) is folded in here so hidden items (an unclosed mid-turn
  // thinking group, or an empty+unclosable group) produce NO row at all rather
  // than an empty padded `.chat-vrow`. This keeps `live` (below, computed as
  // `i === items.length - 1`) on the filtered list.
  const items = useMemo(() => {
    const filtered =
      hiddenTurnIds && hiddenTurnIds.size > 0
        ? grouped.filter((it) => it.type !== "user" || !it.turnId || !hiddenTurnIds.has(it.turnId))
        : grouped;
    const merged = mergeToolRuns(filtered);
    return merged.filter(
      (it) =>
        it.type !== "thinking" ||
        ((it.endedTs || !turnActive || it.turnId !== activeTurnId) && (it.endedTs || it.text.trim().length > 0)),
    );
  }, [grouped, hiddenTurnIds, turnActive, activeTurnId]);
  const bottomRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const prevPendingLenRef = useRef(pending.length);
  // Whether the user is (or was, at last scroll) near the bottom of the
  // scroll container — drives both the jump-to-bottom button's visibility
  // AND the primary scroll effect's guard below. Initializes to `true`: no
  // `scroll` event has fired at mount, and a fresh chat open should snap to
  // the live edge like today's unconditional scroll did, not render at the
  // top of history (that would be a mount-time regression).
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useRef(true);
  // `scrollTop` as of the last `scroll` event. The browser resets a scroller's
  // `scrollTop` to 0 — silently, with NO `scroll` event — when the scroller or
  // an ancestor is detached and re-inserted, which is what React does to a
  // keyed sibling that changes position (the agent/tool-panel orientation
  // flip reorders the panels). So a `scrollTop` of 0 here while this ref says
  // otherwise means "the node was moved", not "the user scrolled to the top"
  // (that would have updated this ref). See the ResizeObserver effect below.
  const lastScrollTopRef = useRef(0);
  // Read through a ref so the once-registered scroll listener below (empty
  // deps, passive) never has to re-attach when the parent passes a new
  // callback identity.
  const onAtBottomChangeRef = useRef(onAtBottomChange);
  useEffect(() => {
    onAtBottomChangeRef.current = onAtBottomChange;
  }, [onAtBottomChange]);
  /** Single writer for the near-bottom state: keeps the ref (read by the
   *  layout effects), the local state (jump-to-bottom button) and the parent
   *  notification in lockstep. */
  const applyAtBottom = useCallback((next: boolean) => {
    // Only genuine transitions propagate — a `scroll` burst that never leaves
    // the near-bottom band would otherwise re-notify the parent on every
    // event, contradicting this callback's own contract ("notified whenever
    // the tracked state CHANGES").
    if (next === atBottomRef.current) return;
    atBottomRef.current = next;
    setAtBottom(next);
    onAtBottomChangeRef.current?.(next);
  }, []);

  // Opening find clears the list's at-bottom pin without scrolling; closing never re-pins.
  // A detached window's bottom is not the live edge either, so rejoining the
  // live tail there keeps the reader's place instead of snapping to the end.
  const detachedRef = useRef(!!detached);
  detachedRef.current = !!detached;
  useEffect(() => {
    if (findOpen || detached) {
      applyAtBottom(false);
    }
  }, [findOpen, detached, applyAtBottom]);

  // An explicit return to latest (the arrow button or the find bar's "Jump to latest") bumps
  // `returnSeq`; the list lands at the bottom once the window is live. A rejoin by scrolling
  // down (loadLater) never bumps it, so it keeps the reader's place.
  const handledReturnSeqRef = useRef(returnSeq);
  useLayoutEffect(() => {
    if (detached || handledReturnSeqRef.current === returnSeq) return;
    handledReturnSeqRef.current = returnSeq;
    const container = listRef.current?.parentElement;
    if (container) container.scrollTop = container.scrollHeight;
    // While find is open the list is never pinned (see the rule above).
    if (!findOpen) applyAtBottom(true);
  }, [detached, returnSeq, findOpen, applyAtBottom]);

  // --- infinite-scroll-upward (auto "load earlier") state ---------------
  // Set the moment a load-earlier is initiated (by the scroll trigger OR the
  // manual button) and cleared once the prepended page has rendered. Doubles
  // as the in-flight guard for the auto-trigger: a burst of scroll events
  // near the top can't fan out into several overlapping fetches in the frames
  // before the `loadingEarlier` prop has propagated back down from `useChat`.
  const prependPendingRef = useRef(false);
  // Whether we've observed `loadingEarlier` go true for the pending load —
  // so a trigger the parent silently no-ops (no session / cursor) can't leave
  // a scroll-restore armed against some unrelated later growth.
  const sawLoadingRef = useRef(false);
  // Identifies the CURRENT pending load, so a stale settle callback from an
  // earlier (already-released) load can never release a later one.
  const loadTokenRef = useRef(0);
  // `scrollHeight` as of the END of the previous render, i.e. before the page
  // about to be prepended exists. Re-captured on EVERY render (not once at
  // trigger time) so height the feed gains at the BOTTOM while the fetch is in
  // flight — streaming tokens, a growing tool card — is already folded in and
  // never misattributed to the prepend. Same class of bug as the bottom-edge
  // fix in this file: never restore from a stale measurement.
  const prevScrollHeightRef = useRef(0);

  // --- DOM windowing (2.2/2.3) ------------------------------------------
  // Above `VIRTUALIZE_MIN_ITEMS` the list windows its rows through
  // `useVirtualizer`; below it, every row renders in normal flow through the
  // same `renderItem` helper. `virtualized` gates BOTH the hook's `enabled`
  // flag and the render branch, so a short chat (and every short-chat test)
  // never touches the virtualizer.
  const virtualized = items.length >= VIRTUALIZE_MIN_ITEMS;
  // The sizer div that receives `getTotalSize()` — the virtualizer's scroll
  // origin. `scrollMargin` is the distance from the scroller's content top to
  // the sizer's top (the header "load earlier" row), re-measured when the
  // header appears/disappears (`hasMore`/`loadingEarlier`).
  const sizerRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  // Key-anchor for prepend restore (2.5). While a load-earlier is pending, the
  // scroll listener keeps refreshing this with the first visible (index >= 1)
  // item's key + its on-screen offset; a layout effect applies it once the
  // prepended page lands (`items[0]`'s key changes).
  const anchorRef = useRef<{ key: string; offset: number } | null>(null);
  const prevFirstKeyRef = useRef<string | null>(null);
  // Live refs read by the once-registered scroll listener / restore effect so
  // they never re-subscribe when the values change.
  const virtualizerRef = useRef<Virtualizer<HTMLElement, Element> | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  // The fork-edited item and the item containing the DOM focus are pinned into
  // the rendered range via `rangeExtractor`, so their state (a draft, keyboard
  // focus) survives scrolling away (Decision 5).
  const forkIndex = useMemo(() => {
    if (!forkEditingTurnId) return -1;
    return items.findIndex((it) => it.type === "user" && it.turnId === forkEditingTurnId);
  }, [items, forkEditingTurnId]);
  // Track which row holds DOM focus so the rangeExtractor keeps it mounted
  // even when it scrolls out of the window (virtualizing it away would drop
  // focus). Driven by focusin/focusout, not by `items` changes.
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const onRowFocusIn = useCallback((e: React.FocusEvent) => {
    const row = (e.target as HTMLElement).closest?.("[data-row-index]") as HTMLElement | null;
    const idx = row ? Number(row.dataset.rowIndex) : -1;
    setFocusedIndex(Number.isFinite(idx) ? idx : -1);
  }, []);
  // Row indices shift on prepend / live trim: re-derive from the DOM so the pin
  // follows the focused row instead of pointing at a stale index.
  useLayoutEffect(() => {
    const el = document.activeElement as HTMLElement | null;
    const row = el?.closest?.("[data-row-index]") as HTMLElement | null;
    const idx = row ? Number(row.dataset.rowIndex) : -1;
    setFocusedIndex((prev) => (prev === -1 && idx === -1) || prev === idx ? prev : Number.isFinite(idx) ? idx : -1);
  }, [items]);
  const onRowFocusOut = useCallback((e: React.FocusEvent) => {
    const next = e.relatedTarget as HTMLElement | null;
    if (next?.closest?.("[data-row-index]")) return; // focusin will update it
    setFocusedIndex(-1);
  }, []);

  const virtualizer = useVirtualizer({
    count: items.length,
    enabled: virtualized,
    getScrollElement: () => listRef.current?.parentElement ?? null,
    getItemKey: (i) => itemKey(items[i]!),
    estimateSize: (i) => estimateItemSize(items[i]!),
    overscan: 8,
    // Lazy: TanStack only calls this when it needs the offset (mount / the
    // moment virtualization turns on), so there's no per-render O(n) reduce and
    // it always reflects the CURRENT items.
    initialOffset: () =>
      virtualized ? itemsRef.current.reduce((sum, it) => sum + estimateItemSize(it), 0) : 0,
    scrollMargin,
    // `useFlushSync` present in this version — disable it so the virtualizer
    // never forces a synchronous React flush (React 19 warnings).
    useFlushSync: false,
    rangeExtractor: (range) => {
      const idxs = defaultRangeExtractor(range);
      const set = new Set(idxs);
      if (forkIndex >= 0) set.add(forkIndex);
      if (focusedIndex >= 0) set.add(focusedIndex);
      return Array.from(set).sort((a, b) => a - b);
    },
  });
  virtualizerRef.current = virtualizer;

  const rowUiStore = useMemo(() => createRowUiStore(), []);

  // Re-measure `scrollMargin` when the header (which sits above the sizer)
  // appears or disappears, and once the sizer mounts.
  useLayoutEffect(() => {
    if (!virtualized) return;
    const scroller = listRef.current?.parentElement;
    const sizer = sizerRef.current;
    if (!scroller || !sizer) return;
    setScrollMargin(sizer.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
  }, [hasMore, loadingEarlier, virtualized]);

  // 2.6 — while pinned to the bottom, re-pin whenever the total size changes
  // (new rows measured at the bottom, an expanding tool card), so streaming
  // content keeps the live edge in view without waiting on a `scroll` event.
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (detached) return;
    if (!atBottomRef.current) return;
    const container = listRef.current?.parentElement;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [totalSize, virtualized, detached]);

  /** Clear the pending-prepend state and restore the read position.
   *
   *  Key-anchor restore (2.5): if `anchorRef` holds a key that is found in the
   *  CURRENT `items`, jump `scrollTop` to that item's (now-shifted) start plus
   *  the captured on-screen offset — pixel-identical, and immune to a
   *  same-batch bottom append (the offset is per-item, not a total-height
   *  delta). If the anchor key is no longer present (a turn-merge re-keyed it,
   *  or the load settled with nothing new), fall back to the old total-height
   *  `delta` restore. When there is no anchor at all, no restore happens.
   *
   *  Used by BOTH the settle-on-promise callback (load never rendered
   *  in-flight) and the layout effect that owns the in-flight release. */
  const releasePendingPrepend = useCallback(() => {
    prependPendingRef.current = false;
    sawLoadingRef.current = false;
    const container = listRef.current?.parentElement;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!container) return;
    if (anchor && virtualizerRef.current) {
      const idx = itemsRef.current.findIndex((it) => itemKey(it) === anchor.key);
      if (idx >= 0) {
        const [offset] = virtualizerRef.current.getOffsetForIndex(idx, "start") ?? [container.scrollTop];
        container.scrollTop = offset + anchor.offset;
        prevScrollHeightRef.current = container.scrollHeight;
        return;
      }
    }
    // Fallback: total-height delta restore (non-virtualized, or anchor key gone).
    const delta = container.scrollHeight - prevScrollHeightRef.current;
    if (delta !== 0) container.scrollTop += delta;
    prevScrollHeightRef.current = container.scrollHeight;
  }, []);

  /** 2.5 — capture the key anchor for a pending prepend: the first visible item
   *  with index >= 1 (index 0 can be re-keyed by a turn merge at a page
   *  boundary). `visible.start` already includes `scrollMargin`, so the captured
   *  offset (`container.scrollTop - visible.start`) is relative to the sizer, and
   *  `sizerTop` is NOT added back at restore time. */
  const captureAnchor = useCallback(() => {
    const container = listRef.current?.parentElement;
    if (!container || !prependPendingRef.current || !virtualizerRef.current) return;
    const visible = virtualizerRef.current.getVirtualItems().find((v) => v.index >= 1);
    if (visible && itemsRef.current[visible.index]) {
      anchorRef.current = {
        key: itemKey(itemsRef.current[visible.index]!),
        offset: container.scrollTop - visible.start,
      };
    }
  }, []);

  /** Returns the load's settle promise, or undefined when nothing started. */
  const startLoadEarlier = useCallback((limit?: number): Promise<void> | undefined => {
    if (prependPendingRef.current || loadingEarlier || !hasMore || !onLoadEarlier) return undefined;
    prependPendingRef.current = true;
    sawLoadingRef.current = false;
    // A load not started by a scroll (the outline, the button) has no anchor yet.
    captureAnchor();
    const token = ++loadTokenRef.current;
    // Settlement is observed on the triggered call ITSELF, not inferred from
    // the `loadingEarlier` prop's render transitions — a parent can
    // legitimately never render `loadingEarlier === true` (it early-returns
    // before flipping the flag when there's no session/cursor, throws first,
    // or resolves fast enough that true→false coalesces into one `false`
    // render). Any of those used to leave `prependPendingRef` set forever,
    // which permanently disabled BOTH the primary auto-scroll effect and all
    // further pagination for the rest of the session.
    const settle = () => {
      if (loadTokenRef.current !== token || !prependPendingRef.current) return;
      // If the load DID render as in-flight, the guaranteed `loadingEarlier`
      // false-edge commit owns the release (it lands with the prepended DOM);
      // releasing here would race that commit.
      if (sawLoadingRef.current) return;
      releasePendingPrepend();
    };
    // `Promise.resolve` normalizes a `void`-returning parent too, so a silent
    // no-op still settles (on the next microtask) instead of wedging.
    return Promise.resolve(onLoadEarlier(limit)).then(settle, settle);
  }, [hasMore, loadingEarlier, onLoadEarlier, releasePendingPrepend, captureAnchor]);

  // The outline's nav, cached turn nodes and the portaled chain live in one hook.
  const outline = useChatOutline({
    items,
    seqIndex,
    virtualizer,
    virtualized,
    listRef,
    rowUiStore,
    navRef,
    activeTurnId,
    turnsBefore,
    hasMore,
    loadingEarlier,
    detached,
    onLoadEarlier: onLoadEarlier ? (limit) => startLoadEarlier(limit) : undefined,
    overlayHost,
    onHoldTrim: onOutlineHoldTrim,
    hitTurns,
    currentTurn,
    peekTurn,
    currentSeq,
    source: outlineSource,
  });

  useLoadLater({ listRef, virtualizerRef, itemsRef, itemKey, detached: !!detached, onLoadLater });

  // The scroll listener is registered ONCE (empty deps, passive) — read the
  // current trigger through a ref instead of re-attaching on every prop change.
  const startLoadEarlierRef = useRef(startLoadEarlier);
  useEffect(() => {
    startLoadEarlierRef.current = startLoadEarlier;
  }, [startLoadEarlier]);

  // Track near-bottom state from real user scrolling. Recomputes `distance`
  // fresh on every `scroll` event rather than trusting a cached flag from
  // elsewhere — same rationale as the ResizeObserver path below. The same
  // listener also drives the near-TOP auto-load of the previous keyset page.
  useEffect(() => {
    const container = listRef.current?.parentElement;
    if (!container) return;
    const onScroll = () => {
      lastScrollTopRef.current = container.scrollTop;
      const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
      const near = distance < 80 && !detachedRef.current;
      applyAtBottom(near);
      if (container.scrollTop < NEAR_TOP_PX) startLoadEarlierRef.current();
      // While a load-earlier is pending, keep the key anchor current (the user
      // may keep scrolling during the fetch).
      captureAnchor();
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => container.removeEventListener("scroll", onScroll);
  }, [applyAtBottom, captureAnchor]);

  // MUST be useLayoutEffect, not useEffect: this needs to read/write layout
  // (scrollTop) before the browser paints the just-added content, so the
  // user never sees a frame at the old scroll position for content that's
  // about to be snapped to bottom.
  //
  // Guards on `atBottomRef.current` (captured from the LAST scroll event,
  // i.e. before this render's DOM mutation) rather than a fresh post-render
  // `distance` measurement: a single render that appends a lot of height (a
  // large tool card, a batched token flush) could otherwise read distance
  // >= 80 even though the user was following along right up to that append,
  // silently dropping them out of follow-mode mid-stream. `own send` (the
  // user's own optimistic bubble appearing, i.e. `pending.length` growing)
  // always snaps regardless, so sending still feels immediate.
  useLayoutEffect(() => {
    const container = listRef.current?.parentElement;
    const ownSend = pending.length > prevPendingLenRef.current;
    prevPendingLenRef.current = pending.length;
    if (!container) {
      bottomRef.current?.scrollIntoView({ block: "end" });
      return;
    }
    // A render that lands a prepended "load earlier" page belongs to the
    // scroll-restore effect below, which is the sole writer of `scrollTop`
    // for it — snapping to the bottom here first would either fight that
    // restore or overshoot past it. `ownSend` still wins: the user pressing
    // send always jumps to their own message.
    if (!ownSend && (prependPendingRef.current || detached)) return;
    if (ownSend || atBottomRef.current) {
      container.scrollTop = container.scrollHeight;
      // The scroll above doesn't fire a `scroll` event synchronously in every
      // environment (and even where it does, staying pinned at the bottom
      // should keep `atBottom` true regardless) — keep the tracked state in
      // sync so the jump-to-bottom button doesn't flash on for a frame.
      if (!atBottomRef.current) applyAtBottom(true);
    }
    // `turnActive` here so the WorkingIndicator's own appear/disappear (it
    // changes the feed's content height) re-triggers the scroll too.
  }, [items.length, pending.length, thinking, turnActive, applyAtBottom, detached]);

  // Scroll anchoring for prepended history. Declared AFTER the primary effect
  // on purpose: layout effects run in declaration order, so this is the last
  // writer of `scrollTop` for a prepend commit.
  //
  // MUST be useLayoutEffect: the shift has to be applied before the browser
  // paints, otherwise the user sees one frame where the whole transcript has
  // jumped down by the height of the newly prepended page — the classic
  // infinite-scroll-upward jump.
  //
  // Runs on EVERY render (no dep array) because its other job is keeping
  // `prevScrollHeightRef` current; the restore itself is gated on a pending
  // load that has actually been observed in flight. The OTHER release path —
  // for a load that never renders as in-flight — is the settle callback in
  // `startLoadEarlier`, which calls the same `releasePendingPrepend`.
  useLayoutEffect(() => {
    const container = listRef.current?.parentElement;
    if (!container) return;
    const firstKey = itemsRef.current.length > 0 ? itemKey(itemsRef.current[0]!) : null;
    if (loadingEarlier) {
      sawLoadingRef.current = true;
      prevFirstKeyRef.current = firstKey;
      // Fall through (no return): capture the pre-prepend `scrollHeight` so a
      // release sees the height as it was BEFORE the page about to be prepended
      // existed — the same "re-captured on every render" rule as before.
      prevScrollHeightRef.current = container.scrollHeight;
      return;
    }
    if (prependPendingRef.current) {
      // A page landing shifts every item's index; detect it by the FIRST item's
      // key changing. When it does, apply the key anchor captured on scroll
      // (or fall back to the height-delta when the anchor key is gone).
      const keyChanged = firstKey != null && prevFirstKeyRef.current != null && firstKey !== prevFirstKeyRef.current;
      if (keyChanged) {
        prevFirstKeyRef.current = firstKey;
        releasePendingPrepend();
        return;
      }
      if (sawLoadingRef.current) {
        // Was in-flight, the parent just released it, but no key change (the
        // load settled with nothing new) → release with no restore.
        prevFirstKeyRef.current = firstKey;
        releasePendingPrepend();
        return;
      }
      // Pending but never rendered in-flight → the settle callback owns the
      // release. Do NOT re-capture the pre-prepend height here: that would
      // erase the measurement the settle callback is about to restore from.
      prevFirstKeyRef.current = firstKey;
      return;
    }
    prevFirstKeyRef.current = firstKey;
    prevScrollHeightRef.current = container.scrollHeight;
  });

  // Re-scroll to bottom when the SCROLL CONTAINER's own height changes (e.g.
  // the footer below it grows/shrinks — composer auto-grow, StatusBar
  // wrapping) — but only if the user is CURRENTLY near the bottom, so a
  // growing footer never fights someone reading scrolled-up history.
  // `.chat-message-list` (this component's root, via `listRef`) is unscrolled
  // content; its parent is the `overflow-y: auto` element (`.chat-pane__body`,
  // owned by `ChatPane.tsx`). Scoped via DOM traversal from this instance's
  // own root rather than a global selector, since multiple chat panes can be
  // mounted at once (canvas/workspace mode).
  //
  // Distance-to-bottom is computed FRESH inside the ResizeObserver callback,
  // not cached from a scroll listener: streaming tokens into an existing
  // assistant bubble grows content without moving `scrollTop` and without
  // firing a `scroll` event, so a cached flag can go stale-true while the
  // user has silently drifted away from the bottom — the observer callback
  // always runs with current layout, so this read is free and always correct.
  useEffect(() => {
    const container = listRef.current?.parentElement;
    if (!container || typeof ResizeObserver === "undefined") return;
    let prevClientHeight = container.clientHeight;
    const ro = new ResizeObserver((entries?: ResizeObserverEntry[]) => {
      // Re-attached after a DOM move (e.g. the agent/tool-panel orientation
      // flip): the browser zeroed `scrollTop` without a `scroll` event, and the
      // size change of the move is what woke this observer. Put the reader
      // back where they were — the live edge if they were following it, else
      // the same offset — BEFORE the distance check below, which would
      // otherwise read the bogus 0 as "far from the bottom" and leave the
      // chat stranded at the top. The write fires a real `scroll` event, which
      // also re-syncs the tracked state and the virtualizer's own offset.
      if (container.scrollTop === 0 && lastScrollTopRef.current > 0) {
        prevClientHeight = container.clientHeight;
        container.scrollTop = atBottomRef.current ? container.scrollHeight : lastScrollTopRef.current;
        return;
      }
      const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
      // How far the scroller shrank since the last callback (footer grew in one big step, e.g. the task tray
      // opening or reduced motion). The reader was near the bottom BEFORE the shrink if `distance - shrink`
      // is small, even when the shrink alone pushed `distance` past the threshold.
      const shrink = Math.max(0, prevClientHeight - container.clientHeight);
      prevClientHeight = container.clientHeight;
      const wasNearBeforeShrink = shrink > 0 && distance - shrink < 80;
      // The scroller itself changed size (not just its content) while the
      // reader was following the live edge (per the last `scroll` event): the
      // reflow — e.g. a narrower pane after the orientation flip — grows the
      // content under a `scrollTop` that no longer reaches the bottom, so the
      // fresh `distance` alone would drop them out of follow-mode.
      const resizedWhileFollowing = atBottomRef.current && !!entries?.some((e) => e.target === container);
      if (distance < 80 || resizedWhileFollowing || wasNearBeforeShrink) {
        // Not `bottomRef.current.scrollIntoView(...)`: that walks EVERY
        // scrollable ancestor (including `overflow: hidden` boxes, which are
        // still programmatically scrollable), so an unrelated resize (a
        // workspace-canvas divider drag, a sidebar collapse) could nudge
        // ancestor scroll positions too. Scrolling just this one container
        // keeps the effect local to the chat pane.
        container.scrollTop = container.scrollHeight;
      }
    });
    ro.observe(container);
    // Also observe the list content itself: streaming tokens grow the list
    // without changing the container's own size, so container-only observation
    // misses every mid-block token append during markdown streaming.
    if (listRef.current) ro.observe(listRef.current);
    return () => ro.disconnect();
  }, []);

  // Distinct loaded turns — the "load all" hatch warns once the window is large.
  const loadedTurns = useMemo(() => {
    const ids = new Set<string>();
    for (const ev of events) if (ev.turnId) ids.add(ev.turnId);
    return ids.size;
  }, [events]);

  // The per-type row body (2.3). `i` is the index in the FILTERED `items` array
  // (not the virtual index) — that is what the `live` flag and the fork/focus
  // range pins are computed against. The wrapper `.chat-vrow` (added by the
  // caller) carries the row's key, so `renderItem` returns keyless nodes.
  const reviewProps = (item: Extract<RenderItem, { type: "user" }>) =>
    item.review
      ? {
          review: item.review,
          ...(item.reviewParsed ? { reviewParsed: true } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(item.turnId ? { turnId: item.turnId } : {}),
        }
      : {};
  const renderItem = (item: RenderItem, i: number): React.ReactNode => {
    switch (item.type) {
      case "user": {
        // A cancelled queued turn stays in history but was never processed —
        // render it muted with a marker, and never fork-editable.
        if (item.cancelled) {
          return (
            <div className="chat-user-turn chat-user-turn--cancelled" data-role="user">
              <TextMessage role="user" text={item.text} attachments={item.attachments} ts={item.ts} api={api} worktreeId={worktreeId} scope={scope} />
              <span className="chat-user-turn__cancelled" title="This message was cancelled before the agent processed it.">
                Canceled · not sent to agent
              </span>
            </div>
          );
        }
        const forkable = canFork && !!item.turnId;
        const isScheduled = !!item.turnId && !!scheduledTurnIdSet?.has(item.turnId);
        if (forkable && forkEditingTurnId === item.turnId) {
          return (
            <div className="chat-msg chat-msg--user chat-msg--forking" data-role="user">
              <QueuedTurnEditor
                api={api!}
                sessionId={sessionId!}
                turnId={item.turnId}
                initialText={item.text}
                initialAttachments={item.attachments ?? []}
                commands={commands}
                onSave={async (message, attachments) => {
                  setForkEditingTurnId(null);
                  await onForkTurn!(item.turnId!, message, attachments.map((a) => a.id));
                }}
                onDiscard={() => setForkEditingTurnId(null)}
              />
            </div>
          );
        } else if (forkable) {
          return (
            <div className="chat-user-turn">
              <TextMessage role="user" text={item.text} attachments={item.attachments} ts={item.ts} api={api} worktreeId={worktreeId} scope={scope} scheduled={isScheduled} {...reviewProps(item)} />
              <button
                type="button"
                className="chat-user-turn__edit"
                aria-label="Edit message (fork)"
                title="Edit this message and re-run from here (fork)"
                onClick={() => setForkEditingTurnId(item.turnId!)}
              >
                ✎
              </button>
            </div>
          );
        }
        return <TextMessage role="user" text={item.text} attachments={item.attachments} ts={item.ts} api={api} worktreeId={worktreeId} scope={scope} scheduled={isScheduled} findKeyPrefix={itemAnchorKey(item)} {...reviewProps(item)} />;
      }
      case "assistant":
        return <TextMessage role="assistant" text={item.text} ts={item.ts} api={api} worktreeId={worktreeId} scope={scope} rowKey={itemKey(item)} findKeyPrefix={itemAnchorKey(item)} />;
      case "thinking":
        // The null-render gate for unclosed/empty thinking groups is folded
        // into the `items` memo (2.2b), so any thinking item that reaches here
        // renders its block.
        return (
          <ThinkingBlock
            text={item.text}
            startedTs={item.startedTs}
            endedTs={item.endedTs}
            hadToolCall={item.hadToolCall}
            rowKey={itemKey(item)}
            findKeyPrefix={itemAnchorKey(item)}
            api={api}
            worktreeId={worktreeId}
            scope={scope}
          />
        );
      case "toolRun":
        // "Live" means this run is the trailing item of an active turn — any
        // tool inside it still missing a result is genuinely running (turns can
        // fire several tool calls before results land), not just the last one.
        return (
          <ToolRunSummary
            tools={item.tools}
            live={!!turnActive && i === items.length - 1}
            cwd={cwd}
            rowKey={itemKey(item)}
          />
        );
      case "error":
        return <ErrorCard text={item.text} onRetry={onRetry} />;
      case "status":
        return (
          <div className="chat-status-note" role="note">
            {item.text}
          </div>
        );
      case "system_event":
        return (
          <div className="chat-system-event" role="note">
            {item.agentName ? <span className="chat-system-event__chip">{item.agentName}</span> : null}
            {item.text}
          </div>
        );
      case "session_break":
        return (
          <SessionBreakCard
            kind={item.kind}
            carryOver={item.carryOver}
            fromMode={item.fromMode}
            toMode={item.toMode}
            fromProvider={item.fromProvider}
            toProvider={item.toProvider}
            fromAccount={item.fromAccount}
            toAccount={item.toAccount}
            text={item.text}
            ts={item.ts}
            onOpenPrevious={onOpenPrevious}
          />
        );
      default:
        return null;
    }
  };

  return (
    <RowUiStateProvider store={rowUiStore}>
    <div
      ref={listRef}
      className={`chat-message-list${virtualized ? " chat-message-list--virtual" : ""}`}
      role="feed"
      aria-label="Conversation"
    >
      {/* Header — older history is loaded AUTOMATICALLY on scrolling near the
       *  top (see the scroll listener above); this button is kept deliberately
       *  as a manual fallback, not as the primary path. The auto-trigger rides
       *  on `scroll` events, so it cannot fire in the two cases where there is
       *  nothing to scroll: a loaded window shorter than the viewport, and a
       *  container already pinned at scrollTop 0. It also doubles as the
       *  top-of-list loading affordance (reusing this file's existing
       *  "Loading…" convention) so an in-flight auto-load is visible.
       *  "Load entire history" stays manual-only — R2.5 escape hatch. */}
      {hasMore && onLoadEarlier ? (
        <div className="chat-load-earlier" aria-live="polite">
          <button
            type="button"
            className="chat-load-earlier__btn"
            onClick={() => startLoadEarlier()}
            disabled={loadingEarlier}
          >
            {loadingEarlier ? "Loading…" : "Load earlier messages"}
          </button>
          {loadedTurns > LOAD_ALL_WARN_TURNS && onLoadAll ? (
            <button
              type="button"
              className="chat-load-earlier__all"
              onClick={onLoadAll}
              disabled={loadingEarlier}
              title="Loading the entire history may be slow on very long chats."
            >
              Load entire history
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Sizer (virtualized) or inline rows (below VIRTUALIZE_MIN_ITEMS). The
       *  virtualizer is skipped below the threshold, so a short chat renders
       *  every row in normal flow through the same `renderItem`. */}
      {virtualized ? (
        <div
          ref={sizerRef}
          className="chat-vrow-sizer"
          onFocus={onRowFocusIn}
          onBlur={onRowFocusOut}
          style={{ position: "relative", height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((v) => {
            const item = items[v.index]!;
            return (
              <div
                key={itemKey(item)}
                ref={virtualizer.measureElement}
                data-index={v.index}
                data-row-index={v.index}
                data-find-anchor={itemAnchorKey(item)}
                className="chat-vrow"
                style={{ transform: `translateY(${v.start - scrollMargin}px)` }}
                role="article"
                aria-setsize={items.length}
                aria-posinset={v.index + 1}
              >
                {renderItem(item, v.index)}
              </div>
            );
          })}
        </div>
      ) : (
        items.map((item, i) => (
          <div
            key={itemKey(item)}
            data-row-index={i}
            data-find-anchor={itemAnchorKey(item)}
            className="chat-vrow chat-vrow--flow"
            role="article"
            aria-setsize={items.length}
            aria-posinset={i + 1}
          >
            {renderItem(item, i)}
          </div>
        ))
      )}

      {/* Footer — pending optimistic turns, the working indicator, and the
       *  bottom scroll sentinel. */}
      {pending.map((p) => (
        <div key={p.turnId} className="chat-pending">
          <TextMessage role="user" text={p.message} attachments={p.attachments} pending api={api} worktreeId={worktreeId} scope={scope} />
        </div>
      ))}

      {turnActive ? <WorkingIndicator label={workingLabel} /> : null}

      <div ref={bottomRef} />

      {/* Floating jump-to-bottom affordance — only needed once the scroll
       *  guard above can leave the user stranded above the live edge (Decision
       *  5). Its containing block resolves to `.chat-pane__viewport` (the
       *  non-scrolling wrapper around `.chat-pane__body`, see chat.css), so it
       *  neither scrolls away with the content it lives in nor overlaps the
       *  footer below the viewport. */}
      {!atBottom || detached ? (
        <button
          type="button"
          className="chat-jump-to-bottom"
          aria-label={detached ? "Return to latest message" : "Jump to latest message"}
          onClick={() => {
            if (detached) {
              onReturnToLatest?.();
            } else {
              const container = listRef.current?.parentElement;
              if (!container) return;
              container.scrollTop = container.scrollHeight;
              applyAtBottom(true);
            }
          }}
        >
          ↓
        </button>
      ) : null}

      {outline}
    </div>
    </RowUiStateProvider>
  );
}
