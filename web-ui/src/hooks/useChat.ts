import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ApiInstance } from "@/api";
import type { Attachment, NormalizedEvent, ReviewSummary, SessionMeta, TranscriptPage } from "@/api/types";
import { createChatRepository } from "@/api/repositories/chatRepository";
import { ensureTaskSubscription } from "@/hooks/useTaskStore";
import { fromWire, toWire } from "@/lib/mentions";
import { apiErrorText } from "@/lib/apiErrorText";
import { sessionLabel } from "@/lib/sessionLabel";
import { showToast } from "@/lib/toast";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { ApiError } from "@/api/errors";
import { randomId } from "@/lib/uuid";
import * as chatSnapshotCache from "./chatSnapshotCache";
import { countUserTurns } from "@/lib/chatTurns";
import { chooseCutIndex } from "@/lib/transcriptCut";
import { alignForwardPage, firstLogSeq } from "./chatForwardPage";

/** Cap on live (non-load-all) events held in memory. When exceeded, the oldest
 *  events are trimmed: the cut may land inside a turn (see `findTrimIndex`). */
const MAX_LIVE_EVENTS = 5000;
/** A live trim keeps between TRIM_MIN and TRIM_TO of the most recent events. */
const TRIM_TO = 4000;
const TRIM_MIN = 2000;
/** One stable empty queue while there is no meta yet (a fresh `[]` per render would change identity every render). */
const NO_QUEUED: string[] = [];
/** Bound on a cold-start load (no cached snapshot): with no `chat:replay` by
 *  then the pane shows an error + Retry instead of "Loading history…" forever.
 *  A daemon that never answers `chat:open` (e.g. a handler that died) must not
 *  leave the user staring at a spinner. Exported for tests. */
export const COLD_START_TIMEOUT_MS = 15_000;
/** Shown when the cold-start bound expires without a reply. */
export const COLD_START_TIMEOUT_MESSAGE = "Couldn't load the chat history: no response yet.";

/** An optimistic user turn rendered immediately after send, before the daemon's
 *  authoritative `user` event arrives. Deduped by `turnId` (Decision 12). */
export interface PendingTurn {
  turnId: string;
  message: string;
  attachments: Attachment[];
  /** True when the daemon queued it behind a running turn (queuePosition > 0). */
  queued: boolean;
  /** How the message was delivered — "steered" means it was injected mid-turn. */
  delivery?: "queued" | "steered";
  /** Review comments riding on this turn (summary for the queued card until the daemon echoes it). */
  review?: ReviewSummary;
}

/** Local prefill for a queued turn this tab is actively editing. */
export interface EditingDraft {
  message: string;
  attachments: Attachment[];
  /** Comments the held turn carries (the editor offers Keep / Detach). */
  review?: ReviewSummary;
}

/** Review comments to send with a turn: the ids and the summary the optimistic queued card shows. */
export interface SendReview {
  ids: string[];
  summary: ReviewSummary;
}

export interface UseChatResult {
  /** Authoritative normalized events (replay + live). */
  events: NormalizedEvent[];
  /** Latest cross-harness meta (usage/model/turn-state). */
  meta: SessionMeta | null;
  /** Optimistic user turns not yet reflected in `events`. */
  pending: PendingTurn[];
  /** True while awaiting the initial `chat:replay`. */
  loading: boolean;
  /** Set when a cold-start load failed (`session:error` before any replay, or
   *  no reply within `COLD_START_TIMEOUT_MS`); `null` otherwise. */
  loadError: string | null;
  /** Re-request the full history after a failed load (clears `loadError`). */
  retry: () => void;
  /** True when older pages exist before the loaded window (drives "load earlier"). */
  hasMore: boolean;
  /** True while a `loadEarlier`/`loadAll` fetch is in flight. */
  loadingEarlier: boolean;
  /** Fetch + prepend the previous keyset page of history (R2.2), `limit` events
   *  (the client's default when omitted). No-op at the top. */
  loadEarlier: (limit?: number) => Promise<void>;
  /** Fetch + prepend history up to (and including) `seq`. */
  loadEarlierTo: (seq: number) => Promise<void>;
  /** The newest non-silent user message of the live conversation, paging back
   *  (without growing the window) when a cut left it outside. `null` if none. */
  findLastUserMessage: () => Promise<string | null>;
  /** Loaded rows of the live conversation (the stash while detached), read at call time. */
  getLiveEvents: () => readonly NormalizedEvent[];
  /** Guarded escape hatch: fetch the WHOLE transcript and merge it in (R2.5). */
  loadAll: () => Promise<void>;
  /** Runnable queued turnIds (from meta) — drives per-turn affordances. */
  queuedTurnIds: string[];
  /** turnIds withdrawn into the editing hold (from meta) — "editing" state. */
  editingTurnIds: string[];
  /** Prefill content for turns THIS tab is editing (keyed by turnId). */
  editingDrafts: Record<string, EditingDraft>;
  /** Enqueue a user turn. Returns the delivery mode ("queued" | "steered" | undefined).
   *  `queue: true` forces a FIFO enqueue (never steers) — the Ctrl/Cmd+Enter path.
   *  `sendNow: true` steers when eligible, otherwise interrupts and runs now. */
  send: (
    message: string,
    attachmentIds?: string[],
    queue?: boolean,
    review?: SendReview,
    sendNow?: boolean,
  ) => Promise<"queued" | "steered" | undefined>;
  /** Abort the active turn (keeps queued turns). */
  stop: () => Promise<void>;
  /** True while a stop request is in flight for the active turn. */
  stopPending: boolean;
  /** Non-blocking notice after a queued-turn action (cancel / edit / send now) failed; the
   *  queue was re-synced. `null` when there is nothing to show. */
  queueNotice: string | null;
  clearQueueNotice: () => void;
  /** Cancel one queued (not-yet-started) turn. */
  cancelQueued: (turnId: string) => Promise<void>;
  /** Withdraw a queued turn for editing (opens the inline editor). */
  editQueued: (turnId: string) => Promise<void>;
  /** Save an edit → resubmit `{edited:true}`. Throws on failure (caller salvages, A9). */
  saveEdit: (turnId: string, message: string, attachmentIds: string[], keepReview?: boolean) => Promise<void>;
  /** Discard an edit → resubmit `{edited:false}` (restore unchanged). */
  discardEdit: (turnId: string) => Promise<void>;
  /** "Send now" — preempt: jump a queued turn to the front AND interrupt the
   *  active turn so it runs next (the interrupted turn is dropped). */
  sendNow: (turnId: string) => Promise<void>;
  /** Edit an already-answered turn → fork: truncate after it and re-run the
   *  edited message from that point (claude only, R3.1). */
  forkTurn: (turnId: string, message: string, attachmentIds?: string[]) => Promise<void>;
  /** Enable/disable live-event trimming. Call with the scroller's `atBottom`
   *  so history is not trimmed out from under a user who scrolled up. */
  setCanTrim: (v: boolean) => void;
  /** User turns strictly before the loaded window (from replay/around/page); null if unknown. */
  turnsBefore: number | null;
  /** True when the chat is viewing a detached historical window around a match or turn. */
  detached: boolean;
  /** View a historical window around a specific log sequence number. */
  viewAround: (seq: number) => Promise<void>;
  /** Return to the latest live conversation window, restoring any stashed live messages. */
  returnToLatest: () => void;
  /** While detached: append the next newer page, and rejoin the live tail once
   *  the window reaches it. Resolves true when the window moved forward. */
  loadLater: () => Promise<boolean>;
}

