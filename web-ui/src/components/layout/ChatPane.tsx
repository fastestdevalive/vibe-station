import { Search } from "lucide-react";
import { showSession } from "@/components/map/openFromMap";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ApiInstance } from "@/api";
import type { Attachment, FileScope, Session } from "@/api/types";
import { useChat } from "@/hooks/useChat";
import { useRetryLastMessage } from "@/hooks/useRetryLastMessage";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { useIsTouch } from "@/hooks/useIsTouch";
import { MessageList } from "@/components/chat/MessageList";
import { ForkConfirm } from "@/components/chat/revert/ForkConfirm";
import { useForkFlow } from "@/components/chat/revert/useForkFlow";
import { useRevertFlow } from "@/components/chat/revert/useRevertFlow";
import { RevertDialog } from "@/components/chat/revert/RevertDialog";
import type { MessageNav } from "@/components/chat/messageNav";
import { createFetchWindow, type OutlineSource } from "@/components/chat/outline/outlineSource";
import { useTranscriptOutline } from "@/hooks/useTranscriptOutline";
import { useOutlineWindows } from "@/hooks/useOutlineWindows";
import { QueuedTray, type QueuedTrayRow } from "@/components/chat/QueuedTray";
import { Composer } from "@/components/chat/Composer";
import { ApprovalCard } from "@/components/permissions/ApprovalCard";
import { useSessionPermissions } from "@/components/permissions/useSessionPermissions";
import { RescheduleHost, type EditingScheduled } from "@/components/schedule/RescheduleHost";
import { ScheduleStrip } from "@/components/schedule/ScheduleStrip";
import { useScheduledSends } from "@/components/schedule/useScheduledSends";
import { ChatDock } from "@/components/chat/dock/ChatDock";
import { PlanTray } from "@/components/chat/plan/PlanTray";
import { wouldSteer } from "@/components/chat/sendStopModel";
import { usePlanView } from "@/components/chat/plan/usePlanUi";
import type { SkillEditorHandle } from "@/components/chat/SkillEditor";
import { usePaneDialogs } from "@/hooks/usePaneDialogs";
import { useResetProgress } from "@/hooks/useResetProgress";
import { useModesStore, iconForMode } from "@/store/modesStore";
import { ChatOptionsButton } from "@/components/chat-options/ChatOptionsMenu";
import { AgentBar } from "@/components/agent/AgentBar";
import { SessionEndBanner } from "./SessionEndBanner";
import { useModelMenu } from "@/hooks/useModelMenu";
import { onFocusPane, renameHasFocus } from "@/lib/focusPane";
import { cliDisplayName } from "@/lib/cliNames";
import { listPredecessors, resolveSupersededChain } from "@/lib/sessionVisibility";
import { chatFontVars as buildChatFontVars } from "@/components/chat-options/chatFontVars";
import { turnLabel } from "@/components/chat/StatusBar";
import { AccountBanner } from "@/components/accounts/AccountBanner";
import { SessionAccountSwitch } from "@/components/accounts/SessionAccountSwitch";
import { ACCOUNT_WORDS, accountOf, isAccountRemoved, sessionCli } from "@/lib/accounts";
import { OfflineOverlay } from "./OfflineOverlay";
import { SpawningPlaceholder } from "./SpawningPlaceholder";
import { attachPinchZoom } from "@/lib/pinchZoom";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { fromWire, toPlainText, toWire } from "@/lib/mentions";
import { useSessionTasks } from "@/hooks/useSessionTasks";
import { TaskTray } from "@/components/tasks/TaskTray";
import { TaskView } from "@/components/tasks/TaskView";
import { useTaskFocusReturn } from "@/components/tasks/useTaskFocusReturn";
import { useDelayedUnmount } from "@/components/tasks/useDelayedUnmount";
import { FindMarksProvider } from "@/components/chat/find/FindMarksContext";
import { useChatFind } from "@/components/chat/find/useChatFind";
import { ChatFindBar } from "@/components/chat/find/ChatFindBar";
import { ChatFindResults } from "@/components/chat/find/ChatFindResults";
import { registerFindPane, updateFindPaneFocus } from "@/components/chat/find/findRegistry";
import { shortcutHints } from "@/lib/shortcutHints";
import { countUserTurns } from "@/lib/chatTurns";
import { armSend, disarmSend } from "@/components/chat/motion/sendRise";

interface ChatPaneProps {
  api: ApiInstance;
  /** The JSON agent session this pane renders (undefined when the active agent
   *  is a TTY — the pane stays mounted but idle, hidden via `visible`). */
  session?: Session;
  /** Whether the pane is the visible one in its slot (CSS visibility toggle —
   *  Decision 14; the sibling TerminalPane stays permanently mounted). */
  visible: boolean;
  /** Whether the composer may steal keyboard focus on mount. Defaults to
   *  `true`. The agent pane sets it to `false` in canvas/workspace mode, where
   *  focus must never be yanked onto a tile (navigation-focus-change). */
  focusOnMount?: boolean;
  /** Passed to the agent bar, before the name. */
  crumb?: ReactNode;
}

/**
 * JSON agent chat pane. Rendered *beside* a permanently-mounted TerminalPane and
 * toggled by CSS visibility (never an if/else remount — Decision 14). Only opens
 * a chat when it's the visible pane for a `channel:"json"` session.
 */
