import type {
  AddProjectBody,
  AddProjectResponse,
  AccountSummary,
  AccountUsage,
  AuthSession,
  BeginEditResponse,
  BrowserPaneFocusMessage,
  ChangedPathEntry,
  Channel,
  CancelResetResult,
  CliId,
  CommitLogEntry,
  CompareBase,
  CommitsResult,
  FileStat,
  AccountFolderBody,
  AddFolderAccountResponse,
  CreateApiKeyAccountBody,
  StartDraftResult,
  FinishSignInBody,
  GutterResult,
  LocalQrResponse,
  Machine,
  PatchAuthSessionBody,
  PatchMachineBody,
  LspLanguageSurveyResponse,
  MobileQrResponse,
  PrInfo,
  PrLookupResult,
  OobeState,
  CreateDirectSessionBody,
  CreateDraftSessionBody,
  CreateModeBody,
  CreateProjectBody,
  CreateProjectResponse,
  CreateSessionBody,
  CreateWorktreeBody,
  DetectAndBundleResult,
  DoctorReport,
  DiffStat,
  DiffStatsSnapshot,
  DiskUsageResponse,
  DraftConfig,
  EnableTailscaleResponse,
  FileSearchResult,
  FileScope,
  FsCheckResponse,
  FsCompleteResponse,
  HealthResponse,
  LimitSlotRef,
  LimitsRefreshResult,
  LimitsSnapshot,
  Mention,
  Mode,
  NetworkAccess,
  PatchSessionModeBody,
  PatchSessionModeResult,
  McpAccess,
  McpAccessBody,
  McpConnectCode,
  McpEnableBody,
  McpRetryBody,
  McpSignInResult,
  McpStatus,
  McpStatusResponse,
  PermissionAnswerChoice,
  PermissionChangeResult,
  PermissionChoice,
  Project,
  ProjectBranchesResponse,
  ProjectMapGit,
  RemoveAccountResponse,
  ValidateAccountPathResponse,
  ResetBody,
  ResetResult,
  ResolveLinkResult,
  ResolveRefsResult,
  SendChatResponse,
  SearchResult,
  Session,
  ScheduleSnapshot,
  SessionMeta,
  SessionPermissions,
  SpawnRecord,
  SpawnsResponse,
  Settings,
  SkillsResponse,
  StarterBundleResult,
  StartSignInBody,
  StartSignInResponse,
  SubmoduleInfo,
  SupportedCli,
  ToolKind,
  TranscriptResponse,
  TaskOutput,
  TranscriptAroundPage,
  TranscriptPage,
  TranscriptSincePage,
  TranscriptSearchPage,
  TranscriptSearchScope,
  TreeEntry,
  TailscaleQrResponse,
  TailscaleStatus,
  TailscaleUpResponse,
  TunnelState,
  UpdateModeBody,
  UploadAttachmentsResponse,
  WSEvent,
  Worktree,
  WorktreeOrderResult,
  AddSpaceMemberResponse,
  CreateSpaceBody,
  CreateVibeBody,
  CreateVibeChatBody,
  MemoryEntry,
  PatchProjectBody,
  PostProjectIconBody,
  BaseKind,
  BaseOrderBody,
  BaseOrderResult,
  Folder,
  LayoutResponse,
  NewSpaceMember,
  PatchFolderFlagBody,
  PatchSessionParentBody,
  PatchSessionParentResult,
  PatchSpaceBody,
  PatchVibeBody,
  PinSpaceBody,
  PutLayoutBody,
  ReorderSpaceMembersBody,
  SessionUndoneResponse,
  SessionViewedResponse,
  Space,
  Vibe,
  VibeAboutResponse,
  VibeDeletePreview,
  VibeExternalActionBody,
  VibeTopicResponse,
  VibeTopicSummary,
} from "./types";
import { getClientId } from "@/components/draftsync/clientId";
import { ApiError } from "./errors";
import { createLatestOnly } from "./latestOnly";
import { createArtifactsClient } from "./artifactsClient";
import { createBrowserClient } from "./browser";
import { createTranscriptOutlineClient } from "./transcriptOutlineClient";
import { randomId } from "@/lib/uuid";
import { createCommentsClient, parseReviewJson } from "./commentsClient";
import { createMediaClient } from "./mediaClient";
import { createDraftTextClient } from "./draftTextClient";
import { createRevertClient } from "./revertClient";
import { createDashboardLayoutClient } from "./dashboardLayoutClient";
import { createDevicesClient } from "./devicesClient";

export function baseUrl() {
  const raw = import.meta.env.VITE_DAEMON_URL ?? "";
  if (raw.trim()) return raw.trim();
  // Tauri shell: __VST_PORT__ is injected by main.rs before page JS runs.
  // Use an absolute URL so requests reach the daemon whether or not a Vite
  // proxy is in the path (in prod the app is served from tauri://, so relative
  // /api would hit the asset protocol rather than the daemon).
  const port = (window as unknown as Record<string, unknown>).__VST_PORT__;
  if (typeof port === "number" && port > 0) return `http://127.0.0.1:${port}/api`;
  return "/api";
}

export function tauriToken(): string {
  const t = (window as unknown as Record<string, unknown>).__VST_TOKEN__;
  return typeof t === "string" ? t : "";
}

function wsUrl(path = "/ws") {
  const base = baseUrl();
  let url: string;
  // Relative base (e.g. "/api") — connect to /ws on the same origin (Vite proxies it).
  if (base.startsWith("/")) {
    url = `${window.location.origin.replace(/^http/, "ws")}${path}`;
  } else {
    const u = new URL(base);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = path;
    u.search = "";
    url = u.toString();
  }
  // Browsers can't set custom headers on WebSocket upgrades, so the Tauri app
  // passes its identity token (and says it is the desktop app) as query params.
  const token = tauriToken();
  if (token) {
    const u = new URL(url);
    u.searchParams.set("token", token);
    u.searchParams.set("client", "kind=desktop");
    url = u.toString();
  }
  return url;
}

/**
 * Base path for file-browsing endpoints. Worktree scope is git-aware; project
 * scope serves plain files from the project base dir (direct sessions).
 */
export function fileBase(scope: FileScope, id: string): string {
  const seg = `${scope}s`;
  return `${baseUrl()}/${seg}/${encodeURIComponent(id)}`;
}

export async function parseJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const text = await res.text();
    let code: string | undefined;
    let accountId: string | undefined;
    try {
      const body = JSON.parse(text) as { code?: unknown; accountId?: unknown };
      if (typeof body.code === "string") code = body.code;
      if (typeof body.accountId === "string") accountId = body.accountId;
    } catch {
      /* non-JSON body — keep the raw text as the message */
    }
    throw new ApiError(text || res.statusText, res.status, code, accountId);
  }
  return res.json() as Promise<T>;
}

/** Thin fetch wrapper that always sends credentials (session cookie).
 *  credentials: 'include' is required because in dev the web UI (port 5173)
 *  and daemon (port 7421) are different origins — 'same-origin' would silently
 *  drop the cookie. When running inside the Tauri shell, also sends the
 *  injected VST_TOKEN as a Bearer header so the daemon can identify the
 *  request as 'tauri'-scoped rather than a generic loopback caller. */
/** Pause before the single same-id retry of a chat send that got no HTTP response. */
const SEND_CHAT_RETRY_DELAY_MS = 750;

export function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const token = tauriToken();
  const authHeaders: Record<string, string> = token
    ? { Authorization: `Bearer ${token}` }
    : {};
  return fetch(url, {
    ...init,
    credentials: "include",
    // CSRF marker: the daemon refuses cookie-authenticated writes without it.
    // A cross-site page can't add a custom header without a CORS preflight.
    headers: { "X-VST-CSRF": "1", ...authHeaders, ...init?.headers },
  });
}

/** The one reset/switch request. `resetSession` and `switchSessionAccount`
 *  both go through it — an account switch IS a reset carrying `accountId`
 *  (plan Decision 7: one code path, replacement session id). */
async function postReset(id: string, body: ResetBody): Promise<ResetResult> {
  const root = baseUrl();
  const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return parseJson<ResetResult>(res);
}

export type ConnectionState = "online" | "connecting" | "offline" | "disconnected";
export type AuthEvent = { type: "auth:expired" };

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;
/** Reconnect backoff bound (Phase 3): after this many consecutive failed
 *  reconnect attempts, or this much elapsed time since the last successful
 *  connection, show `"disconnected"` and retry only every `SLOW_RETRY_MS`. */
const MAX_RECONNECT_ATTEMPTS = 8;
/** Close code used when the post-reconnect auth check is unreachable (not a logout). */
const CLOSE_AUTH_UNVERIFIED = 4000;
const AUTH_CHECK_TIMEOUT_MS = 8000;

export type AuthCheckResult = "authed" | "unauthenticated" | "unreachable";
const MAX_RECONNECT_ELAPSED_MS = 90_000;
const SLOW_RETRY_MS = 15_000;
/** A socket still CONNECTING after this long is dropped (a hung dial never closes). */
const DIAL_TIMEOUT_MS = 15_000;
/** How long a connection must stay up (no reconnect) before the reconnect
 *  backoff is reset to `INITIAL_BACKOFF_MS` (socket-cycling fix). */
const STABLE_BACKOFF_RESET_MS = 10_000;