/**
 * Subscribes to a JSON agent session's normalized event stream.
 *
 * On mount (and whenever `sessionId` changes) it opens the chat, merges the
 * `chat:replay` transcript, then appends live `session:message` events and
 * tracks `session:meta`. The optimistic user bubble is deduped against the
 * daemon's authoritative `user` event by `turnId` (Decision 12). Closes the
 * chat on unmount.
 *
 * Pass `enabled=false` (e.g. the pane is hidden / session is a TTY) to keep the
 * hook mounted without opening a chat — no WS traffic, empty state.
 *
 * Pass `opts.cache=false` (e.g. child/subagent sessions in ToolRunSummary) to
 * opt out of the snapshot cache so LRU-20 is not churned by transient mounts.
 */
export function useChat(
  api: ApiInstance,
  sessionId: string | null,
  enabled = true,
  opts?: { cache?: boolean },
): UseChatResult {
  // Destructure to a primitive immediately — using the opts object in effect
  // deps would cause infinite open/close loops when an inline `{ cache: false }`
  // literal is passed (new object reference on every render).
  const cacheEnabled = opts?.cache !== false;

  // Chat-domain data access routes through ChatRepository, not `api` directly
  // (repository-pattern plan, Decision 2). Stable per `api` identity, same
  // lifetime as the `[api, ...]` effect deps below.
  const chatRepo = useMemo(() => createChatRepository(api), [api]);

  const [events, setEvents] = useState<NormalizedEvent[]>([]);
  const [meta, setMeta] = useState<SessionMeta | null>(null);
  const [pending, setPending] = useState<PendingTurn[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Set by the open effect: re-runs this mount's cold load (Retry). */
  const retryRef = useRef<(() => void) | null>(null);
  const [isDeltaLoading, setIsDeltaLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [editingDrafts, setEditingDrafts] = useState<Record<string, EditingDraft>>({});
  const [stoppingTurnId, setStoppingTurnId] = useState<string | null>(null);
  const stopPending = stoppingTurnId !== null;

  const [turnsBefore, setTurnsBefore] = useState<number | null>(null);
  const turnsBeforeRef = useRef<number | null>(null);
  turnsBeforeRef.current = turnsBefore;

  const [detached, setDetached] = useState<boolean>(false);
  const detachedRef = useRef<boolean>(false);
  detachedRef.current = detached;

  const stashRef = useRef<{
    events: NormalizedEvent[];
    turnsBefore: number | null;
    oldestSeq: number | null;
    hasMore: boolean;
    /** Ids already in `events`, so a live append is O(1) and in place. */
    ids: Set<string>;
  } | null>(null);

  /** Forward cursor of a detached window: `logSeq` of its newest loaded row. */
  const newestSeqRef = useRef<number | null>(null);
  const loadingLaterRef = useRef(false);

  /** turnIds of any loaded event — used to retire optimistic bubbles, also when
   *  the turn's `user` row is outside the window or lands before `send` resolves. */
  const userTurnIdsRef = useRef<Set<string>>(new Set());
  /** Keyset cursor: `logSeq` of the oldest loaded event + whether older rows
   *  exist. Refs (not just state) so `loadEarlier` reads current values without
   *  re-subscribing. */
  const oldestSeqRef = useRef<number | null>(null);
  const hasMoreRef = useRef(false);
  /** True once `loadAll` has fetched the WHOLE transcript — never trim after
   *  that, the full history is intentionally held in memory. */
  const loadedAllRef = useRef(false);
  /** False while the scroller is scrolled up — history must not be trimmed out
   *  from under the user (driven by `setCanTrim` / ChatPane's onAtBottomChange). */
  const canTrimRef = useRef(true);
  /** Set by the live-event trim inside the `setEvents` updater; an effect turns it into `hasMore` state. */
  const trimmedRef = useRef(false);
  /** User turns cut by each live trim, keyed by the first removed event's id so
   *  a double-invoked updater (StrictMode) records a trim once. The effect below
   *  folds them into `turnsBefore` (no setState inside an updater). */
  const pendingTrimsRef = useRef(new Map<string, number>());
  /** Cursor fields of the last older page an updater accepted, for the effect below. */
  const pageAcceptRef = useRef<{ hasMore: boolean; turnsBefore?: number } | null>(null);
  /** Bumped by every window load (`viewAround` / `loadEarlierTo`), by a session
   *  switch, by `returnToLatest` and by a reconnect replay that replaces a
   *  detached window: only the latest load may commit its page. */
  const windowLoadSeqRef = useRef(0);
  /** The `loadEarlierTo` call that last turned the `loadingEarlier` spinner on. */
  const loadingEarlierOwnerRef = useRef(0);
  const spinnerTokenRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  // Snapshot-cache support refs — synced every render so the effect cleanup
  // always reads the freshest values without needing them in its deps array.
  const eventsRef = useRef<NormalizedEvent[]>([]);
  const isDeltaLoadingRef = useRef(false);
  /** `latestSeq` of the snapshot that was restored on the current mount; cleared
   *  when a `chat:replay` is consumed so gap-detection is one-shot per mount. */
  const restoredLatestSeqRef = useRef<number | null>(null);
  /** Set by `session:error` to prevent the cleanup from re-saving a poisoned
   *  snapshot that would undo the eviction just performed. */
  const poisonedRef = useRef(false);

  // Sync snapshot-relevant refs on every render.
  eventsRef.current = events;
  // An accepted page first, then the trims: a trim queued after the page wins.
  useLayoutEffect(() => {
    const page = pageAcceptRef.current;
    if (page) {
      pageAcceptRef.current = null;
      setHasMore(page.hasMore);
      if (page.turnsBefore !== undefined) setTurnsBefore(page.turnsBefore);
    }
    if (trimmedRef.current) {
      trimmedRef.current = false;
      setHasMore(true);
    }
    if (pendingTrimsRef.current.size > 0) {
      let turnsTrimmed = 0;
      for (const n of pendingTrimsRef.current.values()) turnsTrimmed += n;
      pendingTrimsRef.current.clear();
      setTurnsBefore((prevTb) => (prevTb !== null ? prevTb + turnsTrimmed : null));
    }
  }, [events]);
  isDeltaLoadingRef.current = isDeltaLoading;

  const active = enabled && !!sessionId;

  /** Record the turnIds of loaded rows and retire their optimistic bubbles. */
  const noteTurns = useCallback((loaded: readonly NormalizedEvent[]) => {
    for (const ev of loaded) if (ev.turnId) userTurnIdsRef.current.add(ev.turnId);
    setPending((prev) => {
      const next = prev.filter((p) => !userTurnIdsRef.current.has(p.turnId));
      return next.length === prev.length ? prev : next;
    });
  }, []);

  /** Swap the whole window. Done inside the updater too, so that page accepts and
   *  trims queued before this swap cannot leave their cursor or counts behind. */
  const replaceWindow = useCallback(
    (
      next: (prev: NormalizedEvent[]) => NormalizedEvent[],
      cursor: { oldestSeq: number | null; hasMore: boolean } | null,
    ) => {
      const apply = () => {
        pageAcceptRef.current = null;
        pendingTrimsRef.current.clear();
        trimmedRef.current = false;
        if (cursor) {
          oldestSeqRef.current = cursor.oldestSeq;
          hasMoreRef.current = cursor.hasMore;
        }
      };
      apply();
      setEvents((prev) => {
        apply();
        return next(prev);
      });
    },
    [],
  );

  /** Prepend an older page, unless the window's head moved while it was fetched
   *  (a trim or a replace): merging it then would leave a hole. */
  const prependPage = useCallback((page: TranscriptPage, head: number | null) => {
    setEvents((prev) => {
      if (firstLogSeq(prev) !== head) return prev;
      oldestSeqRef.current = page.oldestSeq ?? oldestSeqRef.current;
      hasMoreRef.current = page.hasMore;
      pageAcceptRef.current = { hasMore: page.hasMore, turnsBefore: page.turnsBefore };
      return mergeEvents([...page.events, ...prev]);
    });
    noteTurns(page.events);
  }, [noteTurns]);

  useEffect(() => {
    setLoadError(null);
    // A window load still in flight belongs to the previous session.
    windowLoadSeqRef.current++;
    pendingTrimsRef.current.clear();
    pageAcceptRef.current = null;
    if (!active || !sessionId) {
      setEvents([]);
      setMeta(null);
      setPending([]);
      setLoading(false);
      setIsDeltaLoading(false);
      isDeltaLoadingRef.current = false;
      setHasMore(false);
      setLoadingEarlier(false);
      setEditingDrafts({});
      setTurnsBefore(null);
      setDetached(false);
      detachedRef.current = false;
      stashRef.current = null;
      userTurnIdsRef.current = new Set();
      oldestSeqRef.current = null;
      hasMoreRef.current = false;
      loadedAllRef.current = false;
      canTrimRef.current = true;
      restoredLatestSeqRef.current = null;
      return;
    }

    // ── Snapshot restore or cold start ──────────────────────────────────────
    // Determine what openChat sinceSeq to use and set initial state.
    // IMPORTANT: All chatRepo.on() listeners are registered BEFORE calling
    // chatRepo.openChat() so that synchronous emits inside the mock (and real
    // WS onopen replays) are never missed.
    poisonedRef.current = false;
    let failsafeTimer: ReturnType<typeof setTimeout> | null = null;
    let openChatSinceSeq: number | undefined = undefined;
    // Cold-start bound: true from a cold open (or Retry) until the first
    // `chat:replay`/`session:message` — only then may a `session:error` or the
    // timer turn the spinner into an error.
    let awaitingFirstReplay = false;
    let coldTimer: ReturnType<typeof setTimeout> | null = null;
    const clearColdTimer = () => {
      if (coldTimer !== null) {
        clearTimeout(coldTimer);
        coldTimer = null;
      }
    };
    const armColdTimer = () => {
      clearColdTimer();
      coldTimer = setTimeout(() => {
        coldTimer = null;
        if (!awaitingFirstReplay) return;
        setLoading(false);
        setLoadError(COLD_START_TIMEOUT_MESSAGE);
      }, COLD_START_TIMEOUT_MS);
    };
    const settleColdLoad = () => {
      awaitingFirstReplay = false;
      clearColdTimer();
      setLoadError(null);
    };

    const snapshot = cacheEnabled ? chatSnapshotCache.restore(sessionId) : null;

    if (snapshot) {
      // Restore cached state immediately — no spinner, events visible at once.
      setEvents(snapshot.events);
      setHasMore(snapshot.hasMore);
      // A sinceSeq delta carries no turnsBefore, so the snapshot's is the only source.
      setTurnsBefore(snapshot.turnsBefore);
      setMeta(null);
      setPending([]);
      setLoadingEarlier(false);
      setEditingDrafts({});
      // Copy the Set — mutating the live ref must not corrupt the cached snapshot.
      userTurnIdsRef.current = new Set(snapshot.userTurnIds);
      oldestSeqRef.current = snapshot.oldestSeq;
      hasMoreRef.current = snapshot.hasMore;
      loadedAllRef.current = false;
      canTrimRef.current = true;
      setLoading(false); // suppress spinner; events already visible
      setIsDeltaLoading(true);
      isDeltaLoadingRef.current = true;
      restoredLatestSeqRef.current = snapshot.latestSeq;

      // If the snapshot is fresh (< 60 s) and has a valid cursor, request only
      // the delta; otherwise fall back to a plain bounded tail replay.
      openChatSinceSeq =
        snapshot.latestSeq != null &&
        snapshot.latestSeq > 0 &&
        Date.now() - snapshot.savedAt < 60_000
          ? snapshot.latestSeq
          : undefined;

      // Guard against a hung daemon / lost replay — clear the delta spinner
      // after 5 s so the user isn't stuck (gap detection stays armed separately).
      failsafeTimer = setTimeout(() => {
        isDeltaLoadingRef.current = false;
        setIsDeltaLoading(false);
      }, 5000);
    } else {
      // Cold start (no cache) — full tail replay with loading spinner.
      setLoading(true);
      setEvents([]);
      setMeta(null);
      setPending([]);
      setHasMore(false);
      setLoadingEarlier(false);
      setEditingDrafts({});
      setStoppingTurnId(null);
      userTurnIdsRef.current = new Set();
      oldestSeqRef.current = null;
      hasMoreRef.current = false;
      loadedAllRef.current = false;
      canTrimRef.current = true;
      // Fix 1: explicitly reset delta-loading state so a previous cache-hit
      // session's flag doesn't bleed into this cold-start session.
      setIsDeltaLoading(false);
      isDeltaLoadingRef.current = false;
      restoredLatestSeqRef.current = null;
      openChatSinceSeq = undefined;
      awaitingFirstReplay = true;
      armColdTimer();
    }

    // ── Listeners (registered BEFORE openChat so synchronous emits are caught) ──

    const offReplay = chatRepo.on("chat:replay", (e) => {
      if (e.type !== "chat:replay" || e.sessionId !== sessionId) return;
      noteTurns(e.events);

      const wasDetached = detachedRef.current;
      if (wasDetached) {
        detachedRef.current = false;
        setDetached(false);
      }

      const clearStash = () => {
        stashRef.current = null;
      };

      if (e.hasMore === undefined) {
        // ── sinceSeq delta path ──────────────────────────────────────────────
        // Cursor fields absent → merge the delta, keep existing window top.
        if (wasDetached) {
          // Reconnect while detached: the displayed window is an `around`
          // window, not a prefix of the live tail, so merging this delta into it
          // would leave a hole. Restore the stashed live tail first, then merge
          // the delta into THAT. The window is replaced, so any in-flight
          // loadEarlier / viewAround from the old one is dropped (as in the
          // bounded-tail branch below and `returnToLatest`).
          windowLoadSeqRef.current++;
          const stash = stashRef.current;
          const tail = stash?.events ?? [];
          // Through `replaceWindow`: a page accept still queued from the `around`
          // window must not leave its cursor behind.
          replaceWindow(
            () => mergeEvents([...e.events, ...tail]),
            stash ? { oldestSeq: stash.oldestSeq ?? oldestSeqRef.current, hasMore: stash.hasMore } : null,
          );
          if (stash?.turnsBefore != null) {
            setTurnsBefore(stash.turnsBefore);
          }
          if (stash) {
            setHasMore(stash.hasMore);
          }
          clearStash();
        } else {
          setEvents((prev) => mergeEvents([...e.events, ...prev]));
          if (e.turnsBefore !== undefined) {
            setTurnsBefore(e.turnsBefore);
          }
        }
        restoredLatestSeqRef.current = null;
      } else {
        // ── Plain bounded tail path ──────────────────────────────────────────
        // Gap-check: if the fresh tail's oldest event is newer than the
        // snapshot's latest seq the snapshot is stale — drop it and render
        // only the fresh delta so there's no invisible hole in history.
        const gapDetected =
          e.oldestSeq != null &&
          restoredLatestSeqRef.current != null &&
          e.oldestSeq > restoredLatestSeqRef.current;

        const prevOldestSeq = oldestSeqRef.current;
        if (gapDetected || wasDetached) {
          // The window is replaced: an in-flight loadEarlier must not merge into it.
          windowLoadSeqRef.current++;
          loadedAllRef.current = false;
          // Render the fresh tail plus any held row newer than it (live events
          // that beat the replay). `wasDetached` takes this branch too: a bounded
          // tail must never be merged onto an `around` window (that left a hole),
          // so its held rows are the stashed live tail's.
          const tailLast = computeLatestSeq(e.events);
          const newer = (held: NormalizedEvent[]) =>
            tailLast == null ? [] : held.filter((x) => x.logSeq != null && x.logSeq > tailLast);
          const stashed = wasDetached ? newer(stashRef.current?.events ?? []) : null;
          replaceWindow((prev) => mergeEvents([...e.events, ...(stashed ?? newer(prev))]), {
            oldestSeq: e.oldestSeq ?? null,
            hasMore: e.hasMore,
          });
          setHasMore(e.hasMore);
        } else {
          // Normal merge: prepend fresh events, union bookkeeping.
          setEvents((prev) => mergeEvents([...e.events, ...prev]));
          // The daemon's answer decides: `true` widens a window the snapshot
          // thought complete; `false` means the tail reaches the first event, so
          // the merged window holds the whole history and nothing is earlier.
          hasMoreRef.current = e.hasMore;
          setHasMore(e.hasMore);
          // Fix 2: only move the cursor backward (lower seq = older = further
          // back in history) — never let a fresh tail rewind a pre-loaded cursor.
          const newOldestSeq = e.oldestSeq ?? null;
          if (newOldestSeq !== null) {
            const current = oldestSeqRef.current;
            if (current === null || newOldestSeq < current) {
              oldestSeqRef.current = newOldestSeq;
            }
          }
        }
        if (gapDetected || wasDetached || prevOldestSeq === null || (e.oldestSeq != null && e.oldestSeq <= prevOldestSeq)) {
          setTurnsBefore(e.turnsBefore !== undefined ? e.turnsBefore : null);
        }
        restoredLatestSeqRef.current = null;
        if (wasDetached) clearStash();
      }

      setLoading(false);
      // A late replay still wins over a timed-out error.
      settleColdLoad();

      // Delta hydration complete — clear the spinner and cancel the failsafe.
      if (failsafeTimer !== null) {
        clearTimeout(failsafeTimer);
        failsafeTimer = null;
      }
      isDeltaLoadingRef.current = false;
      setIsDeltaLoading(false);
    });

    const offMsg = chatRepo.on("session:message", (e) => {
      if (e.type !== "session:message" || e.sessionId !== sessionId) return;
      const ev = e.event;
      noteTurns([ev]);

      if (detachedRef.current) {
        const stash = stashRef.current;
        if (stash && !(ev.id && stash.ids.has(ev.id))) {
          if (ev.id) stash.ids.add(ev.id);
          stash.events.push(ev);
          // Same live cap as the attached window: the stash is the live tail a
          // return to latest mounts, so it must not grow without bound.
          if (!loadedAllRef.current && stash.events.length > MAX_LIVE_EVENTS) {
            const cut = findTrimIndex(stash.events);
            if (cut > 0) {
              const removed = stash.events.splice(0, cut);
              for (const r of removed) if (r.id) stash.ids.delete(r.id);
              if (stash.turnsBefore != null) stash.turnsBefore += countUserTurns(removed);
              const firstSeq = firstLogSeq(stash.events);
              if (firstSeq != null) stash.oldestSeq = firstSeq;
              stash.hasMore = true;
            }
          }
        }
        setLoading(false);
        return;
      }

      // Functional updater so it composes with queued replay/loadEarlier/fork
      // updates instead of overwriting them with a stale snapshot. Trim side
      // effects are idempotent ref writes; the `hasMore` state flip is deferred
      // to an effect (no setState inside an updater).
      setEvents((prev) => {
        if (ev.id && prev.some((x) => x.id === ev.id)) return prev;
        let next = [...prev, ev];
        // Optional live-event cap (Phase 4): trim the oldest events back to
        // TRIM_TO or fewer when the window grows past MAX_LIVE_EVENTS; the cut
        // prefers a turn or block start but may land inside a turn. Skipped after
        // `loadAll` and while the scroller is scrolled up (canTrimRef false).
        if (!loadedAllRef.current && canTrimRef.current && next.length > MAX_LIVE_EVENTS) {
          const cut = findTrimIndex(next);
          if (cut > 0) {
            const removed = next.slice(0, cut);
            pendingTrimsRef.current.set(removed[0]!.id, countUserTurns(removed));
            next = next.slice(cut);
            const firstSeq = firstLogSeq(next);
            if (firstSeq != null) oldestSeqRef.current = firstSeq;
            // The trimmed-out history is recoverable via loadEarlier.
            hasMoreRef.current = true;
            trimmedRef.current = true;
          }
        }
        return next;
      });
      // A live event proves the stream is up — clear any replay-loading state.
      setLoading(false);
      settleColdLoad();
    });

    const offMeta = chatRepo.on("session:meta", (e) => {
      if (e.type !== "session:meta" || e.sessionId !== sessionId) return;
      // Preserve scheduled_sends when the incoming event doesn't carry it
      // (regular turn/drain events always emit scheduled_sends: null since the
      // live session has no store access; the scheduled state comes from the
      // slim `session:scheduled` event and REST GET /meta). Without this guard
      // every agent turn would wipe the scheduled tray.
      setMeta((prev) => {
        const merged = { ...e.meta };
        // Preserve the scheduled fields that regular turn/drain events omit
        // (they always emit null for these).
        if (e.meta.scheduledSends == null && prev?.scheduledSends != null) {
          merged.scheduledSends = prev.scheduledSends;
        }
        if (e.meta.scheduledTurnIds == null && prev?.scheduledTurnIds != null) {
          merged.scheduledTurnIds = prev.scheduledTurnIds;
        }
        if (e.meta.scheduledFailed == null && prev?.scheduledFailed != null) {
          merged.scheduledFailed = prev.scheduledFailed;
        }
        return merged;
      });
    });

    // Scheduled-send changes arrive as their own slim event (never a full meta
    // snapshot, which could overwrite fresher live turn state): patch only the
    // scheduled fields. `chat:open` sends the meta first and then a
    // `session:scheduled` with the full state, so there is always a meta to patch.
    // `scheduledSends` / `scheduledFailed` are mirrored here only to keep the
    // meta shape whole: NO component reads them. The scheduled strip and the
    // Terminal Schedule button read `useScheduledSends` (components/schedule/),
    // the one client copy of that state. Only `scheduledTurnIds` has a reader
    // here: it badges fired scheduled turns in the transcript.
    const offScheduled = chatRepo.on("session:scheduled", (e) => {
      if (e.type !== "session:scheduled" || e.sessionId !== sessionId) return;
      setMeta((prev) =>
        prev
          ? {
              ...prev,
              scheduledSends: e.scheduledSends,
              scheduledFailed: e.scheduledFailed,
              scheduledTurnIds: e.scheduledTurnIds,
            }
          : prev,
      );
    });

    const offError = chatRepo.on("session:error", (e) => {
      if (e.type !== "session:error" || e.sessionId !== sessionId) return;
      // Evict so a stale snapshot doesn't resurface on the next mount.
      // Do NOT clear events — session:error also fires for transient TTY errors
      // and the existing history is still valid.
      chatSnapshotCache.evict(sessionId);
      // Fix 4: poison the hook so the cleanup doesn't re-save and undo the eviction.
      poisonedRef.current = true;
      isDeltaLoadingRef.current = false;
      setIsDeltaLoading(false);
      setLoading(false);
      // Before the first replay this error IS the answer to our `chat:open`
      // (e.g. the history can't be opened): surface it, never a blank chat.
      // After a load it stays silent (transient TTY errors; history is valid).
      if (awaitingFirstReplay) {
        clearColdTimer();
        setLoadError(e.message || "Couldn't load the chat history.");
      }
    });

    // A fork truncated some turns (R3.6): drop the superseded bubbles + any
    // local pending/editing bookkeeping for them so this tab re-syncs to the
    // new head.  The new fork user event arrives separately via session:message.
    // Evict BEFORE the `dropped.size === 0` early-return so a fork that only
    // clears history (no supersededTurnIds) still invalidates the snapshot.
    const offFork = chatRepo.on("session:fork", (e) => {
      if (e.type !== "session:fork" || e.sessionId !== sessionId) return;
      chatSnapshotCache.evict(sessionId);
      const dropped = new Set(e.supersededTurnIds);
      if (dropped.size === 0) return;
      for (const t of dropped) userTurnIdsRef.current.delete(t);
      // `turnsBefore` counts a turn cut by the window's start. If the fork drops it, uncount it.
      if (dropsCutTurn(eventsRef.current, hasMoreRef.current, dropped)) {
        setTurnsBefore((tb) => (tb !== null && tb > 0 ? tb - 1 : tb));
      }
      if (stashRef.current) {
        const { events: held, hasMore: more, turnsBefore: tb } = stashRef.current;
        if (tb !== null && tb > 0 && dropsCutTurn(held, more, dropped)) stashRef.current.turnsBefore = tb - 1;
        const kept = stashRef.current.events.filter((ev) => !ev.turnId || !dropped.has(ev.turnId));
        stashRef.current.events = kept;
        stashRef.current.ids = new Set(kept.flatMap((ev) => (ev.id ? [ev.id] : [])));
      }
      setEvents((prev) => prev.filter((ev) => !ev.turnId || !dropped.has(ev.turnId)));
      setPending((prev) => prev.filter((p) => !dropped.has(p.turnId)));
      setEditingDrafts((prev) => {
        let next = prev;
        for (const t of dropped) next = dropKey(next, t);
        return next;
      });
    });

    // auth:expired → wipe the whole cache so stale snapshots from the previous
    // session don't bleed into a freshly-logged-in user.
    const offAuthExpired = api.on(
      "auth:expired" as unknown as Parameters<typeof api.on>[0],
      () => {
        chatSnapshotCache.clear();
      },
    );

    // Re-arm gap detection on every WS reconnect from the client's current max
    // logSeq. A reconnect's delta that overflows the bounded window is answered
    // with the tail frame (Decision 5); without re-arming here, `restoredLatestSeqRef`
    // stays null after the first replay so a reconnect gap would never be detected.
    // Ordering is safe: client.ts emits `ws:open` synchronously in `onopen` right
    // after sending `chat:open`, before any reply can arrive.
    const offWsOpen = api.on(
      "ws:open" as unknown as Parameters<typeof api.on>[0],
      () => {
        // Detached, the rendered window is historical: the live tail is the stash.
        const latest = computeLatestSeq(detachedRef.current ? (stashRef.current?.events ?? []) : eventsRef.current);
        if (latest != null) restoredLatestSeqRef.current = latest;
        // The client re-sends `chat:open` on reconnect: restart the cold bound
        // from now, so time spent offline is not counted as "no reply".
        if (awaitingFirstReplay) {
          setLoadError(null);
          setLoading(true);
          armColdTimer();
        }
      },
    );

    retryRef.current = () => {
      // The failed load's `session:error` poisoned the snapshot save; a retry
      // that succeeds must be cacheable again (a new error re-poisons it).
      poisonedRef.current = false;
      awaitingFirstReplay = true;
      setLoadError(null);
      setLoading(true);
      armColdTimer();
      // Forced: a plain close+open is a wire no-op while another subscriber
      // holds this session's refcount.
      void chatRepo.reopenChat(sessionId);
    };

    // ── Open the chat (AFTER listeners are registered) ───────────────────────
    ensureTaskSubscription(api);
    void chatRepo.openChat(sessionId, openChatSinceSeq);

    // ── Cleanup ──────────────────────────────────────────────────────────────

    return () => {
      if (failsafeTimer !== null) clearTimeout(failsafeTimer);
      clearColdTimer();
      retryRef.current = null;
      offReplay();
      offMsg();
      offMeta();
      offScheduled();
      offError();
      offFork();
      offAuthExpired();
      offWsOpen();

      // Persist a snapshot for the next mount — skip when:
      //   • no events (nothing worth caching)
      //   • delta is still in flight (isDeltaLoadingRef) — partial state
      //   • caller opted out (cacheEnabled false)
      //   • session:error poisoned the hook (would undo the eviction)
      if (eventsRef.current.length > 0 && !isDeltaLoadingRef.current && cacheEnabled && !poisonedRef.current) {
        chatSnapshotCache.save(sessionId, {
          events: eventsRef.current,
          hasMore: hasMoreRef.current,
          userTurnIds: userTurnIdsRef.current,
          turnsBefore: turnsBeforeRef.current,
          latestSeq: computeLatestSeq(eventsRef.current),
          savedAt: Date.now(),
        });
      }

      void chatRepo.closeChat(sessionId);
    };
    // `api` stays a dep (not just `chatRepo`) — the auth:expired listener above
    // registers directly on `api.on`, out of ChatRepository's scope (Decision 4).
  }, [api, chatRepo, sessionId, active, cacheEnabled, noteTurns, replaceWindow]);

  /** Return to the latest live conversation window, restoring any stashed live messages. */
  const returnToLatest = useCallback(() => {
    if (!detachedRef.current) return;
    detachedRef.current = false;
    // Supersede any in-flight `viewAround` so it cannot re-detach after this.
    windowLoadSeqRef.current++;
    setDetached(false);
    const stash = stashRef.current;
    if (stash) {
      replaceWindow(() => stash.events, {
        oldestSeq: stash.oldestSeq ?? oldestSeqRef.current,
        hasMore: stash.hasMore,
      });
      if (stash.turnsBefore != null) {
        setTurnsBefore(stash.turnsBefore);
      }
      setHasMore(stash.hasMore);
      stashRef.current = null;
    }
  }, [replaceWindow]);

  /** The in-flight / last-failed send attempt (see `send`). */
  const attemptRef = useRef<{ key: string; id: string } | null>(null);

  const send = useCallback(
    async (
      message: string,
      attachmentIds?: string[],
      queue?: boolean,
      review?: SendReview,
      sendNow?: boolean,
    ): Promise<"queued" | "steered" | undefined> => {
      if (!sessionId) return;
      if (detachedRef.current) {
        returnToLatest();
      }
      const w = toWire(message);
      // One id per send ATTEMPT: re-sending the same payload after a failure (or a double
      // click while it is in flight) reuses it, so the daemon dedupes instead of double-sending.
      const attemptKey = JSON.stringify([sessionId, w.text, w.mentions, attachmentIds ?? null, !!queue, review?.ids ?? null, !!sendNow]);
      const clientMessageId =
        attemptRef.current?.key === attemptKey ? attemptRef.current.id : randomId();
      attemptRef.current = { key: attemptKey, id: clientMessageId };
      // A message resumes a done agent; read before the send, the state flips as soon as it lands.
      const target = useServerStore.getState().sessions.find((s) => s.id === sessionId);
      const wasDone = (useWorkspaceStore.getState().sessionStates[sessionId] ?? target?.state) === "done";
      // A turn carrying comments always queues (the daemon never steers it); the ids ride as the 6th argument.
      const res = review
        ? await chatRepo.sendChat(sessionId, w.text, attachmentIds, true, w.mentions.length ? w.mentions : undefined, review.ids, clientMessageId)
        : sendNow
          ? await chatRepo.sendChat(
              sessionId,
              w.text,
              attachmentIds,
              queue,
              w.mentions.length === 0 ? undefined : w.mentions,
              undefined,
              clientMessageId,
              true,
            )
          : await chatRepo.sendChat(
              sessionId,
              w.text,
              attachmentIds,
              queue,
              w.mentions.length === 0 ? undefined : w.mentions,
              undefined,
              clientMessageId,
            );
      attemptRef.current = null;
      if (wasDone && target) showToast(`${sessionLabel(target)} resumed: it's live again.`);
      // Dedupe: only add the optimistic bubble if the authoritative `user` event
      // for this turnId hasn't already landed (Decision 12).
      setPending((prev) => {
        if (userTurnIdsRef.current.has(res.turnId)) return prev;
        if (prev.some((p) => p.turnId === res.turnId)) return prev;
        return [
          ...prev,
          {
            turnId: res.turnId,
            message,
            attachments: [],
            queued: res.queuePosition > 0,
            ...(res.delivery ? { delivery: res.delivery } : {}),
            ...(review ? { review: review.summary } : {}),
          },
        ];
      });
      return res.delivery;
    },
    [chatRepo, sessionId, returnToLatest],
  );

  useEffect(() => {
    if (stoppingTurnId !== null) {
      if (stoppingTurnId === "__unscoped__") {
        // Un-scoped fallback stop: keep pending while busy, clear when idle/error
        const isBusy =
          meta?.turnState === "thinking" || meta?.turnState === "responding" || meta?.turnState === "tool";
        if (!isBusy) {
          setStoppingTurnId(null);
        }
      } else if (!meta?.activeTurnId || meta.activeTurnId !== stoppingTurnId) {
        setStoppingTurnId(null);
      }
    }
  }, [meta?.activeTurnId, meta?.turnState, stoppingTurnId]);

  const stop = useCallback(async () => {
    if (!sessionId) return;
    const targetTurnId = meta?.activeTurnId;
    // When activeTurnId is known, track it specifically so stopPending clears
    // when activeTurnId changes or clears. When activeTurnId is absent (fallback path),
    // track "__unscoped__" so stop button stays disabled while the session is busy.
    setStoppingTurnId(targetTurnId ?? "__unscoped__");
    try {
      await chatRepo.stopChat(sessionId, targetTurnId);
    } catch (err) {
      setStoppingTurnId(null);
      throw err;
    }
  }, [chatRepo, meta?.activeTurnId, sessionId]);

  // A queued-turn action can fail on a race or a row the daemon doesn't own
  // (404 TURN_NOT_FOUND / TURN_NOT_QUEUED): show a notice and re-read the queue
  // instead of leaving an uncaught rejection and a stale tray row.
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const clearQueueNotice = useCallback(() => setQueueNotice(null), []);
  useEffect(() => {
    setQueueNotice(null);
  }, [sessionId]);
  const failQueueAction = useCallback(
    async (err: unknown, turnId: string, fallback: string) => {
      setQueueNotice(queueFailureText(err, fallback));
      setPending((prev) => prev.filter((p) => p.turnId !== turnId));
      setEditingDrafts((prev) => dropKey(prev, turnId));
      if (!sessionId || !chatRepo.getMeta) return;
      try {
        const fresh = await chatRepo.getMeta(sessionId);
        setMeta((prev) => ({
          ...fresh,
          scheduledSends: fresh.scheduledSends ?? prev?.scheduledSends,
          scheduledTurnIds: fresh.scheduledTurnIds ?? prev?.scheduledTurnIds,
          scheduledFailed: fresh.scheduledFailed ?? prev?.scheduledFailed,
        }));
      } catch {
        /* best effort: the next session:meta event re-syncs */
      }
    },
    [chatRepo, sessionId],
  );

  const cancelQueued = useCallback(
    async (turnId: string) => {
      if (!sessionId) return;
      try {
        await chatRepo.cancelQueuedTurn(sessionId, turnId);
      } catch (err) {
        await failQueueAction(err, turnId, "Couldn't cancel that queued message.");
        return;
      }
      setPending((prev) => prev.filter((p) => p.turnId !== turnId));
      setEditingDrafts((prev) => dropKey(prev, turnId));
    },
    [chatRepo, sessionId, failQueueAction],
  );

  const editQueued = useCallback(
    async (turnId: string) => {
      if (!sessionId) return;
      let res;
      try {
        res = await chatRepo.beginEditQueuedTurn(sessionId, turnId);
      } catch (err) {
        await failQueueAction(err, turnId, "Couldn't edit that queued message.");
        return;
      }
      setEditingDrafts((prev) => ({
        ...prev,
        [turnId]: {
          message: fromWire(res.message, res.mentions),
          attachments: res.attachments,
          ...(res.review ? { review: res.review } : {}),
        },
      }));
    },
    [chatRepo, sessionId, failQueueAction],
  );

  const saveEdit = useCallback(
    async (turnId: string, message: string, attachmentIds: string[], keepReview?: boolean) => {
      if (!sessionId) return;
      const w = toWire(message);
      try {
        await chatRepo.resubmitQueuedTurn(sessionId, turnId, {
          edited: true,
          message: w.text,
          attachmentIds,
          ...(w.mentions.length ? { mentions: w.mentions } : {}),
          // `false` = the comments go back to the panel; omitted keeps them (the daemon default).
          ...(keepReview === false ? { keepReview: false } : {}),
        });
      } finally {
        // Close the editor whether it succeeded or not — on failure the caller
        // salvages the text into the composer (A9).
        setEditingDrafts((prev) => dropKey(prev, turnId));
      }
    },
    [chatRepo, sessionId],
  );

  const discardEdit = useCallback(
    async (turnId: string) => {
      if (!sessionId) return;
      setEditingDrafts((prev) => dropKey(prev, turnId));
      await chatRepo.resubmitQueuedTurn(sessionId, turnId, { edited: false });
    },
    [chatRepo, sessionId],
  );

  const sendNow = useCallback(
    async (turnId: string) => {
      if (!sessionId) return;
      try {
        await chatRepo.promoteQueuedTurn(sessionId, turnId);
      } catch (err) {
        await failQueueAction(err, turnId, "Couldn't send that queued message now.");
      }
    },
    [chatRepo, sessionId, failQueueAction],
  );

  const forkTurn = useCallback(
    async (turnId: string, message: string, attachmentIds?: string[]) => {
      if (!sessionId) return;
      // forkChat has no mentions sidecar; convert draft tokens to plain text.
      await chatRepo.forkChat(sessionId, turnId, toWire(message).text, attachmentIds);
    },
    [chatRepo, sessionId],
  );

  /** Prepend the previous keyset page (R2.2). Guarded against concurrent runs
   *  and the top-of-history (`hasMore` false / no cursor). */
  const loadEarlier = useCallback(async (limit?: number) => {
    if (!sessionId) return;
    if (!hasMoreRef.current || oldestSeqRef.current == null) return;
    const loadId = windowLoadSeqRef.current;
    const head = firstLogSeq(eventsRef.current);
    const token = ++spinnerTokenRef.current;
    loadingEarlierOwnerRef.current = token;
    setLoadingEarlier(true);
    try {
      const page = await chatRepo.getTranscriptPage(sessionId, oldestSeqRef.current, limit);
      if (loadId !== windowLoadSeqRef.current || sessionIdRef.current !== sessionId) return;
      prependPage(page, head);
    } finally {
      if (loadingEarlierOwnerRef.current === token) setLoadingEarlier(false);
    }
  }, [chatRepo, sessionId, prependPage]);

  /** Load the WHOLE transcript (guarded "load all" escape hatch, R2.5). */
  const loadAll = useCallback(async () => {
    if (!sessionId) return;
    setLoadingEarlier(true);
    try {
      const { events: all } = await chatRepo.getTranscriptAll(sessionId);
      noteTurns(all);
      setEvents((prev) => mergeEvents([...all, ...prev]));
      oldestSeqRef.current = all.length ? (all[0]!.logSeq ?? null) : oldestSeqRef.current;
      hasMoreRef.current = false;
      setHasMore(false);
      setTurnsBefore(0);
      // Never trim once the whole transcript has been fetched and held in memory.
      loadedAllRef.current = true;
    } finally {
      setLoadingEarlier(false);
    }
  }, [chatRepo, sessionId, noteTurns]);

  /** View a historical window around a specific log sequence number. Rejects
   *  when the fetch fails; a load superseded by a newer one or by a session
   *  switch resolves without committing. */
  const viewAround = useCallback(
    async (seq: number) => {
      if (!sessionId) return;
      const loadId = ++windowLoadSeqRef.current;
      const page = await chatRepo.getTranscriptAround(sessionId, seq);
      if (loadId !== windowLoadSeqRef.current || sessionIdRef.current !== sessionId) return;
      // Committing a window swap supersedes any loadEarlier still in flight.
      windowLoadSeqRef.current++;
      if (!detachedRef.current) {
        stashRef.current = {
          // A copy: live appends push in place and must not touch the rendered array.
          events: [...eventsRef.current],
          ids: new Set(eventsRef.current.flatMap((ev) => (ev.id ? [ev.id] : []))),
          turnsBefore: turnsBeforeRef.current,
          oldestSeq: oldestSeqRef.current,
          hasMore: hasMoreRef.current,
        };
      }
      detachedRef.current = true;
      noteTurns(page.events);
      newestSeqRef.current = computeLatestSeq(page.events) ?? seq;
      // Commit the window swap synchronously before the promise resolves: find's
      // `jumpTo` awaits this call and then reads `navRef.current`, which
      // `MessageList` assigns during its render. Without the flush the
      // render lands in a later scheduler task and the caller still sees the
      // OLD nav (anchor `undefined` → no scroll, no highlight).
      flushSync(() => {
        setDetached(true);
        replaceWindow(() => page.events.slice(), { oldestSeq: page.oldestSeq ?? null, hasMore: page.hasMore });
        setHasMore(page.hasMore);
        setTurnsBefore(page.turnsBefore ?? 0);
      });
    },
    [chatRepo, sessionId, noteTurns, replaceWindow],
  );

  const loadLater = useCallback(async (): Promise<boolean> => {
    const since = newestSeqRef.current;
    if (!sessionId || !detachedRef.current || since == null || loadingLaterRef.current) return false;
    // Not bumped: a `viewAround` / `loadEarlierTo` started meanwhile supersedes this load.
    const loadId = windowLoadSeqRef.current;
    loadingLaterRef.current = true;
    try {
      const page = alignForwardPage(await chatRepo.getTranscriptSince(sessionId, since), since);
      if (loadId !== windowLoadSeqRef.current || sessionIdRef.current !== sessionId || !detachedRef.current) {
        return false;
      }
      noteTurns(page.events);
      newestSeqRef.current = page.cursor;
      // The stash is the live tail (plus what streamed in since the jump). Once
      // the window has no newer rows left to read, or its newest row is at or
      // past the stash's first, their union is gap-free: rejoin the live tail.
      const stash = stashRef.current;
      const stashFirst = stash ? firstLogSeq(stash.events) : null;
      const rejoin = !page.hasMore || (stashFirst != null && page.cursor >= stashFirst);
      if (!rejoin && page.cursor <= since) return false;
      if (rejoin) {
        detachedRef.current = false;
        stashRef.current = null;
      }
      // Committed before resolving so the caller can restore its scroll anchor
      // against the appended rows before the browser paints.
      flushSync(() => {
        setEvents((prev) => mergeEvents([...prev, ...page.events, ...(rejoin && stash ? stash.events : [])]));
        if (rejoin) setDetached(false);
      });
      return true;
    } finally {
      loadingLaterRef.current = false;
    }
  }, [chatRepo, sessionId, noteTurns]);

  /** Fetch + prepend history up to (and including) `seq`. */
  const loadEarlierTo = useCallback(
    async (seq: number) => {
      if (!sessionId) return;
      if (!hasMoreRef.current || oldestSeqRef.current == null) return;
      const limit = Math.max(1, oldestSeqRef.current - seq);
      const loadId = ++windowLoadSeqRef.current;
      const head = firstLogSeq(eventsRef.current);
      const isLatest = () => loadId === windowLoadSeqRef.current && sessionIdRef.current === sessionId;
      const token = ++spinnerTokenRef.current;
      loadingEarlierOwnerRef.current = token;
      setLoadingEarlier(true);
      try {
        const page = await chatRepo.getTranscriptPage(sessionId, oldestSeqRef.current, limit);
        if (!isLatest()) return;
        // Same commit-before-resolve rule as `viewAround`: the caller reads
        // `navRef.current` on the line after awaiting this promise.
        flushSync(() => prependPage(page, head));
      } finally {
        // A newer `loadEarlierTo` owns the spinner; a `viewAround` or a session
        // switch does not, so the spinner still clears for those.
        if (loadingEarlierOwnerRef.current === token) setLoadingEarlier(false);
      }
    },
    [chatRepo, sessionId, prependPage],
  );

  const findLastUserMessage = useCallback(async (): Promise<string | null> => {
    if (!sessionId) return null;
    const newestIn = (rows: NormalizedEvent[]) => {
      for (let i = rows.length - 1; i >= 0; i--) {
        const ev = rows[i]!;
        if (ev.kind === "user" && !ev.silent && !ev.superseded) return fromWire(ev.text ?? "", ev.mentions);
      }
      return null;
    };
    const stash = detachedRef.current ? stashRef.current : null;
    let found = newestIn(stash?.events ?? eventsRef.current);
    let hasOlder = stash?.hasMore ?? hasMoreRef.current;
    let cursor = stash ? stash.oldestSeq : oldestSeqRef.current;
    while (found === null && hasOlder && cursor != null) {
      const page = await chatRepo.getTranscriptPage(sessionId, cursor);
      if (sessionIdRef.current !== sessionId) return null;
      found = newestIn(page.events);
      // No progress would repeat the same request forever.
      hasOlder = page.hasMore && page.oldestSeq != null && page.oldestSeq < cursor;
      cursor = page.oldestSeq ?? null;
    }
    return found;
  }, [chatRepo, sessionId]);

  const getLiveEvents = useCallback(
    () => (detachedRef.current ? (stashRef.current?.events ?? []) : eventsRef.current),
    [],
  );

  /** Enable/disable live-event trimming (Phase 4). Called with the scroller's
   *  `atBottom` so history isn't trimmed out from under a scrolled-up user. */
  const setCanTrim = useCallback((v: boolean) => {
    canTrimRef.current = v;
  }, []);

  const retry = useCallback(() => {
    retryRef.current?.();
  }, []);

  return {
    events,
    meta,
    pending,
    loading,
    loadError,
    retry,
    hasMore,
    loadingEarlier,
    loadEarlier,
    loadEarlierTo,
    findLastUserMessage,
    getLiveEvents,
    loadAll,
    // Exactly the daemon's queue. It never lists a turn it dispatches at once (M10, `enqueue_full`), and
    // `turnState` is no signal for that: a `Result` reads `idle` while real turns still wait behind it.
    queuedTurnIds: meta?.queuedTurnIds ?? NO_QUEUED,
    editingTurnIds: meta?.editingTurnIds ?? [],
    editingDrafts,
    send,
    stop,
    stopPending,
    queueNotice,
    clearQueueNotice,
    cancelQueued,
    editQueued,
    saveEdit,
    discardEdit,
    sendNow,
    forkTurn,
    setCanTrim,
    turnsBefore,
    detached,
    viewAround,
    returnToLatest,
    loadLater,
  };
}

/** True when `dropped` holds the leading turn and that turn's `user` row is not loaded. */
function dropsCutTurn(events: NormalizedEvent[], hasMore: boolean, dropped: ReadonlySet<string>): boolean {
  const head = events.find((ev) => ev.turnId)?.turnId;
  if (!hasMore || !head || !dropped.has(head)) return false;
  return !events.some((ev) => ev.kind === "user" && ev.turnId === head);
}

/**
 * Compute the maximum `logSeq` across all events. Returns `null` when no event
 * has a `logSeq` (or the max is 0) so the caller can skip the `sinceSeq` field.
 */
function computeLatestSeq(events: NormalizedEvent[]): number | null {
  const seqs = events.flatMap((e) => (e.logSeq != null ? [e.logSeq] : []));
  const v = seqs.length ? Math.max(...seqs) : 0;
  return v > 0 ? v : null;
}

/**
 * Union a set of events, deduped by `id` (last wins) and ordered by the durable
 * `logSeq` cursor — so prepended older pages, appended live events, gap-overlap,
 * and reconnect deltas all resolve to one correctly-ordered window (R2.7).
 */
function mergeEvents(events: NormalizedEvent[]): NormalizedEvent[] {
  const byId = new Map<string, NormalizedEvent>();
  for (const ev of events) byId.set(ev.id, ev);
  return [...byId.values()].sort((a, b) => (a.logSeq ?? 0) - (b.logSeq ?? 0));
}

/** Return a copy of `obj` without `key` (immutable delete). */
/** Friendly text for a failed queue action: raw daemon strings carry ids and codes. */
const QUEUE_GONE = "That message was already sent or removed.";
export function queueFailureText(err: unknown, fallback: string): string {
  const code = err instanceof ApiError ? err.code : (err as { code?: unknown } | null)?.code;
  const status = (err as { status?: unknown } | null)?.status;
  if (code === "TURN_NOT_FOUND" || code === "TURN_NOT_QUEUED" || status === 404 || status === 409) return QUEUE_GONE;
  const raw = apiErrorText(err, fallback);
  // Never surface an internal id or error code; keep other server sentences.
  if (/^[a-z_]+$/.test(raw) || /Queued turn '[^']*' not found/.test(raw)) return QUEUE_GONE;
  return raw;
}

function dropKey<T>(obj: Record<string, T>, key: string): Record<string, T> {
  if (!(key in obj)) return obj;
  const next = { ...obj };
  delete next[key];
  return next;
}

/** Where a live trim cuts an over-long window: between TRIM_TO and TRIM_MIN
 *  events from the end. */
function findTrimIndex(events: NormalizedEvent[]): number {
  return chooseCutIndex(events, events.length - TRIM_TO, events.length - TRIM_MIN);
}