export function ChatPane({ api, session, visible, focusOnMount = true, crumb }: ChatPaneProps) {
  const isJson = session?.channel === "json";
  const sessionId = session?.id ?? null;
  const enabled = visible && isJson && !!sessionId;
  // Repo-image resolution context for markdown in chat: a worktree session
  // resolves images against the worktree; a direct session (no worktreeId)
  // against the project scope (its project id serves as the context id); a Vibe
  // chat against the Vibe's working folder.
  const contextId = session?.worktreeId ?? session?.vibeId ?? session?.projectId ?? null;
  const scope: FileScope = session?.worktreeId ? "worktree" : session?.vibeId ? "vibe" : "project";

  // Live lifecycle state for this session, resolved exactly the way
  // `TerminalPane`/`LeftSidebar`/`DashboardPanel` do: the WS-fed `sessionStates`
  // map first, the session record's own `state` as the fallback.
  //
  // This deliberately does NOT read `session.lifecycleState`. That field is only
  // ever written by the initial REST fetch — the live `session:state` handler
  // (`useServerSync.ts:227`) patches `.state` and nothing else — so for a
  // session created during THIS page session it is frozen at whatever it was
  // when the record first arrived ("drafting", or absent). The spawn guard below
  // was keyed on it, which is why a Rich Chat agent promoted from a draft showed
  // its empty "Start chatting" state for the whole spawn window while the left
  // sidebar (which uses the resolution above) correctly showed a starting dot.
  const liveState =
    useWorkspaceStore((s) => (sessionId ? s.sessionStates[sessionId] : undefined)) ?? session?.state;
  // The session's account (server data, R3). A signed-out account stops the
  // agent and blocks sending — the banner explains, no silent fallback
  // (Decision 12 / plan B3.7).
  const accounts = useServerStore((s) => s.accounts);
  const modesMap = useModesStore((s) => s.modes);
  const sessionCliName = session ? sessionCli(session, modesMap) : null;
  const sessionAccount = sessionCliName ? accountOf(accounts, sessionCliName, session?.accountId) : undefined;
  const accountsLoaded = useServerStore((s) => s.accountsLoaded);
  const accountUnusable =
    session?.type === "agent" &&
    (sessionAccount?.auth === "signed_out" ||
      (!!sessionCliName && isAccountRemoved(accounts, accountsLoaded, sessionCliName, session.accountId)));
  // Never steal focus on a touch-primary device (the soft keyboard / IME would
  // pop up over the pane for no reason). Reactive to the device's pointer
  // capability; see `useIsTouch`.
  const isTouch = useIsTouch();
  const terminalFontScale = useWorkspaceStore((s) => s.terminalFontScale);
  const bumpTerminalFont = useWorkspaceStore((s) => s.bumpTerminalFont);
  const isPhone = useMediaQuery("(max-width: 640px)");
  const chatFontVars = useMemo(() => {
    // Shared with the (portaled) Chat options menu so its text scales identically.
    const vars = buildChatFontVars(terminalFontScale, isPhone);
    return vars as CSSProperties;
  }, [terminalFontScale, isPhone]);

  // Two-finger pinch (touch) / trackpad pinch (ctrl+wheel) zoom, on the same
  // shared `terminalFontScale` the Aa −/+ buttons already drive — the
  // scrollable message viewport (`.chat-pane__body`, owned by this
  // component; `MessageList`'s own root is unscrolled content inside it).
  //
  // A callback ref, not a plain ref + mount effect: this component has
  // earlier returns (hidden / spawning) that render no `.chat-pane__body` at
  // all, so the element the ref points to can appear well after initial
  // mount (once a spawning session comes up) — a `useEffect` keyed on
  // `bumpTerminalFont` (stable, so it would only ever run once) would miss
  // that and never attach. The ref callback fires exactly when the element
  // itself mounts/unmounts, whichever render that happens on.
  const pinchCleanupRef = useRef<(() => void) | null>(null);
  const setBodyRef = useCallback(
    (el: HTMLDivElement | null) => {
      pinchCleanupRef.current?.();
      pinchCleanupRef.current = el ? attachPinchZoom(el, (delta) => bumpTerminalFont(delta)) : null;
    },
    [bumpTerminalFont],
  );

  // Publish the pane's own height as `--chat-pane-h` so the composer's editor can
  // be bounded by it (see `COMPOSER_MAX_PANE_FRACTION` in SkillEditor): a tiny
  // pane must not be outgrown by its input. Set straight on the element (not via
  // React style) so the `chatFontVars` re-renders don't fight it.
  const paneObserverRef = useRef<ResizeObserver | null>(null);
  const paneElRef = useRef<HTMLDivElement | null>(null);
  const setPaneRef = useCallback((el: HTMLDivElement | null) => {
    paneElRef.current = el;
    paneObserverRef.current?.disconnect();
    paneObserverRef.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    const apply = () => {
      const h = el.clientHeight;
      // 0 means "not laid out / display:none right now" — keep the previous value
      // (or the editor's viewport fallback) rather than capping the input at 0px.
      if (h > 0) el.style.setProperty("--chat-pane-h", `${h}px`);
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    paneObserverRef.current = ro;
  }, []);

  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const navRef = useRef<MessageNav | null>(null);

  const {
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
    turnsBefore,
    detached,
    viewAround,
    returnToLatest,
    loadLater,
    queuedTurnIds,
    editingTurnIds,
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
    setCanTrim,
  } = useChat(api, sessionId, enabled);
  // The whole-chat outline: the summary (one owner), its turn windows, and the loaders the outline's rail and list use.
  // A window that disagrees with the summary's revision bumps `outlineRefresh`, which refetches the summary.
  const [outlineRefresh, setOutlineRefresh] = useState(0);
  // Bumped on every explicit return-to-latest (arrow button and find bar) so MessageList scrolls to the bottom.
  const [returnSeq, setReturnSeq] = useState(0);
  const handleReturnToLatest = useCallback(() => {
    setReturnSeq((n) => n + 1);
    returnToLatest();
  }, [returnToLatest]);
  const onOutlineRevisionMismatch = useCallback(() => setOutlineRefresh((n) => n + 1), []);
  const outlineSummary = useTranscriptOutline(api, sessionId, enabled, outlineRefresh);
  const outlineWindows = useOutlineWindows(
    api,
    sessionId,
    outlineSummary.status === "ready" ? outlineSummary.revision : null,
    onOutlineRevisionMismatch,
  );
  const fetchWindow = useMemo(
    () => (sessionId ? createFetchWindow(api, sessionId) : undefined),
    [api, sessionId],
  );
  const outlineSource = useMemo<OutlineSource | undefined>(
    () => (fetchWindow ? { summary: outlineSummary, windows: outlineWindows, viewAround, onMismatch: onOutlineRevisionMismatch, fetchWindow }
        : undefined),
    [outlineSummary, outlineWindows, viewAround, onOutlineRevisionMismatch, fetchWindow],
  );
  // The only client copy of this session's scheduled sends (one fetch + one
  // subscribe per pane); the strip below renders it. A hidden pane (a Terminal
  // agent's idle ChatPane) must not subscribe, so it gets no session id.
  const { rows: scheduledRows, hideSent: hideScheduledSent } = useScheduledSends(
    api,
    enabled ? sessionId : null,
  );

  // Salvaged draft from a failed queued-turn Save (A9): remounts the composer
  // (via `composerKey`) so its initial text/attachments apply.
  const [salvage, setSalvage] = useState<{ text: string; attachments: Attachment[] } | null>(null);
  const [composerKey, setComposerKey] = useState(0);
  const composerRef = useRef<SkillEditorHandle>(null);

  // Background tasks (task tray / full-window task view). Mount-only here; logic lives in components/tasks.
  const tasks = useSessionTasks(sessionId);
  useTaskFocusReturn({
    paneRef: paneElRef,
    sessionId,
    openTaskId: tasks.openTaskId,
    enabled: focusOnMount && !isTouch,
    focusComposer: () => composerRef.current?.focus(),
  });
  const taskViewOpen = tasks.openTask !== undefined;

  const turnActive = useMemo(() => {
    const s = meta?.turnState;
    return s === "thinking" || s === "responding" || s === "tool";
  }, [meta]);

  // Fork and Revert on message rows. An archived chat takes neither.
  const forkFlow = useForkFlow(api, sessionId);
  const askFork = forkFlow.ask;
  const revertFlow = useRevertFlow(api, sessionId);
  const { openRevert, openUndo } = revertFlow;
  const busy = turnActive || (meta?.queueDepth ?? 0) > 0;
  const revertMeta = meta?.revert;
  const runningTurnId = meta?.activeTurnId;
  const isArchived = session?.archivedAt != null;
  const turnActions = useMemo(
    () =>
      isArchived
        ? undefined
        : {
            busy,
            onFork: askFork,
            onRevert: openRevert,
            onUndo: openUndo,
            ...(revertMeta ? { revert: revertMeta } : {}),
            ...(runningTurnId ? { runningTurnId } : {}),
          },
    [isArchived, busy, revertMeta, runningTurnId, askFork, openRevert, openUndo],
  );

  const sessionPermissions = useSessionPermissions(api, sessionId ?? undefined);
  const pendingToolCallIds = useMemo(
    () => new Set((sessionPermissions?.pending ?? []).map((p) => p.toolCallId)),
    [sessionPermissions],
  );
  const hasPendingApproval =
    (session?.pendingApprovals ?? 0) > 0 || (sessionPermissions?.pending.length ?? 0) > 0;

  // Display-facing turn state, debounced (trailing ~250ms): the daemon
  // recomputes turnState per raw event, so it can oscillate thinking→tool→
  // thinking many times within one turn — committing every flip straight to
  // display state flickers the thinking-block/WorkingIndicator affordance.
  // `turnActive` above stays RAW/instant — Composer's busy/Stop gating must
  // never lag behind the real state.
  // Mirrored up from `MessageList` (which stays the owner of the scroll
  // measurement) so `useChat` can pause live-event trimming while the user is
  // scrolled up. Defaults to `true`, matching MessageList's own initial value.
  const [atBottom, setAtBottom] = useState(true);

  const find = useChatFind({
    sessionId: sessionId ?? "",
    api,
    events,
    navRef,
    turnActive,
    onViewAround: async (seq) => {
      await viewAround(seq);
    },
    onLoadEarlierTo: loadEarlierTo,
  });

  const findBarMounted = useDelayedUnmount(find.open, 120);
  const isFindClosing = findBarMounted && !find.open;
  const loadedUserTurns = countUserTurns(events);
  // A window starting inside a turn holds part of turn `turnsBefore`, before its
  // first `user` row (which is turn `turnsBefore + 1`).
  let detachedTurns: [number, number] | undefined;
  if (detached && turnsBefore != null) {
    const first = turnsBefore > 0 && events[0]?.kind !== "user" ? turnsBefore : turnsBefore + 1;
    detachedTurns = [first, Math.max(first, turnsBefore + loadedUserTurns)];
  }

  const getMessageSelection = useCallback((): string | undefined => {
    if (typeof window === "undefined") return undefined;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return undefined;
    const text = sel.toString().trim();
    if (!text || text.includes("\n") || text.length > 200) return undefined;
    const node = sel.anchorNode;
    if (paneElRef.current && node && !paneElRef.current.contains(node)) return undefined;
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el) return undefined;
    if (el.closest(".chat-composer, textarea, input")) return undefined;
    if (el.closest(".chat-pane__viewport, .chat-message-list, .chat-bubble, .chat-user-turn")) {
      return text;
    }
    return undefined;
  }, []);

  const openFindRef = useRef(find.openFind);
  openFindRef.current = find.openFind;
  // Two panes can show one session, so the find registry is keyed per pane.
  const findPaneId = useId();

  useEffect(() => {
    if (!enabled || !sessionId) return;
    return registerFindPane({
      paneId: findPaneId,
      sessionId,
      open: (seed?: string) => {
        const initialSeed = seed ?? getMessageSelection();
        openFindRef.current(initialSeed);
      },
      lastFocusedAt: Date.now(),
    });
  }, [enabled, sessionId, getMessageSelection, findPaneId]);

  const hitTurnSet = useMemo(() => {
    if (find.matches.length === 0) return undefined;
    const set = new Set<string>();
    for (const m of find.matches) {
      if (m.turnId) set.add(`u:${m.turnId}`);
    }
    return set;
  }, [find.matches]);

  const currentMatch = find.current
    ? find.matches.find(
        (m) => m.seq === find.current!.seq && m.occurrence === find.current!.occurrence,
      )
    : undefined;
  const currentTurnAnchor = currentMatch?.turnId ? `u:${currentMatch.turnId}` : undefined;

  const peekTurnAnchor = find.peekMatch?.turnId
    ? `u:${find.peekMatch.turnId}`
    : undefined;

  const handlePaneKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    updateFindPaneFocus(findPaneId);

    const target = e.target as HTMLElement | null;

    // Ctrl/Cmd+F
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      if (find.open) {
        const input = paneElRef.current?.querySelector<HTMLInputElement>(".fbar__input");
        if (input) {
          input.focus();
          input.select();
        }
      } else {
        const seed = getMessageSelection();
        find.openFind(seed);
      }
      return;
    }

    // F3 / Shift+F3
    if (e.key === "F3" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      if (find.open) {
        if (e.shiftKey) find.prev();
        else find.next();
      }
      return;
    }

    // The footer (composer, queued tray, status bar menus) keeps its own keys:
    // only Ctrl/Cmd+F and F3 above fire from it, never the turn jump, the list
    // toggle or the Esc ladder below.
    if (target?.closest(".chat-pane__footer")) return;

    // Alt+ArrowUp / Alt+ArrowDown: jump turn. Only from the message list —
    // never from a text field (the find input keeps its caret keys).
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (target?.closest("input, textarea, [contenteditable], .chat-composer")) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      navRef.current?.jumpTurn(e.key === "ArrowUp" ? -1 : 1);
      return;
    }

    // Alt+Enter (toggle list)
    if (e.altKey && e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (find.open) {
        e.preventDefault();
        e.stopPropagation();
        find.toggleList();
        return;
      }
    }

    // Esc ladder: results -> bar -> focus composer at its caret
    if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      if (find.listOpen) {
        e.preventDefault();
        e.stopPropagation();
        find.toggleList();
        return;
      }
      if (find.open) {
        e.preventDefault();
        e.stopPropagation();
        find.close();
        composerRef.current?.focus();
        return;
      }
    }
  };

  // `ChatPane` is NOT re-keyed per session — this one instance survives a pane
  // hide (`enabled` flips), a channel toggle and a session switch, while the
  // `MessageList` below fully unmounts/remounts across all three (the
  // loading/isEmpty/!enabled branches). Its own `atBottom` resets to `true` on
  // that remount, but this mirrored copy is only ever written by
  // `onAtBottomChange`, which by design doesn't fire until a real scroll
  // happens — so without this reset the footer could keep showing (or keep
  // hiding) the busy dots based on the PREVIOUS conversation's scroll
  // position, with no way to self-correct if the new transcript is shorter
  // than the viewport.
  useEffect(() => {
    setAtBottom(true);
  }, [sessionId, enabled]);
  // Mirror the scroller's `atBottom` into `useChat` so live-event trimming is
  // disabled while the user has scrolled up (history must not be cut from under
  // them). Fires on every scroll-state change; `setCanTrim` is stable.
  // The turn outline holds trimming too while it is open or has just loaded
  // earlier turns, or the next live event would drop the pages it loaded.
  const [outlineHoldTrim, setOutlineHoldTrim] = useState(false);
  const [topHoldTrim, setTopHoldTrim] = useState(false);
  useEffect(() => {
    setCanTrim(atBottom && !find.open && !outlineHoldTrim && !topHoldTrim);
  }, [atBottom, find.open, outlineHoldTrim, topHoldTrim, setCanTrim]);
  const [steerNotice, setSteerNotice] = useState<string | null>(null);
  // Strip actions on scheduled rows (send now / cancel / retry / dismiss) report
  // a daemon rejection in the shared notice strip instead of failing silently.
  const reportScheduleError = (e: unknown) =>
    setSteerNotice(apiErrorText(e, "Couldn't update the scheduled message."));
  useEffect(() => {
    setSteerNotice(null);
  }, [sessionId]);
  const { retry: handleRetry, retrying } = useRetryLastMessage({
    sessionId,
    pending,
    getLiveEvents,
    findLastUserMessage,
    send,
    onError: setSteerNotice,
  });
  // A failed cancel / edit / send-now of a queued turn (useChat re-synced the queue).
  useEffect(() => {
    if (!queueNotice) return;
    setSteerNotice(queueNotice);
    clearQueueNotice();
  }, [queueNotice, clearQueueNotice]);
  const { lostNotice, ackLostNotice } = tasks;
  useEffect(() => {
    if (!lostNotice) return;
    setSteerNotice(lostNotice);
    ackLostNotice();
  }, [lostNotice, ackLostNotice]);
  // The one plan view: passed to PlanTray and used to dismiss an all-done plan on send.
  const planView = usePlanView({
    sessionId: sessionId ?? "",
    channel: session?.channel,
    live: liveState === "working",
    events,
    ...(meta?.activeTurnId ? { activeTurnId: meta.activeTurnId } : {}),
    ...(meta?.plan ? { plan: meta.plan } : {}),
  });
  const [displayTurnState, setDisplayTurnState] = useState(meta?.turnState);
  const [editingScheduled, setEditingScheduled] = useState<EditingScheduled | null>(null);
  const editScheduledAnchorRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const id = setTimeout(() => setDisplayTurnState(meta?.turnState), 250);
    return () => clearTimeout(id);
  }, [meta?.turnState]);
  const thinking = displayTurnState === "thinking";
  // Label for the in-feed WorkingIndicator (Decision 8) — same `turnLabel`
  // StatusBar uses, fed the DEBOUNCED state so it's consistent with
  // `thinking`/the ThinkingBlock swap instead of flickering independently —
  // BUT only once the debounced value has actually caught up to a busy
  // state. On the very first idle→busy transition (or right after an
  // oscillation resets the debounce timer), `displayTurnState` can still
  // read "idle"/undefined for up to 250ms while `turnActive` (raw, driving
  // WorkingIndicator's mount) is already true — falling back to `turnLabel`
  // as-is would show "Ready •••" for that window. Falling back to the RAW
  // `meta?.turnState` here is safe: `turnActive` is only true when the raw
  // state is itself thinking/responding/tool, so the fallback is never
  // "Ready" while the indicator is actually mounted. Once the debounce
  // commits a busy value, this reads from `displayTurnState` again, so
  // further label oscillation is still smoothed as intended.
  const displayStateIsBusy =
    displayTurnState === "thinking" || displayTurnState === "responding" || displayTurnState === "tool";
  const noticeSlot = meta?.noticeSlot;
  const workingLabel = turnLabel(displayStateIsBusy ? displayTurnState : meta?.turnState, meta?.queueDepth ?? 0);

  // Latest user text + attachments per turnId (last wins, mirroring the A7
  // edited-turn rule) + the set of turnIds that have a real `user` event.
  // Silent events (subagent-ux-v2 notice turns) are excluded from both —
  // they are daemon-internal and must not appear in edit-prefill (FIX-19).
  const userEvents = useMemo(() => {
    const map = new Map<string, { text: string; attachments?: Attachment[] }>();
    const ids = new Set<string>();
    for (const ev of events) {
      if (ev.kind === "user" && ev.turnId && !ev.silent) {
        ids.add(ev.turnId);
        map.set(ev.turnId, { text: fromWire(ev.text ?? "", ev.mentions), attachments: ev.attachments });
      }
    }
    return { map, ids };
  }, [events]);

  // Live queued/held turn text+attachments from the daemon's meta, normalized
  // to the SAME {text, attachments?} shape as userEvents.map at construction
  // time (Decision 4) so it can be merged into the same `??` lookup chain.
  // Sourced from the daemon's live queue + edit-hold map — covers a turn that
  // hasn't run yet (no transcript user event) for a REMOTE tab or after reload.
  const queuedTurnsMeta = useMemo(() => {
    const map = new Map<string, { text: string; attachments?: Attachment[]; commentCount?: number }>();
    for (const qt of meta?.queuedTurns ?? []) {
      map.set(qt.turnId, {
        text: fromWire(qt.message, qt.mentions),
        ...(qt.attachments ? { attachments: qt.attachments } : {}),
        ...(qt.comments ? { commentCount: qt.comments.items.length } : {}),
      });
    }
    return map;
  }, [meta?.queuedTurns]);

  // Queued + editing turns are shown in the tray, not the inline log.
  const hiddenTurnIds = useMemo(() => {
    const s = new Set<string>([...queuedTurnIds, ...editingTurnIds]);
    return s;
  }, [queuedTurnIds, editingTurnIds]);

  // Tray rows, oldest first: queued (FIFO) → editing (appended) → optimistic
  // queued-pending not yet reflected in meta/events.
  const scheduledTurnSet = useMemo(
    () => (meta?.scheduledTurnIds ? new Set(meta.scheduledTurnIds) : null),
    [meta?.scheduledTurnIds],
  );
  const trayRows = useMemo<QueuedTrayRow[]>(() => {
    const rows: QueuedTrayRow[] = [];
    const seen = new Set<string>();
    for (const turnId of queuedTurnIds) {
      if (seen.has(turnId)) continue;
      const info = queuedTurnsMeta.get(turnId) ?? userEvents.map.get(turnId);
      const fallback = pending.find((p) => p.turnId === turnId);
      const attachments = info?.attachments ?? fallback?.attachments;
      const commentCount = queuedTurnsMeta.get(turnId)?.commentCount ?? fallback?.commentCount;
      rows.push({
        turnId,
        text: info?.text ?? fallback?.message ?? "",
        status: "queued",
        ...(scheduledTurnSet?.has(turnId) ? { scheduled: true } : {}),
        ...(attachments && attachments.length ? { attachments } : {}),
        ...(commentCount ? { commentCount } : {}),
      });
      seen.add(turnId);
    }
    for (const turnId of editingTurnIds) {
      if (seen.has(turnId)) continue;
      const info = queuedTurnsMeta.get(turnId) ?? userEvents.map.get(turnId);
      const draft = editingDrafts[turnId];
      const commentCount = draft?.commentCount ?? queuedTurnsMeta.get(turnId)?.commentCount;
      rows.push({
        turnId,
        text: info?.text ?? "",
        status: "editing",
        ...(info?.attachments && info.attachments.length ? { attachments: info.attachments } : {}),
        ...(draft ? { draft } : {}),
        ...(commentCount ? { commentCount } : {}),
      });
      seen.add(turnId);
    }
    for (const p of pending) {
      if (!p.queued || seen.has(p.turnId) || userEvents.ids.has(p.turnId)) continue;
      rows.push({
        turnId: p.turnId,
        text: p.message,
        status: "pending",
        ...(p.attachments.length ? { attachments: p.attachments } : {}),
        ...(p.commentCount ? { commentCount: p.commentCount } : {}),
      });
      seen.add(p.turnId);
    }
    return rows;
  }, [queuedTurnIds, editingTurnIds, editingDrafts, pending, userEvents, queuedTurnsMeta, scheduledTurnSet]);

  // Only optimistic turns that AREN'T queued belong in the inline log; queued
  // optimistic bubbles are folded into the tray above.
  const pendingActive = useMemo(() => pending.filter((p) => !p.queued), [pending]);

  const onSalvage = useCallback((message: string, attachments: Attachment[]) => {
    setSalvage({ text: message, attachments });
    setComposerKey((k) => k + 1);
  }, []);

  const isEmpty = !loading && events.length === 0 && pending.length === 0;
  const archived = session?.archivedAt != null;

  const serverSessions = useServerStore((s) => s.sessions);
  const predecessors = useMemo(() => {
    return session ? listPredecessors(session.id, serverSessions) : [];
  }, [session, serverSessions]);

  const modesById = useModesStore((s) => s.modes);
  const modeNameFor = useCallback(
    (modeId: string | null | undefined): string | undefined =>
      modeId ? modesById.get(modeId)?.name : undefined,
    [modesById],
  );

  // "started as <mode>": the chat's ROOT mode (the oldest predecessor in the
  // superseded chain — `listPredecessors` is newest-first, so its last entry is
  // the root) differs from the mode this session runs. A model-only override is
  // deliberately NOT shown (the old `modelOverridden` chip is gone).
  const startedAsMode = useMemo(() => {
    const root = predecessors[predecessors.length - 1];
    if (!root || !session) return undefined;
    if (root.modeId === session.modeId) return undefined;
    return modeNameFor(root.modeId);
  }, [predecessors, session, modeNameFor]);

  const modelMenu = useModelMenu({ sessionId: session?.id, predecessorCount: predecessors.length });

  // Explicit focus signal (M11): the composer no longer remounts on a tab switch.
  useEffect(() => {
    if (!sessionId || isTouch) return undefined;
    let raf = 0;
    const off = onFocusPane((key) => {
      if (key !== `agent:${sessionId}`) return;
      raf = requestAnimationFrame(() => {
        if (!renameHasFocus()) composerRef.current?.focus();
      });
    });
    return () => {
      off();
      cancelAnimationFrame(raf);
    };
  }, [sessionId, isTouch]);

  // Publish this pane's busy shape for the FreshDialog busy block (Decision 8).
  useEffect(() => {
    if (!sessionId) return undefined;
    usePaneDialogs.getState().setBusy(sessionId, {
      busy: turnActive || hasPendingApproval,
      queued: trayRows.length,
    });
    return () => usePaneDialogs.getState().clearBusy(sessionId);
  }, [sessionId, turnActive, hasPendingApproval, trayRows.length]);

  // A held-open reset (summary wait / explicit wait) disables the composer and
  // shows the cancellable bar (Decision 9).
  const resetPending = useResetProgress((s) => (sessionId ? s.active[sessionId] : undefined));

  // Keep the pane mounted even when hidden (Decision 14) — the terminal beside it
  // must never remount. `hidden` also stops the offscreen list from scrolling.
  if (!enabled) {
    return <div className="chat-pane chat-pane--hidden" aria-hidden hidden style={chatFontVars} />;
  }

  // The same element in the spawning and the live view; hidden (kept mounted) while find takes its place.
  const agentBar = session ? (
    <div className="chat-pane__bar" data-find={find.open || undefined}>
      <AgentBar
        api={api}
        session={session}
        variant="chat"
        crumb={crumb}
        control={
          <button
            type="button"
            className="agent-bar__ib chat-find-trigger"
            aria-label={`Find in chat (${shortcutHints().find})`}
            title={`Find in chat (${shortcutHints().find})`}
            aria-expanded={find.open}
            onClick={() => find.openFind(getMessageSelection())}
          >
            <Search size={14} aria-hidden />
          </button>
        }
        menu={
          <ChatOptionsButton sessionId={session.id} variant="chat" paneBusy={{ turn: turnActive, queued: trayRows.length }} />
        }
      />
    </div>
  ) : null;

  if (liveState === "not_started") {
    return (
      <div className="chat-pane" data-session-id={sessionId} style={chatFontVars}>
        {agentBar}
        <SpawningPlaceholder
          reason="spawning"
          harness={sessionCliName ? cliDisplayName(sessionCliName) : undefined}
        />
      </div>
    );
  }

  return (
    <div
      className="chat-pane"
      data-session-id={sessionId}
      style={chatFontVars}
      ref={setPaneRef}
      onKeyDown={handlePaneKeyDown}
      onFocus={() => {
        updateFindPaneFocus(findPaneId);
      }}
      data-find-open={find.open ? "" : undefined}
      data-find-pane={sessionId ?? undefined}
    >
      <FindMarksProvider terms={find.terms} scope={find.scope}>
        <OfflineOverlay api={api} />
        {agentBar}
        {/* Non-scrolling wrapper whose box is exactly the scroll VIEWPORT — it,
            not `.chat-pane`, is the containing block for the floating
            jump-to-bottom button, so the button clears the footer (queued tray +
            status bar + auto-growing composer) at any footer height instead of
            relying on a fixed offset that a tall footer overlaps. */}
        <div className="chat-pane__viewport" ref={setViewportEl} inert={taskViewOpen} aria-hidden={taskViewOpen || undefined}>
          {sessionId && findBarMounted ? (
            <ChatFindBar
              sessionId={sessionId}
              query={find.query}
              scope={find.scope}
              status={find.status}
              matches={find.matches}
              total={find.total}
              totalCapped={find.totalCapped}
              current={find.current}
              currentIsStreaming={find.currentIsStreaming}
              fallbackRowAnchor={find.fallbackRowAnchor}
              newCount={find.newCount}
              listOpen={find.listOpen}
              backfilling={find.backfilling}
              turnCount={find.turnCount || (turnsBefore != null ? turnsBefore + loadedUserTurns : loadedUserTurns)}
              loadedTurnsCount={loadedUserTurns}
              detached={detached}
              detachedTurns={detachedTurns}
              currentStyleKey={find.currentStyleKey}
              announcement={find.announcement}
              closing={isFindClosing}
              results={
                find.listOpen ? (
                  <ChatFindResults
                    matches={find.matches}
                    totalCapped={find.totalCapped}
                    current={find.current}
                    peekMatch={find.peekMatch}
                    navRef={navRef}
                    scope={find.scope}
                    onToggleScope={find.toggleScope}
                    onJump={find.jumpTo}
                    onPeek={find.setPeekMatch}
                    onClose={find.toggleList}
                  />
                ) : null
              }
              onSetQuery={find.setQuery}
              onToggleScope={find.toggleScope}
              onToggleList={find.toggleList}
              onNext={find.next}
              onPrev={find.prev}
              onClose={() => {
                find.close();
                composerRef.current?.focus();
              }}
              onRetry={find.retry}
              jumpFailed={find.jumpFailed}
              onRetryJump={find.retryJump}
              onJumpToLatest={handleReturnToLatest}
            />
          ) : null}
          <div className="chat-pane__body" ref={setBodyRef} tabIndex={-1}>
          {loading ? (
            <div className="chat-pane__state">
              <span className="chat-spinner" aria-hidden /> Loading history…
            </div>
          ) : loadError !== null && events.length === 0 ? (
            <div className="chat-pane__state chat-pane__load-error" role="alert">
              <div>{loadError}</div>
              <button
                type="button"
                className="btn btn--subtle"
                style={{ fontSize: "var(--font-size-xs)" }}
                onClick={retry}
              >
                Retry
              </button>
            </div>
          ) : isEmpty ? (
            <div className="chat-pane__state chat-pane__empty">
              <div className="chat-pane__empty-icon" aria-hidden>💬</div>
              <div className="chat-pane__empty-title">Start chatting</div>
              <div className="chat-pane__empty-sub">with the agent</div>
              {!archived && predecessors.length > 0 ? (
                <button
                  type="button"
                  className="btn btn--subtle"
                  style={{ marginTop: "var(--space-2)", fontSize: "var(--font-size-xs)" }}
                  onClick={() => {
                    showSession(predecessors[0]!.id);
                  }}
                >
                  View previous session
                </button>
              ) : null}
            </div>
          ) : (
            <MessageList
              events={events}
              pendingToolCallIds={pendingToolCallIds}
              pending={pendingActive}
              turnActive={turnActive}
              thinking={thinking}
              workingLabel={workingLabel}
              hiddenTurnIds={hiddenTurnIds}
              hasMore={hasMore}
              loadingEarlier={loadingEarlier}
              onLoadEarlier={(limit) => loadEarlier(limit)}
              onLoadAll={() => void loadAll()}
              turnsBefore={turnsBefore}
              detached={detached}
              onReturnToLatest={handleReturnToLatest}
              returnSeq={returnSeq}
              onLoadLater={loadLater}
              overlayHost={viewportEl}
              onOutlineHoldTrim={setOutlineHoldTrim}
              outlineSource={outlineSource}
              navRef={navRef}
              onRetry={handleRetry}
              retryBusy={retrying}
              api={api}
              {...(turnActions ? { turnActions } : {})}
              worktreeId={contextId}
              scope={scope}
              {...(sessionId ? { sessionId } : {})}
              onAtBottomChange={setAtBottom}
              onTrimHoldChange={setTopHoldTrim}
              {...(meta?.cwd ? { cwd: meta.cwd } : {})}
              scheduledTurnIds={meta?.scheduledTurnIds}
              onOpenPrevious={
                predecessors.length > 0
                  ? () => showSession(predecessors[0]!.id)
                  : undefined
              }
              hitTurns={hitTurnSet}
              currentTurn={currentTurnAnchor}
              peekTurn={peekTurnAnchor}
              currentSeq={currentMatch?.seq}
              findOpen={find.open}
            />
          )}
        </div>
      </div>
      <div className="chat-pane__footer" inert={taskViewOpen} aria-hidden={taskViewOpen || undefined}>
        {sessionId ? (
          <RescheduleHost
            api={api}
            sessionId={sessionId}
            editing={editingScheduled}
            anchorRef={editScheduledAnchorRef}
            onClose={() => setEditingScheduled(null)}
          />
        ) : null}
        <ChatDock
          focusComposer={() => composerRef.current?.focus()}
          after={
            <>
              {sessionId ? (
                <TaskTray
                  sessionId={sessionId}
                  groups={tasks}
                  total={tasks.tasks?.length ?? 0}
                  known={tasks.tasks !== undefined}
                  pref={tasks.expanded ? "bar" : "strip"}
                  onPrefChange={(v) => tasks.setExpanded(v === "bar")}
                  taskViewOpen={taskViewOpen}
                  onOpenTask={tasks.open}
                  focusComposer={() => composerRef.current?.focus()}
                />
              ) : null}
              {sessionId ? (
                <ScheduleStrip
                  variant="chat"
                  rows={scheduledRows}
                  api={api}
                  sessionId={sessionId}
                  sessionLive={liveState !== "exited" && liveState !== "done" && !archived}
                  onHideSent={hideScheduledSent}
                  onError={reportScheduleError}
                  onEdit={(id, row, anchor) => {
                    editScheduledAnchorRef.current = anchor;
                    setEditingScheduled({ id, row });
                  }}
                />
              ) : null}
            </>
          }
        >
          {sessionId ? (
            <PlanTray sessionId={sessionId} live={liveState === "working"} view={planView} />
          ) : null}
          {sessionId ? (
            <QueuedTray
              api={api}
              sessionId={sessionId}
              rows={trayRows}
              onEdit={(turnId) => void editQueued(turnId)}
              onSendNow={(turnId) => void sendNow(turnId)}
              onCancel={(turnId) => void cancelQueued(turnId)}
              onSave={(turnId, message, attachmentIds, keepComments) => saveEdit(turnId, message, attachmentIds, keepComments)}
              onDiscard={(turnId) => void discardEdit(turnId)}
              onSalvage={onSalvage}
              focusComposer={() => composerRef.current?.focus()}
              commands={meta?.commands}
              noticeSlot={noticeSlot}
              onDismissNotice={() => {
                if (sessionId) void api.dismissNotice(sessionId);
              }}
              onSendNoticeNow={() => {
                if (sessionId) void api.promoteNotice(sessionId);
              }}
            />
          ) : null}
        </ChatDock>
        {sessionId && archived ? (
          // Decision 4 / CUJ 3: an archived session is read-only in place — no
          // new turns can be sent. Exact copy from the original F5 mockup.
          <div className="chat-composer chat-composer--archived" role="status">
            <span>This session has been archived: it&apos;s read-only.</span>
            <button
              type="button"
              className="btn"
              onClick={() => {
                const head = resolveSupersededChain(sessionId, serverSessions);
                showSession(head);
              }}
            >
              Back to the current session
            </button>
          </div>
        ) : sessionId ? (
          <div className="chat-pane__composer">
            {liveState === "done" || liveState === "exited" ? (
              <SessionEndBanner api={api} sessionId={sessionId} session={session} state={liveState} chat />
            ) : null}
            {session ? <AccountBanner api={api} session={session} /> : null}
            {steerNotice ? (
              <div className="chat-steer-notice" role="status">
                <span>{steerNotice}</span>
                <button
                  type="button"
                  className="chat-steer-notice__dismiss"
                  aria-label="Dismiss notice"
                  onClick={() => setSteerNotice(null)}
                >
                  ✕
                </button>
              </div>
            ) : null}
            {sessionPermissions?.pending.length ? (
              <ApprovalCard
                api={api}
                sessionId={sessionId}
                pending={sessionPermissions.pending}
                startedBy={sessionPermissions.startedBy}
                startedByHost={sessionPermissions.startedByHost}
              />
            ) : null}
            <Composer
            key={`${sessionId}:${composerKey}`}
            api={api}
            sessionId={sessionId}
            textareaRef={composerRef}
            model={meta?.model ?? meta?.usage?.model}
            cli={meta?.cli}
            modeName={meta?.modeName}
            modeIconKey={iconForMode(session?.modeId ?? null)}
            {...modelMenu.composerProps}
            onVibeCommand={(name) =>
              usePaneDialogs.getState().open(sessionId, name === "switch" ? "switch" : "fresh")
            }
            {...(startedAsMode ? { startedAsMode } : {})}
            {...(session
              ? { accountControl: <SessionAccountSwitch api={api} session={session} cli={sessionCliName ?? meta?.cli} /> }
              : {})}
            {...(resetPending ? { disabled: true } : {})}
            {...(accountUnusable
              ? {
                  sendBlockedReason:
                    sessionAccount?.auth === "signed_out" ? ACCOUNT_WORDS.signedOut : ACCOUNT_WORDS.removed,
                }
              : {})}
            accountLimited={!!sessionAccount?.limited}
            usage={meta?.usage}
            onScheduleSend={async (message, ids, fireAt, threadIds) => {
              if (threadIds?.length) await api.scheduleMessage(sessionId, toPlainText(message), fireAt, ids, threadIds);
              else await api.scheduleMessage(sessionId, toPlainText(message), fireAt, ids);
            }}
            onSend={async (message, ids, queue, threadIds, sendNow) => {
              // Composer motion (item 7): mark the own send so MessageList anchors the new bubble and rises it in
              // place. A queued turn never becomes an in-log bubble, so it is not armed.
              if (sessionId && !queue && !turnActive) armSend(sessionId);
              setSalvage(null);
              setSteerNotice(null);
              // Mirrors the daemon's OTHER can_attempt_steer conditions
              // (json_agent_session/queue.rs) that `meta.canSteer` doesn't
              // encode: an attachment or an already-queued turn always
              // enqueues by design, not because steering failed.
              // `meta.canSteer` already accounts for
              // prompt-in-flight (daemon `can_steer_now`).
              const expectedSteer =
                turnActive &&
                !queue &&
                wouldSteer({
                  canSteer: meta?.canSteer ?? false,
                  hasAttachments: ids.length > 0,
                  hasMentions: toWire(message).mentions.length > 0,
                  queuedCount: meta?.queueDepth ?? 0,
                  hasPendingApproval,
                });
              const requestSessionId = sessionId;
              let delivery: Awaited<ReturnType<typeof send>>;
              try {
                delivery = await send(message, ids, queue, threadIds, sendNow);
              } catch (err) {
                if (sessionId) disarmSend(sessionId);
                throw err;
              }
              if (requestSessionId !== sessionId) return; // switched sessions mid-send
              if (expectedSteer && delivery === "queued" && !sendNow) {
                setSteerNotice("Couldn't steer this turn — queued instead");
              }
            }}
            busy={turnActive}
            queuedCount={trayRows.length}
            {...(!turnActive && (meta?.turnState === "error" || meta?.turnState === "queued")
              ? { statusLabel: `${meta.turnState === "error" ? "⚠ " : ""}${turnLabel(meta.turnState, trayRows.length)}` }
              : {})}
            // Safe fallback to false if canSteer is omitted on initial REST load;
            // live `session:meta` updates supply the authoritative value mid-turn.
            canSteer={meta?.canSteer ?? false}
            onStop={() => void stop().catch(() => {})}
            stopPending={stopPending}
            commands={meta?.commands}
            focusOnMount={focusOnMount && !isTouch}
            {...(salvage ? { initialText: salvage.text, initialAttachments: salvage.attachments } : {})}
            />
          </div>
        ) : null}
      </div>
      <RevertDialog api={api} flow={revertFlow} busy={busy} />
      <ForkConfirm flow={forkFlow} busy={busy} archived={isArchived} />
      {tasks.openTask && sessionId ? (
        <TaskView
          api={api}
          sessionId={sessionId}
          sessionName={session?.name ?? "Agent"}
          task={tasks.openTask}
          groups={tasks}
          onClose={tasks.close}
          focusOnMount={focusOnMount}
        />
      ) : null}
      </FindMarksProvider>
    </div>
  );
}