export function createClientApi() {
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when a socket opens; resets `backoffMs` once the connection has been
   *  stable for `STABLE_BACKOFF_RESET_MS` (see `onopen`). Cleared on close. */
  let stableTimer: ReturnType<typeof setTimeout> | null = null;
  /** Timestamp of the last inbound WS frame from ANY socket. Any frame counts
   *  as liveness (not just an explicit `pong`) so a chatty connection never
   *  false-positives a dead socket. Used by the pong-liveness deadline to
   *  force-close a socket that has gone silent (daemon crash with no close
   *  frame) instead of waiting for the OS-level TCP timeout. */
  let lastFrameAt = Date.now();
  let backoffMs = INITIAL_BACKOFF_MS;
  /** Phase 3: consecutive failed reconnect attempts since the last successful
   *  connection, and when that give-up window started. Used by `scheduleReconnect`
   *  to settle into `"disconnected"` once the bound is exceeded. */
  let reconnectAttempts = 0;
  let reconnectCycleStart: number | null = null;
  /** Phase 4: true once this client has successfully opened a socket before.
   *  The very first connection has no prior token to re-verify, so only
   *  reconnects gate on a `checkAuthStatus()` before flipping to `"online"`. */
  let hasConnectedBefore = false;
  /** Ref-counted subs: multiple components can sub to the same sessionId without
   *  one cleanup tearing down the others. */
  const subRefs = new Map<string, number>();
  /** Active file/tree watchers — replayed on WS reconnect so the daemon's
   *  per-connection chokidar state survives a drop. Keyed by stringified
   *  payload to deduplicate. Each map is refcounted (see `*WatchCounts` below):
   *  the replay entry is only deleted when the LAST consumer unwatches, so one
   *  consumer's `*:unwatch` can't kill the replay entry another still-mounted
   *  consumer depends on. */
  const fileWatches = new Map<
    string,
    { worktreeId: string; path: string; scope?: FileScope }
  >();
  const treeWatches = new Map<string, { worktreeId: string; scope?: FileScope }>();
  /** Refcount per watch key (matching `fileWatches`/`treeWatches` keys): how
   *  many consumers currently hold a subscription. The replay maps above only
   *  drop their entry when the count returns to zero. */
  const fileWatchCounts = new Map<string, number>();
  const treeWatchCounts = new Map<string, number>();
  /** Refcounted JSON-chat subscriptions — multiple components can subscribe to
   *  the same sessionId without one cleanup tearing down the others.
   *  Map<sessionId, { refs, sinceSeq? }>; chat:open sent on 0→1, chat:close sent on 1→0.
   *  `sinceSeq` is stored on the 0→1 transition so WS-reconnect replays can use
   *  the same delta cursor instead of requesting a full tail (cold-start double-open fix). */
  const chatSubs = new Map<string, { refs: number; sinceSeq?: number }>();
  let wsReadyPromise: Promise<void> | null = null;
  const listeners = new Map<string, Set<(e: WSEvent) => void>>();
  /** Bounds the watcher-driven reads below (file body/blob, diff, gutter, tree,
   *  changed paths) to one in flight + one queued per URL — see `latestOnly.ts`. */
  const latestOnly = createLatestOnly();

  let connState: ConnectionState = "offline";
  const connListeners = new Set<(s: ConnectionState) => void>();
  function setConnState(s: ConnectionState) {
    if (connState === s) return;
    connState = s;
    for (const h of connListeners) h(s);
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    // Phase 3: bounded backoff. Past the attempt count or elapsed time, the
    // state stays "disconnected" (also through later dials, so it doesn't
    // flicker) while a slow retry keeps going.
    if (reconnectCycleStart == null) reconnectCycleStart = Date.now();
    reconnectAttempts += 1;
    let delay = SLOW_RETRY_MS;
    if (
      reconnectAttempts > MAX_RECONNECT_ATTEMPTS ||
      Date.now() - reconnectCycleStart > MAX_RECONNECT_ELAPSED_MS
    ) {
      setConnState("disconnected");
    } else {
      delay = backoffMs + Math.random() * 0.3 * backoffMs;
      backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(backoffMs * 1.7));
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void ensureWs();
    }, delay);
  }

  /** The network or the tab came back: dial now instead of waiting out the timer. */
  function retryIfScheduled() {
    if (reconnectTimer && globalThis.document?.visibilityState !== "hidden") void ensureWs();
  }
  globalThis.window?.addEventListener?.("online", retryIfScheduled);
  globalThis.document?.addEventListener?.("visibilitychange", retryIfScheduled);

  /** "connecting"/"offline" never overwrite "disconnected"; only success or a manual Retry clears it. */
  function setDownState(s: "connecting" | "offline") {
    if (connState !== "disconnected") setConnState(s);
  }

  function emit(ev: WSEvent) {
    const star = listeners.get("*");
    if (star) for (const h of star) h(ev);
    const typed = listeners.get(ev.type);
    if (typed) for (const h of typed) h(ev);
  }

  /**
   * Advance a chat subscription's stored `sinceSeq` cursor so a WS reconnect
   * replays only the delta since the last event actually seen, and page a
   * bounded `chat:replay` toward the head.
   *
   * REGRESSION — remote socket cycling (see the daemon's `connection.ts`
   * header). The old code only advanced from a live `session:message` — and
   * even then read the wrong field (`sm.logSeq` instead of `sm.event.logSeq`),
   * so the cursor never moved. A reconnect therefore re-requested the SAME
   * oversized delta forever; the daemon answered with an unbounded
   * `chat:replay`, the write buffer passed 1MB, and the socket was closed 1009
   * → reconnect → same replay. Two changes:
   *   1. Advance from live `session:message.event.logSeq` (the correct field).
   *   2. Advance from `chat:replay` too (max `logSeq` / `nextSeq`), and when the
   *      daemon reports `hasMore`, request the next page with the advanced
   *      cursor so a large backlog arrives in bounded frames.
   */
  function advanceSinceSeq(msg: WSEvent): void {
    let sid: string | undefined;
    let maxSeq = 0;
    let more = false;

    if (msg.type === "session:message" && msg.sessionId != null) {
      sid = msg.sessionId;
      const logSeq = (msg.event as { logSeq?: number } | undefined)?.logSeq;
      if (typeof logSeq === "number") maxSeq = logSeq;
    } else if (msg.type === "chat:replay" && msg.sessionId != null) {
      sid = msg.sessionId;
      for (const e of msg.events) {
        if (typeof e.logSeq === "number" && e.logSeq > maxSeq) maxSeq = e.logSeq;
      }
      if (typeof msg.nextSeq === "number" && msg.nextSeq > maxSeq) maxSeq = msg.nextSeq;
      // Page only delta frames (hasMore present, oldestSeq absent). A tail
      // frame (hasMore + oldestSeq) must never trigger a re-open: it is the
      // overflow answer to an oversized delta (Decision 5) and re-requesting
      // the same oversized delta forever would just reconnect the 1009 loop.
      more = msg.hasMore === true && msg.oldestSeq === undefined;
    }

    if (sid == null) return;

    const entry = chatSubs.get(sid);
    if (entry) {
      const current = entry.sinceSeq ?? 0;
      if (maxSeq > current) {
        chatSubs.set(sid, { ...entry, sinceSeq: maxSeq });
      }
    }

    // A bounded page still has more events beyond `nextSeq` — fetch the next
    // page with the advanced cursor (paced by the network, so a huge backlog
    // can never arrive as one oversized frame).
    if (more && maxSeq > 0 && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "chat:open", sessionId: sid, sinceSeq: maxSeq }));
    }
  }

  /** Classifies the current session. Shared by `api.checkAuthStatus` and the
   *  reconnect gate in `onopen`. Never rejects. Only 401/403 mean "logged out";
   *  network errors, timeouts, 5xx/530/502 and non-JSON 200s (captive portal /
   *  SPA fallback) are "unreachable" — a proxy/daemon hiccup, not a logout. */
  async function checkAuthNow(): Promise<AuthCheckResult> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), AUTH_CHECK_TIMEOUT_MS);
    try {
      const root = baseUrl();
      const res = await apiFetch(`${root}/auth/check`, { signal: ctrl.signal });
      if (res.status === 401 || res.status === 403) return "unauthenticated";
      if (!res.ok) return "unreachable";
      // 200 alone is not proof — require the daemon's `{ok:true}` body.
      const body = await res.json().catch(() => null);
      return body?.ok === true ? "authed" : "unreachable";
    } catch {
      return "unreachable";
    } finally {
      clearTimeout(t);
    }
  }

  /** The one teardown of the live socket. Also used when giving up on a socket
   *  whose close event may be a minute away; that late event is then ignored. */
  function dropSocket(socket: WebSocket, code: number) {
    if (ws !== socket) return;
    ws = null;
    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
    wsReadyPromise = null;
    // 4401/4403 end the retries, so they must not leave "disconnected" (= still retrying) up.
    if (code === 4401 || code === 4403) setConnState("offline");
    else setDownState("offline");
    // Code 4401 = daemon rejected the WS connection due to expired/missing
    // session. Do NOT reconnect — that would hammer the daemon in a tight loop.
    // Instead emit an auth:expired event so the UI can show the LoginScreen.
    if (code === 4401) {
      emit({ type: "auth:expired" } as unknown as WSEvent);
      return;
    }
    // Code 4403 = daemon closed the socket because network access was
    // disabled (a remote/LAN peer). Stay offline and do NOT reconnect.
    if (code === 4403) return;
    scheduleReconnect();
  }

  function ensureWs(): Promise<void> {
    // Before the OPEN shortcut: a socket is OPEN during the auth check, and
    // sends must wait until the client is "online".
    if (wsReadyPromise) return wsReadyPromise;
    if (ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    setDownState("connecting");
    wsReadyPromise = new Promise<void>((resolve) => {
      let socket: WebSocket;
      try {
        socket = new WebSocket(wsUrl());
      } catch {
        wsReadyPromise = null;
        setDownState("offline");
        scheduleReconnect();
        resolve();
        return;
      }
      ws = socket;
      const dialTimer = setTimeout(() => {
        if (ws !== socket || socket.readyState !== WebSocket.CONNECTING) return;
        dropSocket(socket, 1006);
        socket.close();
        resolve();
      }, DIAL_TIMEOUT_MS);
      // Every handler ignores a socket that is no longer the live one.
      socket.onmessage = (ev) => {
        if (ws !== socket) return resolve();
        lastFrameAt = Date.now();
        try {
          const msg = JSON.parse(String(ev.data)) as WSEvent & { type?: string };
          if (msg.type) {
            emit(msg as WSEvent);
            // Phase 5 (file-watch leak fix): a failed `file:watch`/`tree:watch`
            // (e.g. once accumulated leaks exhaust the OS's
            // `fs.inotify.max_user_instances`) is surfaced by the daemon as a
            // `system:error` frame. It has no dedicated UI subscription, so log
            // it — a dead/failed watch is otherwise completely invisible to the
            // user (the "file stopped live-updating" bug with no signal).
            if (msg.type === "system:error") {
              console.warn(
                `[vst] system:error: ${(msg as { message?: string }).message ?? "(no message)"}`,
              );
            }
            // REGRESSION — remote socket cycling (see daemon/src/ws/connection.ts
            // header). The stored `sinceSeq` cursor must advance from BOTH live
            // `session:message` events AND `chat:replay` frames, otherwise a
            // reconnect re-requests the same oversized delta forever:
            //
            //  - The old code read `sm.logSeq` straight off the message, but a
            //    `session:message` carries its cursor as `event.logSeq` — so live
            //    advancement never fired either. Read `event.logSeq`.
            //  - `chat:replay` was never consumed for cursor advancement, so a
            //    failed/partial replay was re-requested identically on every
            //    reconnect (the 1MB close → reconnect → same replay loop).
            //  - `chat:replay` is now a bounded page carrying `nextSeq`/`hasMore`;
            //    the client pages toward the head while `hasMore` is true instead
            //    of asking for the whole backlog in one frame.
            advanceSinceSeq(msg);
          }
        } catch {
          /* ignore */
        }
      };
      socket.onopen = async () => {
        if (ws !== socket) return resolve();
        clearTimeout(dialTimer);
        lastFrameAt = Date.now();
        // Phase 4: on a reconnect (not the very first connection), re-verify
        // auth BEFORE flipping to "online" / emitting ws:open. A daemon restart
        // mints a fresh daemon_token, so a reconnected socket can be accepted at
        // the WS-upgrade layer yet still be unauthenticated — without this gate
        // onopen would briefly flash "Connected" and fire REST refetches that all
        // 401 before the real 4401 close lands a moment later.
        const isReconnect = hasConnectedBefore;
        if (isReconnect) {
          const auth = await checkAuthNow();
          // Socket died or was replaced while awaiting auth — do not act on a
          // since-closed socket (the daemon's 4401 close can land during the await).
          if (ws !== socket) return resolve();
          if (socket.readyState !== WebSocket.OPEN) return;
          if (auth === "unauthenticated") {
            // Reuse the existing 4401 -> auth:expired -> LoginScreen path rather
            // than inventing a second auth-failure mechanism.
            dropSocket(socket, 4401);
            socket.close(4401);
            resolve();
            return;
          }
          if (auth === "unreachable") {
            // Flaky /auth/check must not log the user out: close with a non-auth
            // code so onclose falls through to the normal backoff reconnect.
            // Drop at once: on a dead network the close event is a minute away.
            dropSocket(socket, CLOSE_AUTH_UNVERIFIED);
            socket.close(CLOSE_AUTH_UNVERIFIED);
            resolve();
            return;
          }
        }
        hasConnectedBefore = true;
        reconnectAttempts = 0;
        reconnectCycleStart = null;
        // REGRESSION — socket cycling: the backoff was reset to INITIAL_BACKOFF_MS
        // here, so a connection that dropped and reconnected every ~1s never grew
        // its backoff — it stayed a 1s strobe forever (handshake always succeeds,
        // then the oversized chat:replay kills it again). Only reset the backoff
        // after the connection has been stable for STABLE_BACKOFF_RESET_MS, so a
        // genuinely failing connection backs off properly instead of hammering.
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(() => {
          stableTimer = null;
          // Only reset if this socket is still the live one (no reconnect since).
          if (ws === socket) backoffMs = INITIAL_BACKOFF_MS;
        }, STABLE_BACKOFF_RESET_MS);
        // A pending retry would make `sendWs` drop what "online" listeners send.
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        try {
          setConnState("online");
          if (subRefs.size > 0) {
            socket.send(JSON.stringify({ type: "subscribe", sessionIds: [...subRefs.keys()] }));
          }
          // Replay file/tree watches — daemon's per-connection chokidar state
          // is gone after a drop, so without this the FilePreviewPane silently
          // stops receiving file:changed events until the user remounts it.
          //
          // Replay each key `count` times (not once), matching the number of
          // local subscribers this client had before the drop. The daemon's
          // `retain_file_watcher`/`retain_tree_watcher` only ever take ONE
          // GLOBAL ref per (connection, key) — a repeat `*:watch` for a key
          // this (new, post-reconnect) connection already holds locally just
          // bumps its own local refcount, it never re-touches the shared
          // registry — so this rebuilds the connection's local refcount to
          // match reality without over-incrementing the global one. Without
          // this, a key with 2 local subscribers (e.g. two open
          // FilePreviewPanes on the same file) comes back from a reconnect
          // with local refcount 1: the FIRST of those panes to unmount/unwatch
          // then releases the connection's only global ref and closes the
          // watcher out from under the still-mounted second one.
          for (const [key, w] of fileWatches.entries()) {
            const count = fileWatchCounts.get(key) ?? 1;
            for (let i = 0; i < count; i++) {
              socket.send(
                JSON.stringify({
                  type: "file:watch",
                  worktreeId: w.worktreeId,
                  path: w.path,
                  ...(w.scope ? { scope: w.scope } : {}),
                }),
              );
            }
          }
          for (const [key, w] of treeWatches.entries()) {
            const count = treeWatchCounts.get(key) ?? 1;
            for (let i = 0; i < count; i++) {
              socket.send(
                JSON.stringify({
                  type: "tree:watch",
                  worktreeId: w.worktreeId,
                  ...(w.scope ? { scope: w.scope } : {}),
                }),
              );
            }
          }
          // Re-open JSON chats so the daemon re-subscribes this connection and
          // replays the transcript (chat:replay) after a reconnect.  Use the
          // stored `sinceSeq` so the reconnect only fetches the delta (R2.3).
          for (const [sid, entry] of chatSubs.entries()) {
            socket.send(
              JSON.stringify({
                type: "chat:open",
                sessionId: sid,
                ...(entry.sinceSeq != null ? { sinceSeq: entry.sinceSeq } : {}),
              }),
            );
          }
          // Notify consumers that a fresh handshake landed so they can refetch
          // any server state that might have drifted (persisted caches go stale
          // when the client was offline and another client mutated state).
          emit({ type: "ws:open" });
        } finally {
          // A listener that throws must not leave every later send waiting.
          if (ws === socket) wsReadyPromise = null;
          resolve();
        }
      };
      socket.onerror = () => {
        // close handler will follow and own the reconnect
      };
      socket.onclose = (ev) => {
        if (ws !== socket) return resolve();
        dropSocket(socket, ev.code);
        resolve();
      };
    });
    return wsReadyPromise;
  }

  /** Returns false when the message was dropped. */
  async function sendWs(payload: Record<string, unknown>): Promise<boolean> {
    // Never dial ahead of a scheduled reconnect: a burst of keystrokes would use
    // up every attempt. The message is dropped; onopen replays subscriptions.
    if (reconnectTimer) return false;
    await ensureWs();
    // `wsReadyPromise` set here = a newer dial replaced the one we waited on.
    if (wsReadyPromise || ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }

  const api = {
    ...createArtifactsClient({ baseUrl, apiFetch }),
    ...createBrowserClient({ baseUrl, apiFetch }),
    ...createCommentsClient({ baseUrl, apiFetch }),
    ...createMediaClient({ baseUrl, apiFetch }),
    ...createTranscriptOutlineClient({ baseUrl, apiFetch }),
    ...createDraftTextClient({ baseUrl, apiFetch }),
    ...createRevertClient({ baseUrl, apiFetch }),
    ...createDashboardLayoutClient({ baseUrl, apiFetch }),
    ...createDevicesClient({
      baseUrl,
      apiFetch,
      deviceWsUrl: (id) => {
        const u = new URL(wsUrl("/ws/device"));
        u.searchParams.set("id", id);
        return u.toString();
      },
      onAuthExpired: () => emit({ type: "auth:expired" } as unknown as WSEvent),
    }),

    async health(): Promise<HealthResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/health`);
      return parseJson<HealthResponse>(res);
    },

    async listProjects(): Promise<Project[]> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects`);
      return parseJson<Project[]>(res);
    },

    async addProject(body: AddProjectBody): Promise<AddProjectResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<AddProjectResponse>(res);
    },

    async deleteProject(id: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      return parseJson<{ ok: true }>(res);
    },

    async hideProject(id: string): Promise<{ ok: true; project: Project }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hidden: true }),
      });
      return parseJson<{ ok: true; project: Project }>(res);
    },

    async unhideProject(id: string): Promise<{ ok: true; project: Project }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hidden: false }),
      });
      return parseJson<{ ok: true; project: Project }>(res);
    },

    async setProjectLspEnabled(id: string, enabled: boolean): Promise<Project> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects/${encodeURIComponent(id)}/lsp-enabled`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const data = await parseJson<{ ok: true; project: Project }>(res);
      return data.project;
    },

    async listWorktrees(projectId?: string): Promise<Worktree[]> {
      const root = baseUrl();
      const url = projectId
        ? `${root}/worktrees?${new URLSearchParams({ project: projectId })}`
        : `${root}/worktrees`;
      const res = await apiFetch(url);
      return parseJson<Worktree[]>(res);
    },

    async listProjectBranches(projectId: string): Promise<ProjectBranchesResponse> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/projects/${encodeURIComponent(projectId)}/branches`,
      );
      return parseJson<ProjectBranchesResponse>(res);
    },

    async getProjectMap(projectId: string): Promise<ProjectMapGit> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/projects/${encodeURIComponent(projectId)}/map`,
      );
      return parseJson<ProjectMapGit>(res);
    },

    async gitInitProject(
      projectId: string,
    ): Promise<{ ok: true; isGit: true; defaultBranch: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/projects/${encodeURIComponent(projectId)}/git-init`,
        { method: "POST" },
      );
      return parseJson<{ ok: true; isGit: true; defaultBranch: string | null }>(res);
    },

    async createWorktree(body: CreateWorktreeBody): Promise<Worktree> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Forwarded verbatim (camelCase, matching the daemon's
        // `CreateWorktreeBody`), including the optional `accountId`.
        body: JSON.stringify(body),
      });
      return parseJson<Worktree>(res);
    },

    /**
     * Delete a worktree (always purges the checkout from disk). Live sessions
     * are released/killed by the daemon as part of the delete.
     *
     * `enforceDone: true` opts into the daemon's safety net: the call fails
     * with a 409 `worktree_not_done` if any session is still running. Only
     * Settings → Storage passes it (its bulk-delete UI offers *done* worktrees
     * only); explicit single deletes leave it off and force-clean instead.
     */
    async deleteWorktree(id: string, opts?: { enforceDone?: boolean }): Promise<{ ok: true }> {
      const root = baseUrl();
      const qs = opts?.enforceDone ? "?enforceDone=true" : "";
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}${qs}`, {
        method: "DELETE",
      });
      return parseJson<{ ok: true }>(res);
    },

    async getPendingFileOpens(worktreeId: string): Promise<{ paths: string[] }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(worktreeId)}/pending-file-opens`);
      return parseJson<{ paths: string[] }>(res);
    },

    async clearPendingFileOpens(worktreeId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(worktreeId)}/pending-file-opens`, {
        method: "DELETE",
      });
      return parseJson<{ ok: true }>(res);
    },

    async getDiskUsage(): Promise<DiskUsageResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/disk-usage`);
      return parseJson<DiskUsageResponse>(res);
    },

    async getLspLanguages(): Promise<LspLanguageSurveyResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/lsp/languages`);
      return parseJson<LspLanguageSurveyResponse>(res);
    },

    /**
     * Mark every agent session in a worktree done and RELEASE the worktree's
     * runtime resources: agent panes/processes are killed, terminals are killed
     * and marked exited. Nothing on disk is removed — each session resumes via
     * `resumeSession` (or, for Rich Chat, by sending a message).
     */
    async markWorktreeDone(
      id: string,
    ): Promise<{ ok: true; updated: number; terminalsReleased: number }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/done`, {
        method: "POST",
      });
      return parseJson<{ ok: true; updated: number; terminalsReleased: number }>(res);
    },

    async pinWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      });
      return parseJson<{ ok: true; worktree: Worktree }>(res);
    },

    async unpinWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: false }),
      });
      return parseJson<{ ok: true; worktree: Worktree }>(res);
    },

    async hideWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/hide`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hidden: true }),
      });
      return parseJson<{ ok: true; worktree: Worktree }>(res);
    },

    async unhideWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/hide`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hidden: false }),
      });
      return parseJson<{ ok: true; worktree: Worktree }>(res);
    },

    async setWorktreeLspEnabled(id: string, enabled: boolean): Promise<Worktree> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/lsp-enabled`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const data = await parseJson<{ ok: true; worktree: Worktree }>(res);
      return data.worktree;
    },

    /** Cosmetic rename (F2). Empty string clears back to the default (falls back to `branch`). */
    async renameWorktree(id: string, name: string): Promise<{ ok: true; name: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/rename`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      return parseJson<{ ok: true; name: string | null }>(res);
    },

    /** Persist a new fractional display-order rank (F9). */
    async reorderWorktree(id: string, sortOrder: number): Promise<{ ok: true; sortOrder: number }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/reorder`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sortOrder }),
      });
      return parseJson<{ ok: true; sortOrder: number }>(res);
    },

    /** Update a worktree's permission override (`PATCH /worktrees/:id/permissions`). */
    async patchWorktreePermissions(
      id: string,
      permissionChoice: PermissionChoice,
    ): Promise<PermissionChangeResult> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(id)}/permissions`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionChoice }),
      });
      return parseJson<PermissionChangeResult>(res);
    },

    /** Send a project's full worktree-list order (worktrees + worktree drafts); the server renumbers 0..n. */
    async setWorktreeOrder(projectId: string, ids: string[]): Promise<WorktreeOrderResult> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects/${encodeURIComponent(projectId)}/worktree-order`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      return parseJson<WorktreeOrderResult>(res);
    },

    /** Daemon-persisted ordered id list for a given scope (pinned-order-sync). */
    async getOrderedList(scopeKey: string): Promise<{ scopeKey: string; itemIds: string[]; updatedAt: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/user/ordered-lists/${encodeURIComponent(scopeKey)}`);
      return parseJson<{ scopeKey: string; itemIds: string[]; updatedAt: string | null }>(res);
    },

    /** Persist the full ordered id list for a given scope (pinned-order-sync). */
    async setOrderedList(
      scopeKey: string,
      itemIds: string[],
    ): Promise<{ ok: true; scopeKey: string; itemIds: string[]; updatedAt: string }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/user/ordered-lists/${encodeURIComponent(scopeKey)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemIds }),
      });
      return parseJson<{ ok: true; scopeKey: string; itemIds: string[]; updatedAt: string }>(res);
    },

    async listSessions(worktreeId?: string): Promise<Session[]> {
      const root = baseUrl();
      const url = worktreeId
        ? `${root}/sessions?${new URLSearchParams({ worktree: worktreeId })}`
        : `${root}/sessions`;
      const res = await apiFetch(url);
      return parseJson<Session[]>(res);
    },

    async createSession(body: CreateSessionBody): Promise<Session> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Session>(res);
    },

    /** Create a direct session (no worktree) in a project directory. */
    async createDirectSession(body: CreateDirectSessionBody): Promise<Session> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Session>(res);
    },

    /** Start a new chat of a Vibe (`POST /sessions`, `target: "vibe"`). */
    async createVibeChat(body: CreateVibeChatBody): Promise<Session> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, target: "vibe", type: "agent" }),
      });
      return parseJson<Session>(res);
    },

    /**
     * Create a draft agent session (`state: "drafting"`) — no agent spawned.
     * Returns the created `Session`, or throws an `ApiError` with status 409
     * (body carries `{ existingSessionId }`) when this project already has a
     * draft — the caller navigates to that existing draft.
     */
    async createDraftSession(body: CreateDraftSessionBody): Promise<Session> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, state: "drafting" }),
      });
      return parseJson<Session>(res);
    },

    /** Persist a draft's prompt/config (`PATCH /sessions/:id/draft`). Returns
     *  the derived auto name (first 5 words of the prompt), or null. */
    async updateDraft(
      id: string,
      body: { draftPrompt?: string; draftConfig?: DraftConfig },
      opts?: { keepalive?: boolean },
    ): Promise<{ ok: true; name: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/draft`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive: opts?.keepalive,
      });
      return parseJson<{ ok: true; name: string | null }>(res);
    },

    /** Promote a draft to a live session (`POST /sessions/:id/start`). */
    async startDraft(
      id: string,
      body: { draftPrompt: string; draftConfig: DraftConfig; skipAutoTurn?: boolean; threadIds?: string[] },
    ): Promise<StartDraftResult> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      // A comments hold can refuse the start (`comments_changed`...): every review-capable route parses failures as ReviewApiError.
      return parseReviewJson<StartDraftResult>(res);
    },

    /** Default name the next terminal in this worktree would get ("Terminal N"). */
    async nextTerminalName(worktreeId: string): Promise<string> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(worktreeId)}/next-terminal-name`);
      const { name } = await parseJson<{ name: string }>(res);
      return name;
    },

    /** Pin/unpin a session (toggles pinnedAt). Works for direct + worktree sessions. */
    async pinSession(id: string, pinned: boolean): Promise<{ ok: true; pinnedAt: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned }),
      });
      return parseJson<{ ok: true; pinnedAt: string | null }>(res);
    },

    /** Cosmetic rename. Empty string clears back to the computed default label. */
    async renameSession(id: string, name: string): Promise<{ ok: true; name: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/rename`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      return parseJson<{ ok: true; name: string | null }>(res);
    },

    /** Persist a new fractional display-order rank within the session's scope. */
    async reorderSession(id: string, sortOrder: number): Promise<{ ok: true; sortOrder: number }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/reorder`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sortOrder }),
      });
      return parseJson<{ ok: true; sortOrder: number }>(res);
    },

    /** Archive the current session and spawn a fresh one in its place. */
    async resetSession(id: string, body?: ResetBody): Promise<ResetResult> {
      return postReset(id, body ?? {});
    },

    /** Pick, change, or clear a session's mode in place (applies on next spawn). */
    async patchSessionMode(
      id: string,
      body: PatchSessionModeBody,
    ): Promise<PatchSessionModeResult> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/mode`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<PatchSessionModeResult>(res);
    },

    /**
     * Switch a running session to another account. This is exactly the reset
     * path with an `accountId` (plan Decision 7) — the replacement session id,
     * pin, schedule rows and parent link are handled by the daemon.
     */
    async switchSessionAccount(
      sessionId: string,
      accountId: string,
      opts?: Omit<ResetBody, "accountId">,
    ): Promise<ResetResult> {
      return postReset(sessionId, { ...opts, accountId });
    },

    /**
     * Cancel an in-flight reset/switch (Decision 5). `cancelled: false` means
     * there was nothing to cancel OR the reset already passed its point of no
     * return — in that case the reset completes normally.
     */
    async cancelReset(id: string): Promise<CancelResetResult> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/reset/cancel`, {
        method: "POST",
      });
      return parseJson<CancelResetResult>(res);
    },

    /** Run a standalone handoff turn without archiving/respawning the session. */
    async handoffSession(id: string): Promise<{ ok: true; handoffSummary: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/handoff`, {
        method: "POST",
      });
      return parseJson<{ ok: true; handoffSummary: string | null }>(res);
    },

    /**
     * Mark an agent session done: the daemon kills its tmux pane / pty child and
     * releases its Rich Chat session. The session record, its history and any
     * staged attachments survive, so `resumeSession` brings it back.
     */
    async markSessionDone(id: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/done`, {
        method: "POST",
      });
      return parseJson<{ ok: true }>(res);
    },

    async terminateSession(id: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      return parseJson<{ ok: true }>(res);
    },

    async resumeSession(id: string): Promise<Session> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/resume`, {
        method: "POST",
      });
      return parseJson<Session>(res);
    },

    async delinkSession(id: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/delink`, {
        method: "PATCH",
      });
      return parseJson<{ ok: true }>(res);
    },

    /** Spawn records of the agents this session (or one it replaced) started. */
    async listSpawns(sessionId: string): Promise<SpawnRecord[]> {
      const res = await apiFetch(`${baseUrl()}/sessions/${encodeURIComponent(sessionId)}/spawns`);
      return (await parseJson<SpawnsResponse>(res)).spawns;
    },

    async getSessionPermissions(id: string): Promise<SessionPermissions> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/permissions`);
      return parseJson<SessionPermissions>(res);
    },

    async patchSessionPermissions(
      id: string,
      permissionChoice: PermissionChoice,
    ): Promise<SessionPermissions> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(id)}/permissions`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionChoice }),
      });
      return parseJson<SessionPermissions>(res);
    },

    async answerSessionPermission(
      id: string,
      requestId: string,
      choice: PermissionAnswerChoice,
    ): Promise<SessionPermissions> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(id)}/permissions/requests/${encodeURIComponent(requestId)}/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ choice }),
        },
      );
      return parseJson<SessionPermissions>(res);
    },

    async deleteSessionAllowedKind(
      id: string,
      kind: ToolKind,
    ): Promise<SessionPermissions> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(id)}/permissions/allowed/${encodeURIComponent(kind)}`,
        { method: "DELETE" },
      );
      return parseJson<SessionPermissions>(res);
    },

    async restartSessionPermissions(id: string): Promise<SessionPermissions> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(id)}/permissions/restart`,
        { method: "POST" },
      );
      return parseJson<SessionPermissions>(res);
    },


    /** `GET .../stat/*path` (in-root, relative only) or `GET .../artifacts/:artifactId/stat` (outside or inside root).
     *  An absolute path without `artifactId` is refused locally: the in-root route would 403 it anyway. */
    async statPath(scopeId: string, filePath: string, scope: FileScope = "worktree", artifactId?: string): Promise<FileStat> {
      if (artifactId !== undefined) {
        const url = `${fileBase(scope, scopeId)}/artifacts/${encodeURIComponent(artifactId)}/stat`;
        const res = await apiFetch(url);
        return parseJson<FileStat>(res);
      }
      if (filePath.startsWith("/")) throw new ApiError("Absolute path", 403);
      const encoded = filePath.split("/").map(encodeURIComponent).join("/");
      const res = await apiFetch(`${fileBase(scope, scopeId)}/stat/${encoded}`);
      return parseJson<FileStat>(res);
    },

    /** `absolute: true` sends the whole absolute path as ONE encoded segment (`%2Ftmp%2Fa.png`, proxy-safe):
     *  the daemon's read gate then serves it only when it is inside the root or a live artifact. */
    async getFileBlob(worktreeId: string, filePath: string, scope: FileScope = "worktree", opts?: { absolute?: boolean }): Promise<Blob> {
      const path = opts?.absolute ? encodeURIComponent(filePath) : filePath.replace(/^\/+/, "");
      const url = `${fileBase(scope, worktreeId)}/files/${path}`;
      // Same URL as `getFile`, different body type: the key prefix keeps the two from sharing a result.
      return latestOnly(`blob ${url}`, async () => {
        const res = await apiFetch(url);
        if (!res.ok) throw new ApiError("Failed to fetch file", res.status);
        return res.blob();
      });
    },

    async getFile(worktreeId: string, filePath: string, scope: FileScope = "worktree"): Promise<string> {
      const path = filePath.replace(/^\/+/, "");
      const url = `${fileBase(scope, worktreeId)}/files/${path}`;
      return latestOnly(`text ${url}`, async () => {
        const res = await apiFetch(url);
        if (res.status === 422) throw new ApiError("File too large to preview", 422);
        if (!res.ok) {
          const text = await res.text();
          let msg = text;
          try {
            const j = JSON.parse(text) as { error?: string; message?: string };
            msg = j.error ?? j.message ?? text;
          } catch { /* not JSON, keep raw text */ }
          throw new ApiError(msg, res.status);
        }
        return res.text();
      });
    },

    async getDiff(
      worktreeId: string,
      filePath: string,
      scope: "local" | "branch" | "commit",
      sha?: string,
      fileScope: FileScope = "worktree",
      submodule?: string,
      compareBase?: CompareBase,
      /** Folder base: `filePath` is relative to it. */
      dir?: string,
    ): Promise<string> {
      const path = filePath.replace(/^\/+/, "");
      const q = new URLSearchParams({ scope });
      if (scope === "commit" && sha) q.set("sha", sha);
      if (submodule) q.set("submodule", submodule);
      if (scope === "branch" && compareBase === "default") q.set("base", "default");
      if (dir) q.set("dir", dir);
      const url = `${fileBase(fileScope, worktreeId)}/diff/${path}?${q}`;
      return latestOnly(url, async () => {
        const res = await apiFetch(url);
        const text = await res.text();
        if (!res.ok) {
          if (res.status === 422) {
            try {
              const j = JSON.parse(text) as { message?: string; error?: string };
              throw new ApiError(j.message ?? j.error ?? text, 422);
            } catch (e) {
              if (e instanceof ApiError) throw e;
              throw new ApiError(text, 422);
            }
          }
          throw new ApiError(text || res.statusText, res.status);
        }
        return text;
      });
    },

    async tree(worktreeId: string, path: string, scope: FileScope = "worktree", dir?: string): Promise<TreeEntry[]> {
      const q = new URLSearchParams({ path: path.replace(/^\/+/, "") });
      if (dir) q.set("dir", dir);
      const url = `${fileBase(scope, worktreeId)}/tree?${q}`;
      return latestOnly(url, async () => parseJson<TreeEntry[]>(await apiFetch(url)));
    },

    /**
     * Flat list of every file path in the worktree, for Quick Open fuzzy
     * search. Cheap to call once per worktree (~50-100 ms on most repos);
     * the caller should cache and invalidate on `tree:changed`.
     *
     * Accepts an optional `AbortSignal` so callers can cancel the in-flight
     * request — important under React 18 strict mode where effects double-
     * invoke (without abort we'd fire two HTTP requests on every mount).
     */
    async fileList(
      worktreeId: string,
      signal?: AbortSignal,
      scope: FileScope = "worktree",
      dir?: string,
    ): Promise<{ files: string[]; truncated: boolean; source: "ripgrep" | "node" }> {
      const q = dir ? `?${new URLSearchParams({ dir })}` : "";
      const res = await apiFetch(`${fileBase(scope, worktreeId)}/file-list${q}`, { signal });
      return parseJson<{ files: string[]; truncated: boolean; source: "ripgrep" | "node" }>(res);
    },

    /** Durable open-file set — the same `openFiles` state `vst files ls` reads. */
    async listOpenFiles(id: string, scope: FileScope = "worktree"): Promise<{ paths: string[] }> {
      // A Vibe keeps no daemon-side open-files list: its tabs live in this window.
      if (scope === "vibe") return { paths: [] };
      const res = await apiFetch(`${fileBase(scope, id)}/open-files`);
      return parseJson<{ paths: string[] }>(res);
    },

    /** Add a path to the durable open-file set; returns the full updated list. */
    async openFileDurable(
      id: string,
      path: string,
      scope: FileScope = "worktree",
      replaces?: string,
    ): Promise<{ paths: string[] }> {
      if (scope === "vibe") return { paths: [] };
      const res = await apiFetch(`${fileBase(scope, id)}/open-files`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, ...(replaces ? { replaces } : {}), clientId: getClientId() }),
      });
      return parseJson<{ paths: string[] }>(res);
    },

    /** Resolve a link path inside a worktree or project root. */
    async resolveLink(
      id: string,
      body: { path: string; cwd?: string },
      scope: FileScope = "worktree"
    ): Promise<ResolveLinkResult> {
      const res = await apiFetch(`${fileBase(scope, id)}/resolve-link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<ResolveLinkResult>(res);
    },

    /** Which candidate shas are commits here (<= 20, `^[0-9a-f]{7,40}$`), plus the repo's forge. */
    async resolveRefs(
      id: string,
      body: { shas: string[] },
      scope: FileScope = "worktree"
    ): Promise<ResolveRefsResult> {
      // A Vibe's folder is plain: no commits or forge to resolve against.
      if (scope === "vibe") return { commits: {}, forge: null };
      const res = await apiFetch(`${fileBase(scope, id)}/resolve-refs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<ResolveRefsResult>(res);
    },

    /** Remove a path from the durable open-file set; returns the full updated list. */
    async closeFileDurable(id: string, path: string, scope: FileScope = "worktree"): Promise<{ paths: string[] }> {
      if (scope === "vibe") return { paths: [] };
      const res = await apiFetch(`${fileBase(scope, id)}/open-files`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, clientId: getClientId() }),
      });
      return parseJson<{ paths: string[] }>(res);
    },

    /** Clear the whole durable open-file set (Close all); returns the (empty) list. */
    async closeAllFilesDurable(id: string, scope: FileScope = "worktree"): Promise<{ paths: string[] }> {
      if (scope === "vibe") return { paths: [] };
      const res = await apiFetch(`${fileBase(scope, id)}/open-files`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true, clientId: getClientId() }),
      });
      return parseJson<{ paths: string[] }>(res);
    },

    async search(
      worktreeId: string,
      opts: { q: string; re?: boolean; case?: boolean; word?: boolean; glob?: string; limit?: number; dir?: string },
      signal?: AbortSignal,
      scope: FileScope = "worktree",
    ): Promise<SearchResult> {
      const q = new URLSearchParams({ q: opts.q });
      if (opts.re) q.set("re", "true");
      if (opts.case) q.set("case", "true");
      if (opts.word) q.set("word", "true");
      if (opts.glob) q.set("glob", opts.glob);
      if (opts.limit != null) q.set("limit", String(opts.limit));
      if (opts.dir) q.set("dir", opts.dir);
      const res = await apiFetch(`${fileBase(scope, worktreeId)}/search?${q}`, { signal });
      return parseJson<SearchResult>(res);
    },

    /** Query the daemon's server-owned, incrementally-updated filename index. */
    async fileSearch(
      id: string,
      q: string,
      limit: number | undefined,
      signal?: AbortSignal,
      scope: FileScope = "worktree",
      dir?: string,
    ): Promise<FileSearchResult> {
      const params = new URLSearchParams({ q });
      if (limit != null) params.set("limit", String(limit));
      if (dir) params.set("dir", dir);
      const res = await apiFetch(`${fileBase(scope, id)}/file-search?${params}`, {
        signal,
      });
      return parseJson<FileSearchResult>(res);
    },

    async getGutter(
      worktreeId: string,
      path: string,
      signal?: AbortSignal,
      scope: FileScope = "worktree",
      /** `"branch"` marks lines relative to the base-branch fork point (worktrees
       *  only); default `"local"` is relative to HEAD. */
      gutterScope: "local" | "branch" = "local",
      compareBase?: CompareBase,
    ): Promise<GutterResult> {
      // A Vibe's folder is plain: no git, so nothing to mark and nothing changed.
      if (scope === "vibe") return { added: [], deleted: [], modified: [] };
      const encodedPath = path.split("/").map(encodeURIComponent).join("/");
      const branchQuery = compareBase === "default" ? "?scope=branch&base=default" : "?scope=branch";
      const q = gutterScope === "branch" && scope === "worktree" ? branchQuery : "";
      const url = `${fileBase(scope, worktreeId)}/gutter/${encodedPath}${q}`;
      // A caller-owned abort signal must not cancel a request other callers share.
      if (signal) return parseJson<GutterResult>(await apiFetch(url, { signal }));
      return latestOnly(url, async () => parseJson<GutterResult>(await apiFetch(url)));
    },

    async listChangedPaths(
      worktreeId: string,
      scope: "local" | "branch" | "commit" = "local",
      sha?: string,
      fileScope: FileScope = "worktree",
      submodule?: string,
      compareBase?: CompareBase,
      dir?: string,
    ): Promise<ChangedPathEntry[]> {
      if (fileScope === "vibe") return [];
      const q = new URLSearchParams({ scope });
      if (scope === "commit" && sha) q.set("sha", sha);
      if (submodule) q.set("submodule", submodule);
      if (scope === "branch" && compareBase === "default") q.set("base", "default");
      if (dir) q.set("dir", dir);
      const url = `${fileBase(fileScope, worktreeId)}/changed-paths?${q}`;
      return latestOnly(
        url,
        async () => parseJson<ChangedPathEntry[]>(await apiFetch(url)),
        { backoff: true },
      );
    },

    /** Fetch the whole in-memory diffstat cache (GET /worktrees/diffstats). */
    async getDiffStats(): Promise<DiffStatsSnapshot> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/diffstats`);
      return parseJson<DiffStatsSnapshot>(res);
    },

    /** Aggregate `+insertions -deletions` against the worktree's base branch
     *  (Requirement 10, LeftSidebar's LOC indicator). */
    async getDiffStat(worktreeId: string, dir?: string): Promise<DiffStat> {
      const q = new URLSearchParams({ scope: "branch" });
      if (dir) q.set("dir", dir);
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/worktrees/${encodeURIComponent(worktreeId)}/diffstat?${q}`,
      );
      return parseJson<DiffStat>(res);
    },

    /** Tell the daemon which worktree the client just opened, so the PR and
     *  diffstat pollers can refresh it sooner (1 s debounce / top priority).
     *  Fire-and-forget: `204`, no body — never worth surfacing to the user. */
    async focusWorktree(worktreeId: string): Promise<void> {
      const root = baseUrl();
      await apiFetch(`${root}/worktrees/${encodeURIComponent(worktreeId)}/focus`, {
        method: "POST",
      });
    },

    /** Commit history for the worktree, most-recent-first, with per-commit diffstat. */
    async listCommits(
      worktreeId: string,
      limit = 200,
      fileScope: FileScope = "worktree",
      submodule?: string,
      compareBase?: CompareBase,
      dir?: string,
    ): Promise<CommitLogEntry[]> {
      const q = new URLSearchParams({ limit: String(limit) });
      if (dir) q.set("dir", dir);
      if (submodule) q.set("submodule", submodule);
      if (compareBase === "default") q.set("base", "default");
      const res = await apiFetch(`${fileBase(fileScope, worktreeId)}/commits?${q}`);
      const { commits } = await parseJson<CommitsResult>(res);
      return commits;
    },

    /** Best-effort PR/MR lookup for the worktree's branch; null if there
     *  is none, the remote isn't a supported forge, or the lookup couldn't be checked
     *  (transient failure, no credentials) — switches on `kind` rather than
     *  blindly casting the response, so a shape change here fails loudly
     *  instead of silently blanking the PR banner. */
    async getPr(worktreeId: string): Promise<PrInfo | null> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/worktrees/${encodeURIComponent(worktreeId)}/pr`);
      const result = await parseJson<PrLookupResult>(res);
      return result.kind === "pr" ? result.pr : null;
    },

    /** Top-level `.gitmodules` submodules for the worktree, for the VCS tool
     *  tab's "Submodules" section. */
    async listSubmodules(
      worktreeId: string,
      fileScope: FileScope = "worktree",
      compareBase?: CompareBase,
    ): Promise<SubmoduleInfo[]> {
      const q = compareBase === "default" ? "?base=default" : "";
      const res = await apiFetch(`${fileBase(fileScope, worktreeId)}/submodules${q}`);
      const { submodules } = await parseJson<{ submodules: SubmoduleInfo[] }>(res);
      return submodules;
    },

    async listModes(): Promise<Mode[]> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/modes`);
      return parseJson<Mode[]>(res);
    },

    async getSupportedClis(): Promise<SupportedCli[]> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/supported-clis`);
      return parseJson<SupportedCli[]>(res);
    },

    async listCliModels(cli: CliId): Promise<{ models: string[]; error?: string }> {
      const root = baseUrl();
      const q = new URLSearchParams({ cli });
      const res = await apiFetch(`${root}/cli-models?${q}`);
      return parseJson<{ models: string[]; error?: string }>(res);
    },

    async createMode(body: CreateModeBody): Promise<Mode> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/modes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Mode>(res);
    },

    async updateMode(id: string, body: UpdateModeBody): Promise<Mode> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/modes/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Mode>(res);
    },

    async deleteMode(id: string): Promise<{ ok: true; affectedSessions: number }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/modes/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      return parseJson<{ ok: true; affectedSessions: number }>(res);
    },

    // ── OOBE onboarding ─────────────────────────────────────────────────────────

    async getOobeState(): Promise<OobeState> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/oobe/state`);
      return parseJson<OobeState>(res);
    },

    async confirmOobeStep1(defaultProjectsDir: string): Promise<{ ok: true; defaultProjectsDir: string }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/oobe/step1`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ defaultProjectsDir }),
      });
      return parseJson<{ ok: true; defaultProjectsDir: string }>(res);
    },

    async detectAndBundleOobe(): Promise<DetectAndBundleResult> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/oobe/detect-and-bundle`, {
        method: "POST",
      });
      return parseJson<DetectAndBundleResult>(res);
    },

    async createStarterBundle(cli: CliId): Promise<StarterBundleResult> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/modes/${encodeURIComponent(cli)}/starter-bundle`, {
        method: "POST",
      });
      return parseJson<StarterBundleResult>(res);
    },

    async completeOobe(): Promise<{ ok: true; completed: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/oobe/complete`, {
        method: "POST",
      });
      return parseJson<{ ok: true; completed: true }>(res);
    },

    async confirmOobeStep2(): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/oobe/step2`, { method: "POST" });
      return parseJson<{ ok: true }>(res);
    },

    // ── Doctor ──────────────────────────────────────────────────────────────────

    async getDoctorReport(): Promise<DoctorReport> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/doctor`);
      return parseJson<DoctorReport>(res);
    },

    /** Kill one orphan tmux session. 404 `NOT_ORPHAN` when it is no longer orphaned. */
    async killOrphanSession(name: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/doctor/orphan-sessions/${encodeURIComponent(name)}/kill`, {
        method: "POST",
      });
      return parseJson<{ ok: true }>(res);
    },

    // ── Settings ────────────────────────────────────────────────────────────────

    async getSettings(): Promise<Settings> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/settings`);
      return parseJson<Settings>(res);
    },

    async updateSettings(
      body: Partial<Settings> & {
        resetMarkdownStyle?: boolean;
        defaultChannelByCli?: Partial<Record<CliId, "tmux" | "json" | null>>;
      },
    ): Promise<{ ok: true; permissions?: PermissionChangeResult }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<{ ok: true; permissions?: PermissionChangeResult }>(res);
    },

    // ── MCP server ──────────────────────────────────────────────────────────────

    async getMcp(): Promise<McpStatusResponse> {
      const res = await apiFetch(`${baseUrl()}/mcp`);
      return parseJson<McpStatusResponse>(res);
    },

    async enableMcp(body: McpEnableBody): Promise<McpStatus> {
      const res = await apiFetch(`${baseUrl()}/mcp/enable`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<McpStatus>(res);
    },

    async disableMcp(): Promise<McpStatus> {
      const res = await apiFetch(`${baseUrl()}/mcp/disable`, { method: "POST" });
      return parseJson<McpStatus>(res);
    },

    async retryMcp(body: McpRetryBody = {}): Promise<McpStatus> {
      const res = await apiFetch(`${baseUrl()}/mcp/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<McpStatus>(res);
    },

    async mcpSignIn(): Promise<McpSignInResult> {
      const res = await apiFetch(`${baseUrl()}/mcp/sign-in`, { method: "POST" });
      return parseJson<McpSignInResult>(res);
    },

    async createMcpConnectCode(access: McpAccess): Promise<McpConnectCode> {
      const res = await apiFetch(`${baseUrl()}/mcp/connect-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access } satisfies McpAccessBody),
      });
      return parseJson<McpConnectCode>(res);
    },

    async cancelMcpConnectCode(): Promise<McpStatus> {
      const res = await apiFetch(`${baseUrl()}/mcp/connect-code`, { method: "DELETE" });
      return parseJson<McpStatus>(res);
    },

    async setMcpAccess(clientId: string, access: McpAccess): Promise<McpStatus> {
      const res = await apiFetch(`${baseUrl()}/mcp/apps/${encodeURIComponent(clientId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access } satisfies McpAccessBody),
      });
      return parseJson<McpStatus>(res);
    },

    async removeMcpApp(clientId: string): Promise<McpStatus> {
      const res = await apiFetch(`${baseUrl()}/mcp/apps/${encodeURIComponent(clientId)}`, { method: "DELETE" });
      return parseJson<McpStatus>(res);
    },

    // ── Harness limits ──────────────────────────────────────────────────────────

    async getLimits(): Promise<LimitsSnapshot> {
      const res = await apiFetch(`${baseUrl()}/limits`);
      return parseJson<LimitsSnapshot>(res);
    },

    async refreshLimits(): Promise<LimitsRefreshResult> {
      const res = await apiFetch(`${baseUrl()}/limits/refresh`, { method: "POST" });
      return parseJson<LimitsRefreshResult>(res);
    },

    async setLimitSlots(slots: [LimitSlotRef, LimitSlotRef]): Promise<LimitsSnapshot> {
      const res = await apiFetch(`${baseUrl()}/limits/slots`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slots }),
      });
      return parseJson<LimitsSnapshot>(res);
    },

    // ── Accounts ────────────────────────────────────────────────────────────────

    /** Every account of every CLI that supports accounts, incl. each CLI's
     *  virtual System row; pending sign-ins excluded. */
    async getAccounts(): Promise<AccountSummary[]> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/accounts`);
      const { accounts } = await parseJson<{ accounts: AccountSummary[] }>(res);
      return accounts;
    },

    /** Create an API-key account. The key is write-only — never echoed back. */
    async createApiKeyAccount(body: CreateApiKeyAccountBody): Promise<AccountSummary> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/accounts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<AccountSummary>(res);
    },

    /** Check a chosen account folder without writing anything (read-only). */
    async validateAccountPath(body: AccountFolderBody): Promise<ValidateAccountPathResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/accounts/validate-path`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<ValidateAccountPathResponse>(res);
    },

    /** Add an account whose folder is chosen (or created) by the user. */
    async addFolderAccount(body: AccountFolderBody): Promise<AddFolderAccountResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/accounts/folder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<AddFolderAccountResponse>(res);
    },

    /** Start a vendor sign-in; the daemon opens a Terminal session for it. */
    async startAccountSignIn(body: StartSignInBody): Promise<StartSignInResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/accounts/sign-in`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<StartSignInResponse>(res);
    },

    /** Name the account a finished sign-in produced. */
    async finishAccountSignIn(attemptId: string, body: FinishSignInBody): Promise<AccountSummary> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/accounts/sign-in/${encodeURIComponent(attemptId)}/finish`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      return parseJson<AccountSummary>(res);
    },

    /** Cancel a sign-in attempt (deletes the half-made folder; idempotent). */
    async cancelAccountSignIn(attemptId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/accounts/sign-in/${encodeURIComponent(attemptId)}`, {
        method: "DELETE",
      });
      return parseJson<{ ok: true }>(res);
    },

    /** Re-sign-in of an existing signed-out account (no label). */
    async restartAccountSignIn(
      cli: string,
      id: string,
      worktreeId: string,
    ): Promise<StartSignInResponse> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/accounts/${encodeURIComponent(cli)}/${encodeURIComponent(id)}/sign-in`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ worktreeId }),
        },
      );
      return parseJson<StartSignInResponse>(res);
    },

    /** Rename an account; `null` clears the label back to the computed name. */
    async renameAccount(cli: string, id: string, label: string | null): Promise<AccountSummary> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/accounts/${encodeURIComponent(cli)}/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ label }),
        },
      );
      return parseJson<AccountSummary>(res);
    },

    /** Set the CLI's default account (`"system"` allowed); returns that CLI's rows. */
    async setDefaultAccount(cli: string, accountId: string): Promise<AccountSummary[]> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/accounts/${encodeURIComponent(cli)}/default`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      const { accounts } = await parseJson<{ accounts: AccountSummary[] }>(res);
      return accounts;
    },

    /** How many sessions this account is (or was) used by. */
    async getAccountUsage(cli: string, id: string): Promise<AccountUsage> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/accounts/${encodeURIComponent(cli)}/${encodeURIComponent(id)}/usage`,
      );
      return parseJson<AccountUsage>(res);
    },

    /** Re-read the account's identity via the vendor's own command. */
    async refreshAccount(cli: string, id: string): Promise<AccountSummary> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/accounts/${encodeURIComponent(cli)}/${encodeURIComponent(id)}/refresh`,
        { method: "POST" },
      );
      return parseJson<AccountSummary>(res);
    },

    /** Remove an account; the daemon stops its running sessions first. */
    async removeAccount(cli: string, id: string): Promise<RemoveAccountResponse> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/accounts/${encodeURIComponent(cli)}/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      return parseJson<RemoveAccountResponse>(res);
    },

    // ── Skills ──────────────────────────────────────────────────────────────────

    async getSkills(): Promise<SkillsResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/skills`);
      return parseJson<SkillsResponse>(res);
    },

    // ── Create Project ──────────────────────────────────────────────────────────

    async createProject(body: CreateProjectBody): Promise<CreateProjectResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/projects/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<CreateProjectResponse>(res);
    },

    // ── Filesystem autocomplete ─────────────────────────────────────────────────

    async fsComplete(path: string): Promise<FsCompleteResponse> {
      const root = baseUrl();
      const q = new URLSearchParams({ path });
      const res = await apiFetch(`${root}/fs/complete?${q}`);
      return parseJson<FsCompleteResponse>(res);
    },

    async checkFsPath(path: string): Promise<FsCheckResponse> {
      const root = baseUrl();
      const q = new URLSearchParams({ path });
      const res = await apiFetch(`${root}/fs/check?${q}`);
      return parseJson<FsCheckResponse>(res);
    },

    async send(message: {
      type: "file:watch" | "file:unwatch" | "tree:watch" | "tree:unwatch" | "ping";
      worktreeId?: string;
      path?: string;
      scope?: FileScope;
    }): Promise<void> {
      // Track watches so they can be re-sent on reconnect, refcounted so one
      // consumer's unwatch doesn't drop the replay entry another still-mounted
      // consumer needs (tree:watch has multiple simultaneous consumers; file:watch
      // can too via two mounted FilePreviewPanes watching the same path).
      if (message.worktreeId) {
        if (message.type === "file:watch" && message.path) {
          const k = `${message.worktreeId}:${message.path}`;
          fileWatchCounts.set(k, (fileWatchCounts.get(k) ?? 0) + 1);
          fileWatches.set(k, {
            worktreeId: message.worktreeId,
            path: message.path,
            ...(message.scope ? { scope: message.scope } : {}),
          });
        } else if (message.type === "file:unwatch" && message.path) {
          const k = `${message.worktreeId}:${message.path}`;
          const c = (fileWatchCounts.get(k) ?? 1) - 1;
          if (c <= 0) {
            fileWatchCounts.delete(k);
            fileWatches.delete(k);
          } else {
            fileWatchCounts.set(k, c);
          }
        } else if (message.type === "tree:watch") {
          const k = message.worktreeId;
          treeWatchCounts.set(k, (treeWatchCounts.get(k) ?? 0) + 1);
          treeWatches.set(k, {
            worktreeId: message.worktreeId,
            ...(message.scope ? { scope: message.scope } : {}),
          });
        } else if (message.type === "tree:unwatch") {
          const k = message.worktreeId;
          const c = (treeWatchCounts.get(k) ?? 1) - 1;
          if (c <= 0) {
            treeWatchCounts.delete(k);
            treeWatches.delete(k);
          } else {
            treeWatchCounts.set(k, c);
          }
        }
      }
      await sendWs(message);
    },

    /** Resolves false when offline dropped it; the caller must re-attach. */
    async openSession(sessionId: string, cols: number, rows: number): Promise<boolean> {
      return sendWs({ type: "session:open", sessionId, cols, rows });
    },

    async closeSession(sessionId: string): Promise<void> {
      await sendWs({ type: "session:close", sessionId });
    },

    async sendKeystroke(sessionId: string, data: string): Promise<void> {
      await sendWs({ type: "session:input", sessionId, data });
    },

    // Diagnostic channel (mobile double-text investigation): ship batched input/
    // composition events to the daemon's input-debug log. Best-effort — never
    // throw into the caller (the terminal hot path).
    async sendDebug(entries: Record<string, unknown>[]): Promise<void> {
      try {
        await sendWs({ type: "debug:log", entries });
      } catch {
        /* ignore */
      }
    },

    async resizeSession(sessionId: string, cols: number, rows: number): Promise<void> {
      await sendWs({ type: "session:resize", sessionId, cols, rows });
    },

    /** Tell the daemon which in-app Browser pane owns agent browser commands. */
    async browserPaneFocus(
      targetId: string,
      scopeKind: BrowserPaneFocusMessage["scopeKind"],
      scopeId: string,
      active: boolean,
      keepalive?: boolean,
    ): Promise<void> {
      await sendWs({ type: "browser:pane-focus", targetId, scopeKind, scopeId, active, ...(keepalive ? { keepalive } : {}) });
    },

    // ── JSON agent chat ─────────────────────────────────────────────────────────

    /** Subscribe to a JSON session's normalized event stream. The daemon replies
     *  with `chat:replay` (bounded tail-N turns) then live `session:message`/
     *  `session:meta`. Pass `sinceSeq` on reconnect to replay only the delta of
     *  events newer than that `logSeq` instead of a fresh tail snapshot (R2.3).
     *
     *  Refcounted: multiple callers may open the same sessionId; chat:open is
     *  only sent to the daemon on the first (0→1) open. */
    async openChat(sessionId: string, sinceSeq?: number): Promise<void> {
      const entry = chatSubs.get(sessionId);
      const prev = entry?.refs ?? 0;
      if (prev === 0) {
        // First subscriber: store sinceSeq for WS-reconnect replays.
        chatSubs.set(sessionId, { refs: 1, sinceSeq });
        await sendWs({ type: "chat:open", sessionId, ...(sinceSeq != null ? { sinceSeq } : {}) });
      } else {
        // Subsequent subscriber: increment ref-count, preserve stored sinceSeq.
        chatSubs.set(sessionId, { refs: prev + 1, sinceSeq: entry?.sinceSeq });
      }
    },

    /** Re-request a full tail replay for an ALREADY-open chat (the "Retry"
     *  after a failed/unanswered load). Unlike `openChat`, sends `chat:open`
     *  even when other subscribers hold the session (the refcount would make a
     *  close+open a no-op on the wire) and does not change the refcount; the
     *  daemon replaces this connection's prior subscription for the session.
     *  Falls back to a plain `openChat` when nothing holds it. */
    async reopenChat(sessionId: string): Promise<void> {
      const entry = chatSubs.get(sessionId);
      if (!entry || entry.refs <= 0) {
        await api.openChat(sessionId);
        return;
      }
      // Reconnect replays must also ask for a fresh tail now.
      chatSubs.set(sessionId, { refs: entry.refs, sinceSeq: undefined });
      if (ws?.readyState !== WebSocket.OPEN) {
        // The handshake's onopen re-sends `chat:open` for every chatSubs entry
        // (now without sinceSeq) — sending here too would replay twice.
        await ensureWs();
        return;
      }
      ws.send(JSON.stringify({ type: "chat:open", sessionId }));
    },

    /** Refcounted close: chat:close is only sent to the daemon when the last
     *  subscriber closes (count drops to 0). Guards against going negative. */
    async closeChat(sessionId: string): Promise<void> {
      const entry = chatSubs.get(sessionId);
      const prev = entry?.refs ?? 0;
      if (prev <= 0) {
        console.warn(`[client] closeChat called with no open subscription for ${sessionId}`);
        chatSubs.delete(sessionId);
        return;
      }
      const next = prev - 1;
      if (next === 0) {
        chatSubs.delete(sessionId);
        await sendWs({ type: "chat:close", sessionId });
      } else {
        chatSubs.set(sessionId, { refs: next, sinceSeq: entry?.sinceSeq });
      }
    },

    /** Enqueue a user turn. Always accepted (202) — queued behind a running turn.
     *  `queue: true` forces a FIFO enqueue (never steers); the default steers a
     *  running turn when the agent supports it.
     *
     *  `clientMessageId` is the idempotency key of one send ATTEMPT (the daemon
     *  answers a repeat with 200 + the original turn and enqueues nothing); a
     *  caller that may re-send the same payload passes its own, otherwise one is
     *  minted per call. A request that never got an HTTP response (`TypeError`)
     *  is retried once, after a short pause, with the SAME id.
     *
     *  `sendNow` ("Enter is send now"): steer when eligible, otherwise interrupt
     *  the active turn and run this turn immediately. Ignored by the daemon when
     *  `queue` forces FIFO queueing. */
    async sendChat(
      sessionId: string,
      message: string,
      attachmentIds?: string[],
      queue?: boolean,
      mentions?: Mention[],
      /** Comment threads to send with this turn (`message` may be empty). A failure is a
       *  `ReviewApiError` (`comments_changed {remaining}`, `comments_too_large {limit}`, `not_attached`). */
      threadIds?: string[],
      clientMessageId?: string,
      sendNow?: boolean,
    ): Promise<SendChatResponse> {
      const root = baseUrl();
      const init: RequestInit = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          ...(attachmentIds?.length ? { attachmentIds } : {}),
          ...(queue ? { queue: true } : {}),
          ...(mentions?.length ? { mentions } : {}),
          ...(threadIds?.length ? { threadIds } : {}),
          clientMessageId: clientMessageId ?? randomId(),
          ...(sendNow ? { sendNow: true } : {}),
        }),
      };
      const url = `${root}/sessions/${encodeURIComponent(sessionId)}/chat`;
      let res: Response;
      try {
        res = await apiFetch(url, init);
      } catch (err) {
        // No HTTP response at all (network drop): the daemon may or may not have
        // the turn. Same body ⇒ same id ⇒ the daemon dedupes either way.
        if (!(err instanceof TypeError)) throw err;
        await new Promise((r) => setTimeout(r, SEND_CHAT_RETRY_DELAY_MS));
        res = await apiFetch(url, init);
      }
      return parseReviewJson<SendChatResponse>(res);
    },

    /** Abort the active turn (keeps queued turns). */
    async stopChat(sessionId: string, turnId?: string): Promise<{ ok: true; stopped?: boolean }> {
      const root = baseUrl();
      const path = turnId
        ? `${root}/sessions/${encodeURIComponent(sessionId)}/chat/stop/${encodeURIComponent(turnId)}`
        : `${root}/sessions/${encodeURIComponent(sessionId)}/chat/stop`;
      const res = await apiFetch(path, {
        method: "POST",
      });
      return parseJson<{ ok: true; stopped?: boolean }>(res);
    },

    /** Dismiss the pending notice slot (subagent-ux-v2). Idempotent — 204 if no slot. */
    async dismissNotice(sessionId: string): Promise<void> {
      const root = baseUrl();
      await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/chat/dismiss-notice`, {
        method: "POST",
      });
    },

    /** "Send now" on notice slot — preempt: run notice turn immediately and interrupt current active turn. */
    async promoteNotice(sessionId: string): Promise<void> {
      const root = baseUrl();
      await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/chat/promote-notice`, {
        method: "POST",
      });
    },

    /** Cancel a single not-yet-started queued turn. */
    async cancelQueuedTurn(sessionId: string, turnId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/chat/queue/${encodeURIComponent(turnId)}`,
        { method: "DELETE" },
      );
      return parseJson<{ ok: true }>(res);
    },

    /** Withdraw a queued turn for editing → returns its raw content + index. */
    async beginEditQueuedTurn(sessionId: string, turnId: string): Promise<BeginEditResponse> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/chat/queue/${encodeURIComponent(turnId)}/edit`,
        { method: "POST" },
      );
      return parseJson<BeginEditResponse>(res);
    },

    /** Re-enqueue a held turn — `edited` overwrites text/attachments, else restores. */
    async resubmitQueuedTurn(
      sessionId: string,
      turnId: string,
      body: { edited: boolean; message?: string; attachmentIds?: string[]; mentions?: Mention[]; keepComments?: boolean },
    ): Promise<{ ok: true; turnId: string }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/chat/queue/${encodeURIComponent(turnId)}/resubmit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      return parseJson<{ ok: true; turnId: string }>(res);
    },

    /** "Send now" — preempt: jump a queued turn to the front AND interrupt the
     *  active turn so it runs next (the interrupted turn is dropped). */
    async promoteQueuedTurn(sessionId: string, turnId: string): Promise<{ ok: true; turnId: string }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/chat/queue/${encodeURIComponent(turnId)}/promote`,
        { method: "POST" },
      );
      return parseJson<{ ok: true; turnId: string }>(res);
    },

    /** Live-switch the session's model (status-bar switcher). `null` clears the
     *  override back to the mode default. Applies to the next spawned turn. */
    async setSessionModel(
      sessionId: string,
      model: string | null,
    ): Promise<{ ok: true; model: string | null }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/chat/model`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
      });
      return parseJson<{ ok: true; model: string | null }>(res);
    },

    /** Live-switch the session's execution channel (JSON↔terminal toggle, P3/R1.2).
     *  Idle-gated: rejects (409) when a turn is active/queued/held for edit; 400
     *  for direct sessions or CLIs without a native-history importer. */
    async setSessionChannel(
      sessionId: string,
      channel: Channel,
      modeId?: string,
    ): Promise<{ ok: true; channel: Channel }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/channel`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, modeId }),
      });
      return parseJson<{ ok: true; channel: Channel }>(res);
    },

    /** Upload files (multipart) → saved under sessionDataDir/uploads, returns Attachment[]. */
    async uploadAttachments(sessionId: string, files: File[]): Promise<UploadAttachmentsResponse> {
      const root = baseUrl();
      const form = new FormData();
      for (const f of files) form.append("files", f, f.name);
      // Do NOT set Content-Type — the browser sets the multipart boundary.
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/attachments`, {
        method: "POST",
        body: form,
      });
      return parseJson<UploadAttachmentsResponse>(res);
    },

    /**
     * Remove a staged-but-not-yet-consumed attachment (json-mode-followups item
     * 3, Decision 8). Terminal-mode uploads are "live" the moment the daemon
     * writes the pending-uploads reference, so removal needs a real server-side
     * delete — unlike JSON-mode's composer, which drops an unsent draft locally.
     */
    async deleteAttachment(sessionId: string, uploadId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(uploadId)}`,
        { method: "DELETE" },
      );
      return parseJson<{ ok: true }>(res);
    },

    /** Full normalized transcript (replay fallback when WS is unavailable). */
    async getTranscript(sessionId: string): Promise<TranscriptResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/transcript`);
      return parseJson<TranscriptResponse>(res);
    },

    /** Tail of a background task's output. 404 `TASK_NOT_FOUND` / 409 `OUTPUT_UNAVAILABLE` surface as `ApiError`. */
    async getTaskOutput(sessionId: string, taskId: string, tail = 200): Promise<TaskOutput> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/output?tail=${tail}`,
      );
      return parseJson<TaskOutput>(res);
    },

    /** Keyset "load earlier" page — events before `beforeSeq`, turn-aligned (R2.2). */
    async getTranscriptPage(
      sessionId: string,
      beforeSeq: number,
      limit = 20,
    ): Promise<TranscriptPage> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/transcript?beforeSeq=${beforeSeq}&limit=${limit}`,
      );
      return parseJson<TranscriptPage>(res);
    },

    /** Forward page: events strictly newer than `sinceSeq`, oldest first. */
    async getTranscriptSince(sessionId: string, sinceSeq: number): Promise<TranscriptSincePage> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/transcript?since=${sinceSeq}`);
      return parseJson<TranscriptSincePage>(res);
    },

    /** Whole transcript for the guarded "load all" escape hatch (R2.5). */
    async getTranscriptAll(sessionId: string): Promise<TranscriptResponse> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/transcript?all=1`);
      return parseJson<TranscriptResponse>(res);
    },

    /** Search whole transcript on daemon. */
    async searchTranscript(
      sessionId: string,
      params: {
        q: string;
        scope?: TranscriptSearchScope;
        after?: string;
        limit?: number;
        snippets?: boolean;
      },
      signal?: AbortSignal,
    ): Promise<TranscriptSearchPage> {
      const root = baseUrl();
      const qp = new URLSearchParams();
      qp.set("q", params.q);
      if (params.scope) qp.set("scope", params.scope);
      if (params.after) qp.set("after", params.after);
      if (params.limit != null) qp.set("limit", String(params.limit));
      if (params.snippets != null) {
        qp.set("snippets", params.snippets ? "1" : "0");
      }
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/transcript/search?${qp.toString()}`,
        signal ? { signal } : undefined,
      );
      return parseJson<TranscriptSearchPage>(res);
    },

    /** Turn-aligned transcript window around a given sequence number. */
    async getTranscriptAround(
      sessionId: string,
      aroundSeq: number,
      opts?: { limit?: number; signal?: AbortSignal },
    ): Promise<TranscriptAroundPage> {
      const root = baseUrl();
      const limit = opts?.limit != null ? `&limit=${opts.limit}` : "";
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/transcript?aroundSeq=${aroundSeq}${limit}`,
        opts?.signal ? { signal: opts.signal } : undefined,
      );
      return parseJson<TranscriptAroundPage>(res);
    },

    /** A session's scheduled-send state: pending (incl. waiting/pasting), failed,
     *  and recently pasted Terminal sends. The daemon route is `GET /sessions/:id/schedule`. */
    async getScheduledMessages(sessionId: string): Promise<ScheduleSnapshot> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/schedule`);
      return parseJson<ScheduleSnapshot>(res);
    },

    /** Schedule a message for future delivery. */
    async scheduleMessage(
      sessionId: string,
      message: string,
      fireAt: string,
      attachmentIds?: string[],
      /** Comment threads to schedule with the message (message may be empty). */
      threadIds?: string[],
    ): Promise<{ id: string; fireAt: string }> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/schedule`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          fireAt,
          ...(attachmentIds?.length ? { attachmentIds } : {}),
          ...(threadIds?.length ? { threadIds } : {}),
        }),
      });
      return parseReviewJson<{ id: string; fireAt: string }>(res);
    },

    /** Cancel a scheduled message. */
    async cancelScheduledMessage(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/schedule/${encodeURIComponent(scheduleId)}`,
        { method: "DELETE" },
      );
      return parseJson<{ ok: true }>(res);
    },

    /** Reschedule a pending scheduled message (only the fire time is editable). */
    async editScheduledMessage(
      sessionId: string,
      scheduleId: string,
      patch: { fireAt: string },
    ): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/schedule/${encodeURIComponent(scheduleId)}/edit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        },
      );
      return parseJson<{ ok: true }>(res);
    },

    /** Fire a scheduled message immediately (send-now). */
    async sendScheduledNow(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/schedule/${encodeURIComponent(scheduleId)}/send-now`,
        { method: "POST" },
      );
      return parseJson<{ ok: true }>(res);
    },

    /** Re-queue a failed scheduled message to fire immediately. */
    async retryScheduledMessage(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/schedule/${encodeURIComponent(scheduleId)}/retry`,
        { method: "POST" },
      );
      return parseJson<{ ok: true }>(res);
    },

    /** Dismiss (delete) a failed scheduled message. */
    async dismissScheduledMessage(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const root = baseUrl();
      const res = await apiFetch(
        `${root}/sessions/${encodeURIComponent(sessionId)}/schedule/${encodeURIComponent(scheduleId)}/dismiss`,
        { method: "POST" },
      );
      return parseJson<{ ok: true }>(res);
    },

    /** Latest cross-harness meta (usage/model/turn-state). */
    async getMeta(sessionId: string): Promise<SessionMeta> {
      const root = baseUrl();
      const res = await apiFetch(`${root}/sessions/${encodeURIComponent(sessionId)}/meta`);
      return parseJson<SessionMeta>(res);
    },

    subscribe(sessionIds: string[]): () => void {
      const newlyAdded: string[] = [];
      for (const id of sessionIds) {
        const prev = subRefs.get(id) ?? 0;
        if (prev === 0) newlyAdded.push(id);
        subRefs.set(id, prev + 1);
      }
      if (newlyAdded.length > 0 && !reconnectTimer) {
        void ensureWs().then(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "subscribe", sessionIds: newlyAdded }));
          }
        });
      }
      return () => {
        const removed: string[] = [];
        for (const id of sessionIds) {
          const prev = subRefs.get(id) ?? 0;
          if (prev <= 1) {
            subRefs.delete(id);
            removed.push(id);
          } else {
            subRefs.set(id, prev - 1);
          }
        }
        if (removed.length > 0 && ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "unsubscribe", sessionIds: removed }));
        }
        // Keep WS alive for the lifetime of the API instance — closing/reopening
        // on every transient sub change caused message loss + connection thrash.
      };
    },

    on(type: WSEvent["type"] | "auth:expired" | "ws:open" | "*", handler: (e: WSEvent) => void): () => void {
      const key = type;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key)!.add(handler);
      return () => {
        const set = listeners.get(key);
        if (!set) return;
        set.delete(handler);
        if (set.size === 0) listeners.delete(key);
      };
    },

    /** Open the WS eagerly so we observe online/offline transitions even before
     *  the first subscription. */
    startConnection(): void {
      void ensureWs();
    },

    /** Manually retry the connection (e.g. from `"disconnected"`).
     *  Resets the reconnect-attempt bound and immediately (re)connects. */
    retryConnection(): void {
      reconnectAttempts = 0;
      reconnectCycleStart = null;
      backoffMs = INITIAL_BACKOFF_MS;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (connState === "disconnected") setConnState("connecting");
      void ensureWs();
    },

    // ── Auth ──────────────────────────────────────────────────────────────────

    /** Clear the session cookie (server side). */
    async logout(): Promise<void> {
      const root = baseUrl();
      await apiFetch(`${root}/auth/logout`, { method: "POST" });
    },

    /** Tri-state session check; never rejects. */
    async checkAuthStatus(): Promise<AuthCheckResult> {
      return checkAuthNow();
    },

    // ── Mobile / tunnel ───────────────────────────────────────────────────────

    /** `binary: true` asks the daemon to locate + probe `cloudflared` (`?binary=1`). */
    async getTunnelStatus(opts?: { binary?: boolean }): Promise<TunnelState> {
      const query = opts?.binary ? "?binary=1" : "";
      const res = await apiFetch(`${baseUrl()}/auth/tunnel/status${query}`);
      return parseJson<TunnelState>(res);
    },

    async enableTunnel(): Promise<TunnelState & { tunnelUrl: string }> {
      const res = await apiFetch(`${baseUrl()}/auth/tunnel/enable`, { method: "POST" });
      return parseJson<TunnelState & { tunnelUrl: string }>(res);
    },

    async disableTunnel(): Promise<void> {
      const res = await apiFetch(`${baseUrl()}/auth/tunnel/disable`, { method: "POST" });
      await parseJson<{ enabled: false }>(res);
    },

    async getMobileQr(): Promise<MobileQrResponse> {
      const res = await apiFetch(`${baseUrl()}/auth/mobile-qr`, { method: "POST" });
      return parseJson<MobileQrResponse>(res);
    },

    async getLocalQr(): Promise<LocalQrResponse> {
      const res = await apiFetch(`${baseUrl()}/auth/local-qr`, { method: "POST" });
      return parseJson<LocalQrResponse>(res);
    },

    async getNetworkAccess(): Promise<NetworkAccess> {
      const res = await apiFetch(`${baseUrl()}/auth/network`);
      return parseJson<NetworkAccess>(res);
    },

    async setNetworkAccess(enabled: boolean): Promise<NetworkAccess> {
      const res = await apiFetch(`${baseUrl()}/auth/network`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      return parseJson<NetworkAccess>(res);
    },

    async listAuthSessions(): Promise<{ sessions: AuthSession[]; isDesktop: boolean; currentScope?: string; currentTokenId?: string }> {
      const res = await apiFetch(`${baseUrl()}/auth/sessions`);
      return parseJson<{ sessions: AuthSession[]; isDesktop: boolean; currentScope?: string; currentTokenId?: string }>(res);
    },

    async revokeAuthSession(tokenId: string): Promise<void> {
      const res = await apiFetch(`${baseUrl()}/auth/sessions/${encodeURIComponent(tokenId)}/revoke`, { method: "POST" });
      // 404: the session is already gone, so the revoke has nothing left to do.
      if (res.status !== 404) await parseJson<{ ok: boolean }>(res);
    },

    /** Set or clear a paired device's label (`null` clears). */
    async renameAuthSession(tokenId: string, label: string | null): Promise<void> {
      const body: PatchAuthSessionBody = { label };
      const res = await apiFetch(`${baseUrl()}/auth/sessions/${encodeURIComponent(tokenId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await parseJson<{ ok: boolean }>(res);
    },

    /** This machine's identity; null from a daemon that predates it. */
    async getMachine(): Promise<Machine | null> {
      const res = await apiFetch(`${baseUrl()}/auth/check`);
      const body = await parseJson<{ machine?: Machine }>(res);
      return body.machine ?? null;
    },

    /** Set a project's icon from a file in the project, or a placeholder glyph. */
    async setProjectIcon(id: string, body: PostProjectIconBody): Promise<{ ok: true; project: Project }> {
      const res = await apiFetch(`${baseUrl()}/projects/${encodeURIComponent(id)}/icon`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<{ ok: true; project: Project }>(res);
    },

    /** `PATCH /projects/:id` (`icon: null` clears a file icon so a glyph shows). */
    async patchProject(id: string, body: PatchProjectBody): Promise<{ ok: true; project: Project }> {
      const res = await apiFetch(`${baseUrl()}/projects/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<{ ok: true; project: Project }>(res);
    },

    /** The project's icon image (needs auth, so fetch it; render only in `<img>`). */
    async getProjectIconBlob(id: string): Promise<Blob> {
      const res = await apiFetch(`${baseUrl()}/projects/${encodeURIComponent(id)}/icon`);
      if (!res.ok) throw new ApiError(res.statusText, res.status);
      return res.blob();
    },

    /** Override (or clear) this machine's name/kind, for every client. */
    async updateMachine(body: PatchMachineBody): Promise<Machine> {
      const res = await apiFetch(`${baseUrl()}/machine`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Machine>(res);
    },

    async revokeAllBrowserSessions(): Promise<{ ok: boolean; browserEpoch: number }> {
      const res = await apiFetch(`${baseUrl()}/auth/revoke-browser`, { method: "POST" });
      if (!res.ok) throw new Error("Failed to revoke browser sessions");
      return res.json() as Promise<{ ok: boolean; browserEpoch: number }>;
    },

    // ── Tailscale serve ───────────────────────────────────────────────────────

    async getTailscaleStatus(): Promise<TailscaleStatus> {
      const res = await apiFetch(`${baseUrl()}/tailscale/status`);
      return parseJson<TailscaleStatus>(res);
    },

    async enableTailscaleServe(): Promise<EnableTailscaleResponse> {
      const res = await apiFetch(`${baseUrl()}/tailscale/serve/enable`, { method: "POST" });
      return parseJson<EnableTailscaleResponse>(res);
    },

    async disableTailscaleServe(): Promise<{ enabled: false }> {
      const res = await apiFetch(`${baseUrl()}/tailscale/serve/disable`, { method: "POST" });
      return parseJson<{ enabled: false }>(res);
    },

    async getTailscaleQr(): Promise<TailscaleQrResponse> {
      const res = await apiFetch(`${baseUrl()}/tailscale/qr`);
      return parseJson<TailscaleQrResponse>(res);
    },

    async runTailscaleUp(): Promise<TailscaleUpResponse> {
      const res = await apiFetch(`${baseUrl()}/tailscale/up`, { method: "POST" });
      return parseJson<TailscaleUpResponse>(res);
    },

    getConnectionState(): ConnectionState {
      return connState;
    },

    /** Subscribe to connection-state changes. Calls handler immediately with the
     *  current state, then on every transition. Returns an unsubscribe fn. */
    subscribeConnection(handler: (s: ConnectionState) => void): () => void {
      connListeners.add(handler);
      handler(connState);
      return () => {
        connListeners.delete(handler);
      };
    },

    // --- Spaces ---

    async listSpaces(): Promise<Space[]> {
      const res = await apiFetch(`${baseUrl()}/spaces`);
      return parseJson<Space[]>(res);
    },

    async getSpace(id: string): Promise<Space> {
      const res = await apiFetch(`${baseUrl()}/spaces/${encodeURIComponent(id)}`);
      return parseJson<Space>(res);
    },

    async createSpace(body: CreateSpaceBody): Promise<Space> {
      const res = await apiFetch(`${baseUrl()}/spaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Space>(res);
    },

    async patchSpace(id: string, body: PatchSpaceBody): Promise<Space> {
      const res = await apiFetch(`${baseUrl()}/spaces/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Space>(res);
    },

    async deleteSpace(id: string): Promise<void> {
      const res = await apiFetch(`${baseUrl()}/spaces/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) await parseJson<unknown>(res);
    },

    async pinSpace(id: string, body: PinSpaceBody): Promise<{ ok: true; pinnedAt: string | null }> {
      const res = await apiFetch(`${baseUrl()}/spaces/${encodeURIComponent(id)}/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<{ ok: true; pinnedAt: string | null }>(res);
    },

    async addSpaceMember(id: string, body: NewSpaceMember): Promise<AddSpaceMemberResponse> {
      const res = await apiFetch(`${baseUrl()}/spaces/${encodeURIComponent(id)}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<AddSpaceMemberResponse>(res);
    },

    async removeSpaceMember(id: string, memberId: string): Promise<{ ok: true }> {
      const res = await apiFetch(
        `${baseUrl()}/spaces/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}`,
        { method: "DELETE" },
      );
      return parseJson<{ ok: true }>(res);
    },

    async reorderSpaceMembers(id: string, body: ReorderSpaceMembersBody): Promise<Space> {
      const res = await apiFetch(`${baseUrl()}/spaces/${encodeURIComponent(id)}/members/order`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Space>(res);
    },

    async openSpace(id: string): Promise<{ ok: true }> {
      const res = await apiFetch(`${baseUrl()}/spaces/${encodeURIComponent(id)}/open`, {
        method: "POST",
      });
      return parseJson<{ ok: true }>(res);
    },

    // --- Vibes ---

    async listVibes(): Promise<Vibe[]> {
      const res = await apiFetch(`${baseUrl()}/vibes`);
      return parseJson<Vibe[]>(res);
    },

    async getVibe(id: string): Promise<Vibe> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}`);
      return parseJson<Vibe>(res);
    },

    async createVibe(body: CreateVibeBody): Promise<Vibe> {
      const res = await apiFetch(`${baseUrl()}/vibes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Vibe>(res);
    },

    async patchVibe(id: string, body: PatchVibeBody): Promise<Vibe> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Vibe>(res);
    },

    async deleteVibe(id: string): Promise<{ ok: true }> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      return parseJson<{ ok: true }>(res);
    },

    async getVibeDeletePreview(id: string): Promise<VibeDeletePreview> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/delete-preview`);
      return parseJson<VibeDeletePreview>(res);
    },

    async pinVibe(id: string, pinned: boolean): Promise<{ ok: true; pinnedAt: string | null }> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned }),
      });
      return parseJson<{ ok: true; pinnedAt: string | null }>(res);
    },

    async patchVibePermissions(
      id: string,
      choice: PermissionChoice,
    ): Promise<PermissionChangeResult> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/permissions`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionChoice: choice }),
      });
      return parseJson<PermissionChangeResult>(res);
    },

    async getVibeAbout(id: string): Promise<VibeAboutResponse> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/about`);
      return parseJson<VibeAboutResponse>(res);
    },

    async putVibeAbout(id: string, text: string): Promise<VibeAboutResponse> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/about`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      return parseJson<VibeAboutResponse>(res);
    },

    async listVibeMemory(id: string): Promise<MemoryEntry[]> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/memory`);
      return parseJson<MemoryEntry[]>(res);
    },

    async addVibeMemory(id: string, text: string): Promise<MemoryEntry> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      return parseJson<MemoryEntry>(res);
    },

    async replaceVibeMemory(id: string, entryId: string, text: string): Promise<MemoryEntry> {
      const res = await apiFetch(
        `${baseUrl()}/vibes/${encodeURIComponent(id)}/memory/${encodeURIComponent(entryId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        },
      );
      return parseJson<MemoryEntry>(res);
    },

    async deleteVibeMemory(id: string, entryId: string): Promise<{ ok: true }> {
      const res = await apiFetch(
        `${baseUrl()}/vibes/${encodeURIComponent(id)}/memory/${encodeURIComponent(entryId)}`,
        { method: "DELETE" },
      );
      return parseJson<{ ok: true }>(res);
    },

    async listVibeTopics(id: string): Promise<VibeTopicSummary[]> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/topics`);
      return parseJson<VibeTopicSummary[]>(res);
    },

    async getVibeTopic(id: string, name: string): Promise<VibeTopicResponse> {
      const res = await apiFetch(
        `${baseUrl()}/vibes/${encodeURIComponent(id)}/topics/${encodeURIComponent(name)}`,
      );
      return parseJson<VibeTopicResponse>(res);
    },

    async putVibeTopic(id: string, name: string, text: string): Promise<VibeTopicResponse> {
      const res = await apiFetch(
        `${baseUrl()}/vibes/${encodeURIComponent(id)}/topics/${encodeURIComponent(name)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        },
      );
      return parseJson<VibeTopicResponse>(res);
    },

    async deleteVibeTopic(id: string, name: string): Promise<{ ok: true }> {
      const res = await apiFetch(
        `${baseUrl()}/vibes/${encodeURIComponent(id)}/topics/${encodeURIComponent(name)}`,
        { method: "DELETE" },
      );
      return parseJson<{ ok: true }>(res);
    },

    async keepVibeExternal(id: string, body: VibeExternalActionBody): Promise<{ ok: true }> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/external/keep`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<{ ok: true }>(res);
    },

    async revertVibeExternal(id: string, body: VibeExternalActionBody): Promise<{ ok: true }> {
      const res = await apiFetch(`${baseUrl()}/vibes/${encodeURIComponent(id)}/external/revert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<{ ok: true }>(res);
    },

    // --- Folders & Base Order ---

    async listProjectFolders(projectId: string): Promise<Folder[]> {
      const res = await apiFetch(`${baseUrl()}/projects/${encodeURIComponent(projectId)}/folders`);
      return parseJson<Folder[]>(res);
    },

    async listWorktreeFolders(worktreeId: string): Promise<Folder[]> {
      const res = await apiFetch(
        `${baseUrl()}/worktrees/${encodeURIComponent(worktreeId)}/folders`,
      );
      return parseJson<Folder[]>(res);
    },

    async pinFolder(body: PatchFolderFlagBody): Promise<Folder> {
      const res = await apiFetch(`${baseUrl()}/folders/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Folder>(res);
    },

    async hideFolder(body: PatchFolderFlagBody): Promise<Folder> {
      const res = await apiFetch(`${baseUrl()}/folders/hide`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<Folder>(res);
    },

    async putProjectBaseOrder(projectId: string, body: BaseOrderBody): Promise<BaseOrderResult> {
      const res = await apiFetch(
        `${baseUrl()}/projects/${encodeURIComponent(projectId)}/base-order`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      return parseJson<BaseOrderResult>(res);
    },

    async putWorktreeBaseOrder(
      worktreeId: string,
      body: BaseOrderBody,
    ): Promise<BaseOrderResult> {
      const res = await apiFetch(
        `${baseUrl()}/worktrees/${encodeURIComponent(worktreeId)}/base-order`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      return parseJson<BaseOrderResult>(res);
    },

    // --- Base Layouts ---

    async getBaseLayout(
      baseKind: BaseKind,
      baseId: string,
      dir = "",
    ): Promise<LayoutResponse> {
      const q = new URLSearchParams({ baseKind, baseId, dir });
      const res = await apiFetch(`${baseUrl()}/bases/layout?${q}`);
      return parseJson<LayoutResponse>(res);
    },

    async putBaseLayout(
      baseKind: BaseKind,
      baseId: string,
      dir: string,
      body: PutLayoutBody,
      opts?: { keepalive?: boolean },
    ): Promise<LayoutResponse> {
      const q = new URLSearchParams({ baseKind, baseId, dir });
      const res = await apiFetch(`${baseUrl()}/bases/layout?${q}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive: opts?.keepalive,
      });
      return parseJson<LayoutResponse>(res);
    },

    // --- Session viewed / undone / parent ---

    async markSessionViewed(id: string): Promise<SessionViewedResponse> {
      const res = await apiFetch(`${baseUrl()}/sessions/${encodeURIComponent(id)}/viewed`, {
        method: "POST",
      });
      return parseJson<SessionViewedResponse>(res);
    },

    async undoneSession(id: string): Promise<SessionUndoneResponse> {
      const res = await apiFetch(`${baseUrl()}/sessions/${encodeURIComponent(id)}/undone`, {
        method: "POST",
      });
      return parseJson<SessionUndoneResponse>(res);
    },

    async patchSessionParent(
      id: string,
      body: PatchSessionParentBody,
    ): Promise<PatchSessionParentResult> {
      const res = await apiFetch(`${baseUrl()}/sessions/${encodeURIComponent(id)}/parent`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseJson<PatchSessionParentResult>(res);
    },
  };

  // Heartbeat (socket-cycling fix, Fix 5): send an app-level `{type:"ping"}`
  // every ~25s. The daemon replies `pong` and, more importantly, refreshes this
  // connection's `lastSeenAt` so its stale-connection sweep doesn't kill an
  // otherwise-healthy socket. Regular outbound traffic also keeps NAT /
  // Tailscale / cloudflared tunnel mappings alive, preventing the idle drops
  // that used to start the whole cycling loop.
  const PING_INTERVAL_MS = 25_000;
  setInterval(() => {
    const s = ws;
    if (s?.readyState === WebSocket.OPEN) {
      const sentAt = Date.now();
      s.send(JSON.stringify({ type: "ping" }));
      // Pong-liveness deadline (Decision 3): armed per-ping, relative to when
      // THIS ping went out, and only for the socket that sent it. If no inbound
      // frame (any frame counts as liveness) arrives within 2x the interval, the
      // daemon has likely died without a close frame — force-close locally so
      // the existing onclose -> offline -> scheduleReconnect path takes over.
      // Arming relative to `sentAt` (not wall-clock since the last pong) means a
      // Chrome-throttled background tab that stretches its interval to ~1/min
      // doesn't false-positive a dead connection on wake.
      setTimeout(() => {
        if (ws === s && s.readyState === WebSocket.OPEN && lastFrameAt < sentAt) {
          // Tear down now: close() on a half-open socket can sit in CLOSING for a minute.
          dropSocket(s, 1006);
          s.close();
        }
      }, PING_INTERVAL_MS * 2);
    }
  }, PING_INTERVAL_MS);

  return api;
}
