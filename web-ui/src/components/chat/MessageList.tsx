import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useVirtualizer, defaultRangeExtractor, type Virtualizer } from "@tanstack/react-virtual";
import type { ApiInstance } from "@/api";
import type { Command, FileScope, NormalizedEvent, ReviewRecord } from "@/api/types";
import { PermissionOutcomeLine } from "@/components/permissions/PermissionOutcomeLine";
import type { PendingTurn } from "@/hooks/useChat";
import type { RenderItem } from "./renderItem";
import { TurnReplies } from "@/components/comments/chat/TurnReplies";
import { TextMessage } from "./TextMessage";
import { CopyAnnouncer, MessageActions } from "./MessageActions";
import { createTurnSummaryCache, turnEndsByItemKey, type TurnSummary } from "@/lib/chatTurnSummary";
import { QueuedTurnEditor } from "./QueuedTurnEditor";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolRunSummary } from "./ToolRunSummary";
import { ErrorCard } from "./ErrorCard";
import { WorkingDots } from "./WorkingDots";
import { RowUiStateProvider, createRowUiStore } from "./rowUiState";
import { LinkContextProvider } from "@/components/links/LinkContextReact";
import type { LinkContext } from "@/lib/links/types";
import { blocksToPlaceholder, isTaskName, type ToolCallEntry } from "./toolFormat";
import { useSpawnRows } from "@/hooks/useSpawnRows";
import { SessionBreakCard } from "./SessionBreakCard";
import { fromWire } from "@/lib/mentions";
import { looksLikeReviewText, parseReviewText } from "@/components/comments/legacy/parseReviewText";
import { itemAnchorKey, type MessageNav } from "./messageNav";
import { useChatOutline } from "./useChatOutline";
import { useLoadLater } from "./useLoadLater";
import { AUTO_LOAD_MAX_ROWS, useLoadWhenHidden } from "./useLoadWhenHidden";
import { useHoldTrimAtTop } from "./useHoldTrimAtTop";
import type { OutlineSource } from "./outline/outlineSource";
import { animateScrollTop, FOLLOW_MAX_STEP_PX, followScrollTop, motionTokens, prefersReducedMotion } from "./motion/motionTokens";
import { consumeSend, hasArmedSend, playSendRise } from "./motion/sendRise";

/** A user row's text and review: the stored snapshot, else the Appendix A block parsed out of imported history. */
type UserReview = { text: string; review?: ReviewRecord; reviewParsed?: boolean };
/** Parsed imported blocks per event object, so a streaming delta re-uses the same `review` (keeps `memo` rows still). */
const parsedReviews = new WeakMap<object, { text: string; result: UserReview }>();

function userReview(ev: Pick<NormalizedEvent, "review" | "comments" | "cancelled">, text: string): UserReview {
  if (ev.cancelled) return { text };
  if (ev.review) return { text, review: ev.review };
  if (ev.comments || !looksLikeReviewText(text)) return { text };
  const hit = parsedReviews.get(ev);
  if (hit && hit.text === text) return hit.result;
  const parsed = parseReviewText(text);
  const result: UserReview = parsed ? { text: parsed.message, review: parsed.record, reviewParsed: true } : { text };
  parsedReviews.set(ev, { text, result });
  return result;
}

export type { RenderItem };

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

const isTerminalStatus = (s: ToolCallEntry["status"]): boolean => s === "completed" || s === "failed";
/** Whether this `tool_result` is the call's real end: Claude and OMP send content while it still runs. */
const endsToolCall = (ev: NormalizedEvent): boolean =>
  isTerminalStatus(ev.toolStatus) || (ev.toolResult !== undefined && ev.toolStatus === undefined);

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
              existing.comments = ev.comments;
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
          ...(ev.comments ? { comments: ev.comments } : {}),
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
          ...(ev.toolId ? { toolCallId: ev.toolId } : {}),
          ...(isTerminalStatus(ev.toolStatus) ? { resultTs: ev.ts } : {}),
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
          // A late non-terminal update (a missing status arrives as `pending`) never reopens a finished call.
          if (ev.toolStatus !== undefined && (isTerminalStatus(ev.toolStatus) || !isTerminalStatus(target.status))) {
            target.status = ev.toolStatus;
          }
          if (endsToolCall(ev)) target.resultTs = ev.ts;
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
            ...(ev.toolId ? { toolCallId: ev.toolId } : {}),
            ...(endsToolCall(ev) ? { resultTs: ev.ts } : {}),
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
        if ((ev.text && !isBenignRateLimit(ev.text)) || ev.permission) {
          closeOpenThinking(ev.turnId, ev.ts);
          items.push({
            type: "status",
            id: ev.id,
            text: ev.text ?? "",
            ...(ev.permission ? { permission: ev.permission } : {}),
            ts: ev.ts,
          });
        }
        break;
      case "mode_update":
        closeOpenThinking(ev.turnId, ev.ts);
        items.push({ type: "status", id: ev.id, text: `Mode changed${ev.modeId ? ` to ${ev.modeId}` : ""}`, ts: ev.ts });
        break;
      case "commands_update":
        // Meta-only: the slash popover reads the catalog from session meta, and
        // the agent re-announces it on every start/resume, so a row is noise.
        break;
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
/** A scroll position this close to the one we last wrote is our own write (sub-pixel rounding), not a foreign move. */
const SCROLL_OURS_PX = 2;
/** After a session opens, its content arriving and measuring is a load: `pinToBottom` snaps instead of gliding. */
const OPEN_SETTLE_MS = 1500;
/** The largest gap `pinToBottom` glides over (in viewports); beyond it the content arrived as a load and snaps. Rows
 *  arriving (the primary effect) use the smaller cap: a big batch there is a load. Growth seen only by the
 *  ResizeObserver is blocks landing (a tall diagram on a phone can pass two viewports), so it gets the larger one. */
const PIN_GLIDE_MAX_VIEWPORTS = { rows: 2, growth: 4 } as const;
/** Message rows: inline (`--flow`), pending bubbles, or virtualized inside the sizer. */
const ROW_SELECTOR = ":scope > .chat-vrow, :scope > .chat-pending, :scope > .chat-vrow-sizer > .chat-vrow";
/** Blocks a reader keeps their place by across a reflow. */
const READ_BLOCKS = "p, li, pre, h1, h2, h3, h4, h5, h6, blockquote, tr, img, figure, .chat-mermaid";

/** The first block in `row` whose bottom is below `top` (binary search: blocks are in document, i.e. visual, order). */
function firstBlockBelow(row: HTMLElement, top: number): HTMLElement | null {
  const blocks = row.querySelectorAll<HTMLElement>(READ_BLOCKS);
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid]!.getBoundingClientRect().bottom > top) hi = mid;
    else lo = mid + 1;
  }
  const el = blocks[lo];
  return el && el.getBoundingClientRect().height > 0 ? el : null;
}

/** Content offset of the reply's end: the working indicator's top while it shows, else the content end. */
function replyEndOf(list: HTMLElement | null, container: HTMLElement, withoutTail: number): number {
  const indicator = list?.querySelector<HTMLElement>(":scope > .chat-working-indicator");
  return indicator ? indicator.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop : withoutTail;
}
/** An own send's lift longer than this share of the viewport snaps the excess first (no streaking frames). */
const SEND_GLIDE_MAX_VIEWPORTS = 0.5;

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
function estimateItemSize({ item, endsTurn, blockGap }: { item: RenderItem; endsTurn: boolean; blockGap: boolean }): number {
  return estimateBaseSize(item) + (endsTurn ? END_ROW_PX : 0) - (blockGap ? BLOCK_GAP_SAVED_PX : 0);
}
/** Per-row layout facts, computed once per `items`/`turnEnds` change and read by the virtualizer and both row renderers. */
interface RowMeta {
  endsTurn: boolean;
  blockGap: boolean;
}
/** Only these item types are "blocks" (tight spacing between neighbours). Everything else — prose,
 *  user bubbles, error/status/system_event/session_break — keeps the 12px row gap. */
function isBlockItem(item: RenderItem | undefined): boolean {
  return item?.type === "toolRun" || item?.type === "thinking";
}
/** True when row `i` sits directly above another block and carries no end-of-turn action row, so its
 *  bottom gap tightens from 12px to 6px (web) / 8px (phone). Last row, prose neighbours and turn
 *  ends always keep 12px. */
function hasBlockGap(items: readonly RenderItem[], i: number, turnEnds: ReadonlyMap<string, unknown>): boolean {
  const item = items[i];
  if (!item || !isBlockItem(item) || !isBlockItem(items[i + 1])) return false;
  return !turnEnds.has(itemKey(item));
}
/** Web saving per block-gap row (12px -> 6px); phone (8px) saves 4px — the measured height replaces it. */
const BLOCK_GAP_SAVED_PX = 6;
/** End-of-turn action row, web: `.chat-actions` min-height (1.15em copy icon + 10px at the 14px base ≈ 26px) plus its 4px top margin.
 *  Phones (36px row + 4px margin = 40px) are corrected by measurement. */
const ACTIONS_ROW_PX = 26;
const ACTIONS_ROW_MARGIN_PX = 4;
const END_ROW_PX = ACTIONS_ROW_PX + ACTIONS_ROW_MARGIN_PX;
function estimateBaseSize(item: RenderItem): number {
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

const NO_IDS: ReadonlySet<string> = new Set();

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
  /** A retry is in progress: the Retry button is disabled. */
  retryBusy?: boolean;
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
  /** Whether live trimming must wait: the oldest edge is on screen at the bottom (`useHoldTrimAtTop`). */
  onTrimHoldChange?: (hold: boolean) => void;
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
  /** `toolCallId`s awaiting an approval answer. */
  pendingToolCallIds?: ReadonlySet<string> | undefined;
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
  retryBusy,
  api,
  sessionId,
  worktreeId,
  scope,
  onForkTurn,
  onAtBottomChange,
  onTrimHoldChange,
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
  pendingToolCallIds = NO_IDS,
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
  const runSpawns = useSpawnRows({ api, sessionId, items, events, turnActive, activeTurnId, pendingToolCallIds });
  // End-of-turn row data, keyed by the LAST item of each finished turn. The row
  // renders INSIDE that item's `.chat-vrow` (never a separate list item) so
  // indices, aria-posinset, fork/seqIndex and find anchors stay unchanged.
  // Finished-turn summaries are memoized across streaming deltas (the scan reruns only when a turn finishes or history changes).
  const [summarize] = useState(createTurnSummaryCache);
  const turnEnds = useMemo(
    () => turnEndsByItemKey(items, summarize(events, grouped, activeTurnId, { detached, hasMore }), itemKey),
    [summarize, events, grouped, items, activeTurnId, detached, hasMore],
  );
  const lastRowOfTurn = useMemo(() => {
    const last = new Map<string, string>();
    for (const it of items) if ("turnId" in it && it.turnId) last.set(it.turnId, itemKey(it));
    return last;
  }, [items]);
  const rowMeta = useMemo<RowMeta[]>(
    () => items.map((it, i) => ({ endsTurn: turnEnds.has(itemKey(it)), blockGap: hasBlockGap(items, i, turnEnds) })),
    [items, turnEnds],
  );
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
  /** Where the browser last clamped our position after a shrink (see `settleScroll`); cleared by our next write. */
  const clampedAtRef = useRef<number | null>(null);
  /** An own send is armed and the composer collapsed before its row landed (the viewport grew, so the browser clamped
   *  the view backwards): the position we hold with the tail until the send anchor takes over. */
  const sendHoldRef = useRef<number | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const turnActiveRef = useRef(!!turnActive);
  turnActiveRef.current = !!turnActive;
  /** The only writer of `scrollTop` for this list's own moves (pin, follow, anchor, lift, restore; every animator frame
   *  goes through it too). It records where the view was put, so `settleScroll` can tell our moves from foreign ones. */
  const writeScroll = useCallback((container: HTMLElement, top: number) => {
    container.scrollTop = top;
    lastScrollTopRef.current = container.scrollTop;
    clampedAtRef.current = null;
  }, []);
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
  // --- Send anchor (MINIMAL-UI item 7) -----------------------------------
  // An own send scrolls (a `scrollTop` tween — never a transform on this list, the jump-to-bottom button is
  // positioned against `.chat-pane__viewport`) so the new bubble's top sits at `--vs-anchor` of the viewport,
  // and `tailRef` pads the end of the list so that position is reachable: the scroll range is held at
  // `target + clientHeight`. The reply grows into the tail without moving the view. While an anchor exists it, not
  // `scrollTop = scrollHeight`, is what every bottom-pinning writer applies (`holdSendAnchor`): the tail-filled
  // bottom is not "the bottom". The view follows (the target only ratchets down the content) once the REPLY's end
  // passes the bottom edge; the trailing working indicator does not count, so it can neither push the view up nor,
  // when it goes, let it fall back. When content shrinks the tail grows back, so the view never moves backwards.
  // A user scroll sets `follow` from the usual near-bottom test; the next own send replaces the anchor. In an empty
  // chat the target is 0: the first message stays at the top and the view only follows once the content overflows.
  const detachedRef = useRef(!!detached);
  detachedRef.current = !!detached;
  /** When this session opened: until `OPEN_SETTLE_MS` later its content arriving is a load and snaps (`pinToBottom`). */
  const openedAtRef = useRef(0);
  // Declared before every follow effect, so it has run when they read it (layout effects run in order).
  useLayoutEffect(() => {
    openedAtRef.current = performance.now();
  }, [sessionId]);
  const tailRef = useRef<HTMLDivElement>(null);
  // `rowTop`: the bubble's content offset while the anchor may still be re-aimed: a viewport resize (the composer
  // emptying after the send, a footer change) recomputes `target` so the bubble still lands at `--vs-anchor`. Dropped
  // once the view follows the reply or the reader scrolls.
  const sendAnchorRef = useRef<{ target: number; follow: boolean; rowTop: number | null; rowEl?: HTMLElement } | null>(null);
  /**
   * Who moved the view, decided in one place. A position within `SCROLL_OURS_PX` of the one we last wrote
   * is ours and never changes the near-bottom state: the scroll event of our own snap can arrive after the content grew
   * again (a cold open grows in steps), and must not read the new distance as "the reader left". Any other position is
   * foreign (the reader, a navigation jump, the browser clamping): it settles the near-bottom state and the send
   * anchor's follow. Run from the scroll listener AND by every follow writer before it writes, so a foreign move whose
   * `scroll` event has not arrived yet (a turn-key jump in the same frame as a growth) is never glided back.
   * Returns whether the move was foreign.
   */
  const settleScroll = useCallback(
    (container: HTMLElement): boolean => {
      if (Math.abs(container.scrollTop - lastScrollTopRef.current) <= SCROLL_OURS_PX) return false;
      // The content shrank under our position (the working indicator going at turn end, a fence swap) and the browser
      // clamped scrollTop to the new end: nobody moved the view. Keep our last write, so the owner restores it once the
      // tail is resized (the send anchor never steps backwards or re-aims).
      // Still sitting where a clamp put it (the content may have grown back since): still not a move.
      const clamped = clampedAtRef.current;
      if (clamped != null && Math.abs(container.scrollTop - clamped) <= SCROLL_OURS_PX) return false;
      const end = container.scrollHeight - container.clientHeight;
      if (container.scrollTop < lastScrollTopRef.current && container.scrollTop >= end - 1) {
        clampedAtRef.current = container.scrollTop;
        return false;
      }
      // An armed own send (its row not landed yet) owns the position: a backward move now is the browser clamping to the
      // old end as the composer collapses (a viewport-height change), even if the row already grew the content. Keep the
      // pre-send position, so the landing restores it before paint.
      const sid = sessionIdRef.current;
      if (sid && hasArmedSend(sid) && container.scrollTop < lastScrollTopRef.current) {
        clampedAtRef.current = container.scrollTop;
        return false;
      }
      lastScrollTopRef.current = container.scrollTop;
      clampedAtRef.current = null;
      sendHoldRef.current = null; // the reader moved: nothing to hold for the send any more
      const near = container.scrollHeight - container.scrollTop - container.clientHeight < 80 && !detachedRef.current;
      applyAtBottom(near);
      // A move away from the anchored view: follow only while near the bottom.
      const anchor = sendAnchorRef.current;
      if (anchor && Math.abs(container.scrollTop - anchor.target) >= 1) {
        anchor.follow = near;
        anchor.rowTop = null;
        if (near) anchor.target = container.scrollTop;
      }
      return true;
    },
    [applyAtBottom],
  );
  // True while the anchor tween runs: the bottom-pinning writers and the near-bottom tracking stand down so they
  // neither fight the tween nor flash the jump-to-bottom button.
  const scrollTweenRef = useRef(false);
  const cancelTweenRef = useRef<(() => void) | null>(null);
  // Armed by an own send: the first reply row after it rises in (`--vs-dur-reply`, `--vs-rise-reply`).
  const replyArmedRef = useRef<{ fromLen: number } | null>(null);
  /** User rows seen by the primary scroll effect (detects an own send that lands as an event). */
  const prevUserCountRef = useRef(0);
  /** Size the tail so `scrollHeight >= target + clientHeight`, first ratcheting a following anchor's target down to
   *  keep the reply's end (not the working indicator's) in view. */
  const syncSendTail = useCallback(() => {
    const tail = tailRef.current;
    const container = listRef.current?.parentElement;
    if (!tail || !container) return;
    const anchor = sendAnchorRef.current;
    const current = tail.offsetHeight;
    let next = 0;
    if (anchor) {
      const withoutTail = container.scrollHeight - current;
      const replyEnd = replyEndOf(listRef.current, container, withoutTail);
      if (anchor.follow && replyEnd > anchor.target + container.clientHeight) {
        anchor.target = Math.ceil(replyEnd - container.clientHeight);
        anchor.rowTop = null;
      }
      next = Math.max(0, Math.ceil(anchor.target + container.clientHeight - withoutTail));
    } else if (sendHoldRef.current != null) {
      next = Math.max(0, Math.ceil(sendHoldRef.current + container.clientHeight - (container.scrollHeight - current)));
    }
    if (tail.style.height !== `${next}px`) tail.style.height = `${next}px`;
  }, []);
  /** An own send owns the scroll position: armed (its row not landed yet), held across a composer collapse, or its
   *  lift running. The width-change reflow and the block hold stand down meanwhile. */
  const sendInFlight = useCallback((): boolean => {
    const sid = sessionIdRef.current;
    return (!!sid && hasArmedSend(sid)) || sendHoldRef.current != null || scrollTweenRef.current;
  }, []);
  // The first row in view and its offset from the viewport top, kept current on every scroll: after a width change
  // reflows the text, the reader who is not at the tail is put back on that same row.
  // Held by KEY too (row index + block index): a clamp can make the virtualizer unmount the element, and the row is
  // then found again (scrolled to if needed) instead of the place being lost.
  const visibleRowRef = useRef<{
    el: HTMLElement;
    offset: number;
    height: number;
    rowIndex: number | null;
    blockIndex: number;
  } | null>(null);
  /** The scroller width the reader's place was last taken at (set by the ResizeObserver). A scroll event at any other
   *  width is the browser clamping the old `scrollTop` into the reflowed (shorter) page before the observer runs:
   *  it is not the reader, so it neither moves the held place nor settles near-bottom. */
  const observedWidthRef = useRef<number | null>(null);
  const captureVisibleRow = useCallback((container: HTMLElement) => {
    const list = listRef.current;
    if (!list) return;
    const top = container.getBoundingClientRect().top;
    // The row at the top edge (virtualized rows sit in the sizer and need not be in visual order)...
    let row: HTMLElement | null = null;
    let rowTop = Infinity;
    for (const el of Array.from(list.querySelectorAll<HTMLElement>(ROW_SELECTOR))) {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.bottom > top && r.top < rowTop) {
        row = el;
        rowTop = r.top;
      }
    }
    if (!row) return;
    // ...then the block inside it: a reply is one row thousands of px tall, and its blocks reflow at different rates,
    // so a row-level offset would land on other text after the width change.
    const block = firstBlockBelow(row, top);
    const el = block ?? row;
    const r = el.getBoundingClientRect();
    const idx = row.getAttribute("data-row-index");
    visibleRowRef.current = {
      el,
      offset: r.top - top,
      height: r.height,
      rowIndex: idx != null ? Number(idx) : null,
      blockIndex: block ? Array.prototype.indexOf.call(row.querySelectorAll(READ_BLOCKS), block) : -1,
    };
  }, []);
  /** The held block now: the same element if still mounted, else found again by row index + block index. */
  const resolveHeld = useCallback((seen: NonNullable<typeof visibleRowRef.current>): HTMLElement | null => {
    if (seen.el.isConnected) return seen.el;
    if (seen.rowIndex == null) return null;
    const row = listRef.current?.querySelector<HTMLElement>(`.chat-vrow[data-row-index="${seen.rowIndex}"]`);
    if (!row) return null;
    if (seen.blockIndex < 0) return row;
    return row.querySelectorAll<HTMLElement>(READ_BLOCKS)[seen.blockIndex] ?? row;
  }, []);
  /**
   * The scroller's width changed (phone <-> desktop, a pane resize): text reflowed, so every stored offset is stale.
   * A following send anchor is re-derived from the new geometry (the bubble at `--vs-anchor`, or the reply's end
   * once it reaches the bottom edge) and the tail shrinks to it; an anchor nobody follows is dropped (its tail would
   * leave blank space); a reader elsewhere is put back on the row they were reading.
   */
  const reflowAfterWidthChange = useCallback((container: HTMLElement) => {
    const anchor = sendAnchorRef.current;
    if (anchor) {
      const follow = anchor.follow;
      cancelTweenRef.current?.(); // a cancelled glide would read as "left the tail": keep the follow state
      anchor.follow = follow;
    }
    if (anchor?.follow && !detachedRef.current) {
      const tail = tailRef.current;
      const withoutTail = container.scrollHeight - (tail?.offsetHeight ?? 0);
      const replyEnd = replyEndOf(listRef.current, container, withoutTail);
      const bubbleTop = anchor.rowEl?.isConnected
        ? anchor.rowEl.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
        : null;
      const byBubble = bubbleTop != null ? Math.round(bubbleTop - container.clientHeight * motionTokens().anchor) : 0;
      anchor.target = Math.max(0, byBubble, Math.ceil(replyEnd - container.clientHeight));
      anchor.rowTop = anchor.rowTop != null && bubbleTop != null ? bubbleTop : null;
      syncSendTail();
      writeScroll(container, anchor.target);
      return;
    }
    const seen = visibleRowRef.current;
    if (anchor) sendAnchorRef.current = null;
    syncSendTail();
    if (atBottomRef.current && !detachedRef.current) {
      writeScroll(container, container.scrollHeight);
    } else if (seen) {
      // Re-derived from the held block's key every time, never from the (possibly clamped) scrollTop.
      const restore = (): boolean => {
        const el = resolveHeld(seen);
        if (!el) {
          // Unmounted by the virtualizer (the clamp moved the window away): bring its row back first.
          if (seen.rowIndex != null && virtualizerRef.current) {
            virtualizerRef.current.scrollToIndex(seen.rowIndex, { align: "start" });
            lastScrollTopRef.current = container.scrollTop; // ours: the re-apply loop keeps going
          }
          return false;
        }
        const r = el.getBoundingClientRect();
        const elTop = r.top - container.getBoundingClientRect().top + container.scrollTop;
        // Cut by the top edge: keep the same FRACTION of it above the edge (its height changed with the width).
        const offset = seen.offset < 0 && seen.height > 0 ? (seen.offset * r.height) / seen.height : seen.offset;
        writeScroll(container, Math.max(0, Math.round(elTop - offset)));
        return true;
      };
      restore();
      // Virtualized rows re-measure after this callback and shift: re-apply until the place holds for two frames
      // (at most 8) unless something else (the reader, a jump) moved the view meanwhile.
      let frames = 8;
      let stable = 0;
      let last = container.scrollTop;
      const again = () => {
        if (sendInFlight()) return; // an own send took the position over
        if (Math.abs(container.scrollTop - lastScrollTopRef.current) > SCROLL_OURS_PX) return;
        const found = restore();
        stable = found && Math.abs(container.scrollTop - last) < 1 ? stable + 1 : 0;
        last = container.scrollTop;
        if (stable < 2 && --frames > 0) requestAnimationFrame(again);
      };
      requestAnimationFrame(again);
    }
    lastScrollTopRef.current = container.scrollTop; // the reflowed position is ours
  }, [syncSendTail, writeScroll, resolveHeld, sendInFlight]);
  /** Near-bottom from the actual geometry (the jump button shows whenever this is false). */
  const refreshAtBottom = useCallback(
    (container: HTMLElement) => {
      applyAtBottom(container.scrollHeight - container.scrollTop - container.clientHeight < 80 && !detachedRef.current);
    },
    [applyAtBottom],
  );
  /** The view left the tail on purpose (a find / outline / turn jump, or a cancelled follow): stop following until the
   *  reader scrolls back near the bottom (the scroll listener's near-bottom test) or sends again. */
  const leaveTail = useCallback(() => {
    const anchor = sendAnchorRef.current;
    if (anchor) {
      anchor.follow = false;
      anchor.rowTop = null;
    }
  }, []);
  /** A navigation jump is about to move the view: end any follow / lift first and leave the live edge at once, so a
   *  growth seen before the jump's `scroll` event can never glide it back. Its scroll event then settles the state. */
  const onNavigate = useCallback(() => {
    cancelTweenRef.current?.();
    leaveTail();
    applyAtBottom(false);
  }, [leaveTail, applyAtBottom]);
  /** A navigation jump just wrote the view: adopt that position as the view's (the reader asked for it) before any
   *  observer of the same task reads it. Without this a jump to scrollTop 0 looked like a DOM move's silent reset and
   *  the re-attach restore put the old position back. It stays foreign in kind: near-bottom is settled
   *  from it, and nothing re-arms a follow. */
  const onNavigated = useCallback(() => {
    const container = listRef.current?.parentElement;
    if (!container) return;
    lastScrollTopRef.current = container.scrollTop;
    clampedAtRef.current = null;
    sendHoldRef.current = null;
    refreshAtBottom(container);
    // A jump that did not move the view fires no scroll event; the content may still grow (or the tail shrink) in this
    // frame: decide near-bottom again from the geometry on the next one.
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => refreshAtBottom(container));
  }, [refreshAtBottom]);
  /**
   * Smooth line scroll (M11): while a turn is live (and motion is allowed), a follow step a reply's new line makes
   * eases toward the new end (`followScrollTop` with `--vs-follow-tau`) instead of snapping a line at a time. It runs
   * in the one tween slot (`scrollTweenRef`), so the other writers stand down while it runs and it re-reads its target
   * every frame; a gap over 48px inside it becomes the capped glide. Returns the time constant, or null (snap).
   */
  const smoothFollowTau = useCallback((): number | null => {
    if (!turnActiveRef.current || prefersReducedMotion() || typeof requestAnimationFrame !== "function") return null;
    const tau = motionTokens().followTau;
    return tau > 0 ? tau : null;
  }, []);
  /** The follow was cancelled: settle the near-bottom state from the foreign position. A view the browser zeroed by
   *  moving the scroller in the DOM (no reader can scroll to 0 within a frame) is left to the re-attach restore. */
  const settleAfterCancel = useCallback(
    (container: HTMLElement): boolean => {
      if (container.scrollTop === 0 && lastScrollTopRef.current > SCROLL_OURS_PX) return false;
      settleScroll(container);
      return true;
    },
    [settleScroll],
  );
  /** Starts a follow glide in the one tween slot (the other writers stand down while it runs). `onCancel` runs when the
   *  reader or another writer moved the view. */
  const startFollow = useCallback(
    (container: HTMLElement, to: () => number, tau: number | null, onCancel: () => void) => {
      scrollTweenRef.current = true;
      cancelTweenRef.current = followScrollTop(
        container,
        to,
        (arrived) => {
          scrollTweenRef.current = false;
          cancelTweenRef.current = null;
          if (!arrived) onCancel();
        },
        (top) => writeScroll(container, top),
        tau ?? undefined,
      );
    },
    [writeScroll],
  );
  /** While a send anchor exists, the bottom-pinning writers apply this instead of `scrollTop = scrollHeight`.
   *  Returns false when there is no anchor (the ordinary rules apply). */
  const holdSendAnchor = useCallback((container: HTMLElement): boolean => {
    const anchor = sendAnchorRef.current;
    if (!anchor) return false;
    settleScroll(container); // a foreign move not yet seen by the scroll listener decides `follow` first
    syncSendTail();
    if (anchor.follow && !detachedRef.current && Math.abs(container.scrollTop - anchor.target) >= 1) {
      const tau = anchor.target > container.scrollTop ? smoothFollowTau() : null;
      if ((anchor.target - container.scrollTop > FOLLOW_MAX_STEP_PX || tau != null) && !scrollTweenRef.current) {
        // A whole block landed at once (a diagram, an html card), or a paced line: glide instead of a one-frame jump.
        // The glide re-reads the target per frame, so height that lands a frame later only lengthens it. Cancelled (a
        // reader or a find / outline jump moved the view): the tail is left.
        startFollow(container, () => sendAnchorRef.current?.target ?? container.scrollTop, tau, () => {
          if (settleAfterCancel(container)) leaveTail();
        });
        return true;
      }
      writeScroll(container, anchor.target);
    }
    return true;
  }, [syncSendTail, leaveTail, settleScroll, settleAfterCancel, smoothFollowTau, startFollow, writeScroll]);
  /**
   * No send anchor, the reader at the live edge (`atBottomRef`): keep them there. A whole block landing at once (a
   * code block, a diagram) glides at the capped follow speed instead of a one-frame jump; a small step snaps. Used
   * for every stream, an own send's or not (a turn started on another device, a subagent wake), so a block that
   * lands without a `scroll` event never leaves the view stalled with the jump button hidden. Every gap
   * over 48px glides (live turn or not: a message from elsewhere, a diagram rendering just after the turn) unless it
   * is a load: the session still opening (`OPEN_SETTLE_MS`) or a gap past `PIN_GLIDE_MAX_VIEWPORTS[source]` (a replay
   * batch), which must not crawl, so it snaps.
   */
  const pinToBottom = useCallback((container: HTMLElement, source: keyof typeof PIN_GLIDE_MAX_VIEWPORTS) => {
    // A foreign move whose scroll event has not arrived yet (a turn-key jump in the frame the content grew) wins.
    if (settleScroll(container) && !atBottomRef.current) return;
    const end = () => Math.max(0, container.scrollHeight - container.clientHeight);
    const gap = end() - container.scrollTop;
    const maxGlide = container.clientHeight * PIN_GLIDE_MAX_VIEWPORTS[source];
    const opening = performance.now() - openedAtRef.current < OPEN_SETTLE_MS;
    const tau = !opening && gap > 0.5 && gap <= FOLLOW_MAX_STEP_PX ? smoothFollowTau() : null;
    if (!opening && (gap > FOLLOW_MAX_STEP_PX || tau != null) && gap <= maxGlide && !scrollTweenRef.current) {
      // Cancelled by the reader or another writer: settle the near-bottom state (and the jump button) from there.
      startFollow(container, end, tau, () => settleAfterCancel(container));
      return;
    }
    writeScroll(container, container.scrollHeight);
  }, [settleScroll, settleAfterCancel, smoothFollowTau, startFollow, writeScroll]);
  /**
   * "Jump to latest" (the arrow, the find bar's button): an own write that lands AT the live edge, so it also re-arms
   * what a cancelled glide or a jump switched off. With a send anchor its follow is set again and the target re-aimed
   * on the reply's end (`syncSendTail` ratchets it), so the reply is followed from here; without one, the bottom pin
   * owns it (`atBottom`). Own writes never re-arm by themselves (`settleScroll` only judges foreign moves), so this
   * must.
   */
  const jumpToLatest = useCallback(
    (container: HTMLElement) => {
      cancelTweenRef.current?.();
      const anchor = sendAnchorRef.current;
      if (anchor && !detachedRef.current) {
        anchor.follow = true;
        anchor.rowTop = null;
        const withoutTail = container.scrollHeight - (tailRef.current?.offsetHeight ?? 0);
        anchor.target = Math.max(anchor.target, Math.ceil(replyEndOf(listRef.current, container, withoutTail) - container.clientHeight));
        syncSendTail();
        writeScroll(container, anchor.target);
      } else {
        writeScroll(container, container.scrollHeight);
      }
    },
    [syncSendTail, writeScroll],
  );

  // Opening find clears the list's at-bottom pin without scrolling; closing never re-pins.
  // A detached window's bottom is not the live edge either, so rejoining the
  // live tail there keeps the reader's place instead of snapping to the end.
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
    if (container) jumpToLatest(container);
    // While find is open the list is never pinned (see the rule above).
    if (!findOpen) applyAtBottom(true);
  }, [detached, returnSeq, findOpen, applyAtBottom, jumpToLatest]);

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
    estimateSize: (i) => estimateItemSize({ item: items[i]!, ...rowMeta[i]! }),
    overscan: 8,
    // Lazy: TanStack only calls this when it needs the offset (mount / the
    // moment virtualization turns on), so there's no per-render O(n) reduce and
    // it always reflects the CURRENT items.
    initialOffset: () =>
      virtualized ? itemsRef.current.reduce(
            (sum, it, i) => sum + estimateItemSize({ item: it, ...rowMeta[i]! }),
            0,
          ) : 0,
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
    syncSendTail();
    if (scrollTweenRef.current) return;
    const container = listRef.current?.parentElement;
    if (!container) return;
    if (holdSendAnchor(container)) return;
    settleScroll(container);
    if (!atBottomRef.current) return;
    // A live reply's line steps ease (smooth line scroll); anything else snaps here, as before.
    const gap = container.scrollHeight - container.clientHeight - container.scrollTop;
    if (gap > 0.5 && gap <= FOLLOW_MAX_STEP_PX && smoothFollowTau() != null) pinToBottom(container, "growth");
    else writeScroll(container, container.scrollHeight);
  }, [totalSize, virtualized, detached, syncSendTail, holdSendAnchor, settleScroll, smoothFollowTau, pinToBottom, writeScroll]);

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
        writeScroll(container, offset + anchor.offset);
        prevScrollHeightRef.current = container.scrollHeight;
        return;
      }
    }
    // Fallback: total-height delta restore (non-virtualized, or anchor key gone).
    const delta = container.scrollHeight - prevScrollHeightRef.current;
    if (delta !== 0) writeScroll(container, container.scrollTop + delta);
    prevScrollHeightRef.current = container.scrollHeight;
  }, [writeScroll]);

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
    onNavigate,
    onNavigated,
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
  useLoadWhenHidden({ events, visibleCount: items.length, hasMore, loadingEarlier, startLoadEarlier });
  useHoldTrimAtTop({ listRef, atBottomRef, events, items, seqIndex, topPx: NEAR_TOP_PX, onHold: onTrimHoldChange });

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
      // The browser clamping the old position into a page a width change just shortened (scroll events run before
      // the ResizeObserver): leave the held place and near-bottom state to `reflowAfterWidthChange`.
      if (observedWidthRef.current != null && container.clientWidth !== observedWidthRef.current && !sendInFlight()) return;
      // Ours (the position we last wrote, e.g. a pin's event arriving after the content grew again) changes nothing;
      // a foreign position settles the near-bottom state and the anchor's follow.
      settleScroll(container);
      captureVisibleRow(container);
      if (container.scrollTop < NEAR_TOP_PX) startLoadEarlierRef.current();
      // While a load-earlier is pending, keep the key anchor current (the user
      // may keep scrolling during the fetch).
      captureAnchor();
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => container.removeEventListener("scroll", onScroll);
  }, [settleScroll, captureAnchor, captureVisibleRow, sendInFlight]);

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
    const pendingGrew = pending.length > prevPendingLenRef.current;
    prevPendingLenRef.current = pending.length;
    // The user's own message can also land as the daemon's `user` event before the HTTP reply (then no optimistic
    // bubble is ever added): a new user row while ChatPane has an own send armed counts as the same own send.
    const all = itemsRef.current;
    let lastUserIdx = -1;
    let userCount = 0;
    for (let i = 0; i < all.length; i++) {
      if (all[i]!.type === "user") {
        userCount++;
        lastUserIdx = i;
      }
    }
    const userGrew = userCount > prevUserCountRef.current;
    prevUserCountRef.current = userCount;
    const eventSend = !pendingGrew && userGrew && !!sessionId && hasArmedSend(sessionId);
    const ownSend = pendingGrew || eventSend;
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
    if (ownSend) {
      const rows = eventSend ? null : listRef.current?.querySelectorAll<HTMLElement>(":scope > .chat-pending");
      const row = eventSend
        ? (listRef.current?.querySelector<HTMLElement>(`[data-row-index="${lastUserIdx}"]`) ?? null)
        : rows && rows.length > 0
          ? rows[rows.length - 1]!
          : null;
      if (row) {
        // Anchor the new bubble (see `sendAnchorRef`): pad, then tween to it; the bubble rises in place once the
        // tween has settled (M4, `sendRise.ts`).
        // Where the reader was before this send's layouts: a composer that collapsed in an earlier layout of this same
        // frame (a prompt that wrapped to 2 lines: the viewport grew 24px) already made the browser clamp the view
        // back, and the row landing since means the view is no longer at the end, so the observer's hold never saw it.
        // Read it, and cancel a running follow (the previous reply's line scroll), while the send is still armed: the
        // cancel settles the scroll, and once consumed that clamp read as the reader's move and replaced `before`, so
        // the lift started from the clamp, 128px back.
        const before = lastScrollTopRef.current;
        cancelTweenRef.current?.();
        if (sessionId) consumeSend(sessionId);
        const rowTop = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
        const target = Math.max(0, Math.round(rowTop - container.clientHeight * motionTokens().anchor));
        sendAnchorRef.current = { target, follow: true, rowTop, rowEl: row };
        sendHoldRef.current = null; // the anchor's tail takes over the collapse hold
        replyArmedRef.current = { fromLen: items.length };
        syncSendTail();
        // A send's first step is never backward: start the lift from there (the tail already reaches `target`, which
        // is at or past it).
        if (container.scrollTop < before - 1 && target >= before) writeScroll(container, before);
        const by = target - container.scrollTop;
        playSendRise(row, by);
        scrollTweenRef.current = true;
        // A long lift (the view far above the tail, e.g. after a find jump) snaps to within half a viewport of the
        // anchor and glides the rest, so no frame streaks hundreds of pixels (the duration and ease stay the tween's).
        const maxGlide = container.clientHeight * SEND_GLIDE_MAX_VIEWPORTS;
        if (Math.abs(by) > maxGlide && !prefersReducedMotion()) writeScroll(container, target - Math.sign(by) * maxGlide);
        cancelTweenRef.current = animateScrollTop(
          container,
          () => sendAnchorRef.current?.target ?? target,
          (arrived) => {
            scrollTweenRef.current = false;
            cancelTweenRef.current = null;
            if (!arrived) {
              // The reader or a jump moved the view mid-lift: theirs decides.
              settleScroll(container);
              leaveTail();
              return;
            }
            const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
            applyAtBottom(distance < 80 && !detachedRef.current);
          },
          (top) => writeScroll(container, top),
        );
        return;
      }
      // No row to anchor (a virtualized list has not mounted the new row yet): the send still ends here, with the
      // jump to the bottom below. Left armed, every later upward move would read as a clamp and be put back.
      if (sessionId) consumeSend(sessionId);
    }
    if (scrollTweenRef.current) return;
    if (!ownSend && holdSendAnchor(container)) return;
    if (!ownSend) settleScroll(container); // a foreign move not yet seen by the listener decides first
    if (ownSend || atBottomRef.current) {
      if (ownSend || detached) writeScroll(container, container.scrollHeight);
      else pinToBottom(container, "rows");
      // The scroll above doesn't fire a `scroll` event synchronously in every
      // environment (and even where it does, staying pinned at the bottom
      // should keep `atBottom` true regardless) — keep the tracked state in
      // sync so the jump-to-bottom button doesn't flash on for a frame.
      if (!atBottomRef.current) applyAtBottom(true);
    }
    // `turnActive` here so the WorkingIndicator's own appear/disappear (it
    // changes the feed's content height) re-triggers the scroll too.
  }, [items.length, pending.length, thinking, turnActive, applyAtBottom, detached, sessionId, syncSendTail, holdSendAnchor, leaveTail, pinToBottom, settleScroll, writeScroll]);

  // The first reply row after an own send rises in (`--vs-rise-reply` over `--vs-dur-reply`, `--vs-ease-out`;
  // reduced motion: opacity only). `translate` (not `transform`) so a virtualized row keeps its own offset.
  useLayoutEffect(() => {
    const armed = replyArmedRef.current;
    if (!armed || items.length <= armed.fromLen) return;
    const last = items[items.length - 1]!;
    if (last.type === "user") return;
    replyArmedRef.current = null;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row-index="${items.length - 1}"]`);
    if (!el || typeof el.animate !== "function") return;
    const t = motionTokens();
    if (prefersReducedMotion()) {
      el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.durReduced, easing: "linear" });
      return;
    }
    el.animate(
      [
        { opacity: 0, translate: `0 ${t.riseReply}` },
        { opacity: 1, translate: "0 0" },
      ],
      { duration: t.durReply, easing: t.easeOut },
    );
  }, [items]);

  // Never leave a tween running against an unmounted list.
  useEffect(() => () => cancelTweenRef.current?.(), []);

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
    observedWidthRef.current = container.clientWidth;
    let observedBoxWidth = container.offsetWidth;
    const ro = new ResizeObserver((entries?: ResizeObserverEntry[]) => {
      if (container.clientWidth !== observedWidthRef.current) {
        observedWidthRef.current = container.clientWidth;
        // Only the scrollbar came or went (the box kept its width): a send anchor keeps holding the view (dropping it
        // let the next shrink at the end clamp the view back 2px). The 6px of reflow is not a move.
        const scrollbarOnly = container.offsetWidth === observedBoxWidth;
        observedBoxWidth = container.offsetWidth;
        // An own send in flight (armed, held, or its lift running) owns the position: a width change in its frames is
        // the scrollbar appearing as the new row makes the chat overflow, next to the composer collapse. The held-block
        // re-derive would adopt the clamped position as ours: fall through to the send's own handling.
        if (!sendInFlight() && !(scrollbarOnly && sendAnchorRef.current)) {
          prevClientHeight = container.clientHeight;
          reflowAfterWidthChange(container);
          return;
        }
      }
      // The viewport resized while the send anchor can still be re-aimed: keep the bubble at `--vs-anchor` of the
      // NEW height (the running tween reads the target per frame).
      const anchor = sendAnchorRef.current;
      if (anchor?.rowTop != null && container.clientHeight !== prevClientHeight) {
        anchor.target = Math.max(0, Math.round(anchor.rowTop - container.clientHeight * motionTokens().anchor));
      }
      // The viewport grew (a send's composer collapsing) or the content shrank, and the browser clamped the view to the
      // end. While an own send is in charge (armed, or its anchor holds the view) that is not a move: grow the tail and
      // put the position back before paint, so a send never steps backward. An armed send whose
      // row has not landed has no anchor yet, so the hold (`sendHoldRef`) sizes the tail until the anchor takes over.
      const sid = sessionIdRef.current;
      const armed = !!sid && hasArmedSend(sid);
      if (sendHoldRef.current != null && (!armed || anchor)) sendHoldRef.current = null;
      const own = lastScrollTopRef.current;
      const clamped =
        (armed || !!anchor) &&
        container.scrollTop < own - 1 &&
        (container.scrollTop >= container.scrollHeight - container.clientHeight - 1 ||
          (clampedAtRef.current != null && Math.abs(container.scrollTop - clampedAtRef.current) <= 1));
      if (clamped && !anchor) sendHoldRef.current = own;
      syncSendTail();
      if (clamped && own <= container.scrollHeight - container.clientHeight + 1) writeScroll(container, own);
      if (scrollTweenRef.current) return;
      // Re-attached after a DOM move (e.g. the agent/tool-panel orientation
      // flip): the browser zeroed `scrollTop` without a `scroll` event, and the
      // size change of the move is what woke this observer. Put the reader
      // back where they were — the live edge if they were following it, else
      // the same offset — BEFORE the distance check below, which would
      // otherwise read the bogus 0 as "far from the bottom" and leave the
      // chat stranded at the top. The write fires a real `scroll` event, which
      // also re-syncs the tracked state and the virtualizer's own offset.
      // Only the scroller's OWN box changing size counts as that signal: growth inside the list alone never moves the
      // scroller in the DOM, and a jump to the first row (scrollTop 0) in a growth frame was mistaken for a move and
      // reverted.
      const ownBoxChanged = !!entries?.some((e) => e.target === container);
      if (ownBoxChanged && container.scrollTop === 0 && lastScrollTopRef.current > 0) {
        prevClientHeight = container.clientHeight;
        writeScroll(container, atBottomRef.current ? container.scrollHeight : lastScrollTopRef.current);
        return;
      }
      if (holdSendAnchor(container)) {
        prevClientHeight = container.clientHeight;
        // An anchor nobody follows (a nav jump ended the follow, even one that did not move the view) holds the view
        // while the reply grows below it with no scroll event: near-bottom is re-derived from the geometry, so the
        // "Jump to latest" button shows once the reply leaves the reader behind.
        if (!sendAnchorRef.current?.follow) refreshAtBottom(container);
        return;
      }
      // A foreign move whose scroll event has not arrived yet decides the near-bottom state first.
      settleScroll(container);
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
      if (resizedWhileFollowing || wasNearBeforeShrink) {
        // The scroller itself changed size: re-pin at once. Not `bottomRef.current.scrollIntoView(...)`: that walks EVERY
        // scrollable ancestor (including `overflow: hidden` boxes, which are
        // still programmatically scrollable), so an unrelated resize (a
        // workspace-canvas divider drag, a sidebar collapse) could nudge
        // ancestor scroll positions too. Scrolling just this one container
        // keeps the effect local to the chat pane.
        writeScroll(container, container.scrollHeight);
      } else if (distance < 80 || (atBottomRef.current && !detachedRef.current)) {
        // Content grew at the live edge, under the 80px threshold (a 57px step in one frame is a jump too) or past it
        // with no `scroll` event (a code block or diagram landing): follow it, gliding, rather than jump or strand the
        // reader with the jump button hidden.
        pinToBottom(container, "growth");
      }
    });
    ro.observe(container);
    // Also observe the list content itself: streaming tokens grow the list
    // without changing the container's own size, so container-only observation
    // misses every mid-block token append during markdown streaming.
    if (listRef.current) ro.observe(listRef.current);
    return () => ro.disconnect();
  }, [syncSendTail, holdSendAnchor, reflowAfterWidthChange, pinToBottom, settleScroll, writeScroll, refreshAtBottom, sendInFlight]);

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
    item.review || item.comments
      ? {
          ...(item.review ? { review: item.review } : {}),
          ...(item.comments ? { comments: item.comments } : {}),
          ...(item.reviewParsed ? { reviewParsed: true } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(item.turnId ? { turnId: item.turnId } : {}),
        }
      : {};
  const renderRow = (item: RenderItem, i: number): React.ReactNode => {
    const end: TurnSummary | undefined = turnEnds.get(itemKey(item));
    // The card of the comments this turn answered sits under the turn's last row.
    const turnId = "turnId" in item ? item.turnId : undefined;
    const replies =
      api && sessionId && turnId && lastRowOfTurn.get(turnId) === itemKey(item) ? (
        <TurnReplies api={api} sessionId={sessionId} turnId={turnId} />
      ) : null;
    if (!end && !replies) return renderItem(item, i);
    return (
      <>
        {renderItem(item, i)}
        {replies}
        {end ? (
          <MessageActions variant="agent" text={end.copyText} ts={end.endTs} {...(end.durationMs != null ? { durationMs: end.durationMs } : {})} {...(end.partial ? { partial: true } : {})} />
        ) : null}
      </>
    );
  };
  const renderItem = (item: RenderItem, i: number): React.ReactNode => {
    switch (item.type) {
      case "user": {
        // A cancelled queued turn stays in history but was never processed —
        // render it muted with a marker, and never fork-editable.
        if (item.cancelled) {
          return (
            <div className="chat-user-turn chat-user-turn--cancelled" data-role="user">
              <TextMessage role="user" text={item.text} attachments={item.attachments} noActions api={api} worktreeId={worktreeId} scope={scope} />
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
        // M11: the live tail of an active turn reveals its text at a steady pace (useStreamReveal).
        return <TextMessage role="assistant" text={item.text} ts={item.ts} api={api} worktreeId={worktreeId} scope={scope} rowKey={itemKey(item)} findKeyPrefix={itemAnchorKey(item)} live={!!turnActive && i === items.length - 1} sessionId={sessionId} cwd={cwd} />;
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
            live={!!turnActive && i === items.length - 1}
            rowKey={itemKey(item)}
            findKeyPrefix={itemAnchorKey(item)}
            api={api}
            worktreeId={worktreeId}
            scope={scope}
            sessionId={sessionId}
            cwd={cwd}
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
            spawns={runSpawns(item.tools)}
          />
        );
      case "error":
        return <ErrorCard text={item.text} onRetry={onRetry} busy={retryBusy} />;
      case "status":
        if (item.permission) {
          return <PermissionOutcomeLine outcome={item.permission} />;
        }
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

  // Link context for tool rows and command output (null context id / api = plain text).
  const linkCtx = useMemo<LinkContext>(
    () => ({ api: api ?? null, contextId: worktreeId ?? null, scope: scope ?? "worktree", ...(sessionId ? { sessionId } : {}), ...(cwd ? { cwd } : {}) }),
    [api, worktreeId, scope, sessionId, cwd],
  );

  return (
    <LinkContextProvider value={linkCtx}>
    <RowUiStateProvider store={rowUiStore}>
    <CopyAnnouncer>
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
          {(loadedTurns > LOAD_ALL_WARN_TURNS || events.length >= AUTO_LOAD_MAX_ROWS) && onLoadAll ? (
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
                className={rowMeta[v.index]?.blockGap ? "chat-vrow chat-vrow--block-gap" : "chat-vrow"}
                style={{ transform: `translateY(${v.start - scrollMargin}px)` }}
                role="article"
                aria-setsize={items.length}
                aria-posinset={v.index + 1}
              >
                {renderRow(item, v.index)}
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
            className={rowMeta[i]?.blockGap ? "chat-vrow chat-vrow--flow chat-vrow--block-gap" : "chat-vrow chat-vrow--flow"}
            role="article"
            aria-setsize={items.length}
            aria-posinset={i + 1}
          >
            {renderRow(item, i)}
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
      {/* Send-anchor padding (see `sendAnchorRef`); 0 high and gap-neutral unless a send needs scroll room. */}
      <div ref={tailRef} className="chat-send-tail" aria-hidden="true" />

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
              jumpToLatest(container);
              applyAtBottom(true);
            }
          }}
        >
          ↓
        </button>
      ) : null}

      {outline}
    </div>
    </CopyAnnouncer>
    </RowUiStateProvider>
    </LinkContextProvider>
  );
}
