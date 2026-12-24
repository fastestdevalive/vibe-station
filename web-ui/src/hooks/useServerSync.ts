import { useEffect, useMemo } from "react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { ApiError } from "@/api/errors";
import { createSessionRepository } from "@/api/repositories/sessionRepository";
import { createWorktreeRepository } from "@/api/repositories/worktreeRepository";
import { ensureDraftTextSync } from "@/components/draftsync";
import { evict as evictChatSnapshot } from "./chatSnapshotCache";
import { useServerSyncRevamp } from "@/hooks/useServerSyncRevamp";
import { withTimeout } from "@/lib/withTimeout";
import { _baseListTicket, _holdBaseSaves, _holdBaseSavesWhileOffline, _releaseBaseSaves } from "@/store/baseLayoutStore";
import { useServerStore } from "./useServerStore";
import { usePermissionsStore } from "@/store/permissionsStore";
import {
  useWorkspaceStore,
  findScratchCanvasesTilingSession,
  findWorkspacesTilingSession,
  resolveSupersededChains,
} from "./useStore";

/**
 * Module-level in-flight guard. Collapses three refresh triggers that all
 * happen within milliseconds of each other on initial load into a single
 * HTTP round-trip:
 *   1. The mount-time fetch (Workspace mounts the hook).
 *   2. React StrictMode's deliberate unmount → remount in dev (the cleanup
 *      can't abort the in-flight request).
 *   3. The first `ws:open` event, which fires right after the WS handshake
 *      completes — typically still during the mount fetch's request.
 * After the in-flight promise settles, the next ws:open (a real reconnect)
 * fires a fresh fetch as intended.
 */
let inFlightRefresh: Promise<void> | null = null;
/** `_baseListTicket` taken when `inFlightRefresh` started: an older one means its data predates a connection loss. */
let inFlightTicket = 0;
/** A hung request must fail, so that the retry can release held layout saves. */
const REFRESH_TIMEOUT_MS = 20_000;
/** Retry pause for a failed refetch; layout saves stay held until one succeeds. */
export const REFRESH_RETRY_MS = 5000;

/**
 * Sessions announced via `session:created` while `refresh()`'s fetch is in
 * flight (id -> full snapshot). Guards a lost update: a tile inserted for a session created mid-fetch must
 * not be treated as stale (and its `sessionStates` entry must not be pruned)
 * just because the in-flight fetch response predates it. Cleared in
 * `refresh()`'s `finally` alongside `inFlightRefresh`.
 */
let sessionsAnnouncedDuringRefresh = new Map<string, Session>();

/** `kind:id` of everything deleted while a refresh is in flight: its response may still list them. */
let deletedDuringRefresh = new Set<string>();
type DeletableKind = "project" | "worktree" | "session" | "vibe";
function noteDeleted(kind: DeletableKind, id: string): void {
  if (inFlightRefresh) deletedDuringRefresh.add(`${kind}:${id}`);
}
const wasDeleted = (kind: DeletableKind, id: string | null | undefined) => deletedDuringRefresh.has(`${kind}:${id}`);

/** Ordered-list scopes this client syncs with the daemon. */
export type OrderedScope = "pinned-all" | "projects" | "spaces" | "vibes";

/** Scopes an older daemon may not know. */
const OPTIONAL_SCOPES: OrderedScope[] = ["projects", "spaces", "vibes"];

/** Per-scope dedup guard for `syncOrderedList`, mirroring `inFlightRefresh` above. */
const inFlightOrderedSync = new Map<string, Promise<void>>();

/**
 * Per-scope in-flight `PUT /user/ordered-lists/:scope` (LeftSidebar's drag
 * handlers). Guards `syncOrderedList`'s hydrate branch from clobbering a
 * just-made local drag with a stale server value fetched by a
 * reconnect-triggered refresh landing mid-write (pinned-order-sync CUJ 1
 * "Reconnect race"). `clearOrderedListWrite` is compare-and-clear so a second
 * drag's still-pending write can't be cleared early by the first drag's
 * `finally` settling after a newer write started (Risk 4).
 */
const orderedListWritesInFlight = new Map<string, Promise<unknown>>();

/**
 * Scopes an old daemon rejected (`400 invalid scope key`) on this connection:
 * no further GET/PUT, no toast, local order kept. Cleared on every `ws:open`
 * (an upgraded daemon is re-probed) and by an `orderedList:updated` event.
 */
const unsupportedOrderedScopes = new Set<string>();

/** Demo hard-reset: forget every in-flight dedupe marker of the previous mount. */
export function __resetForDemo(): void {
  inFlightRefresh = null;
  sessionsAnnouncedDuringRefresh = new Map<string, Session>();
  deletedDuringRefresh = new Set();
  inFlightOrderedSync.clear();
  orderedListWritesInFlight.clear();
  unsupportedOrderedScopes.clear();
}

export function markOrderedListWrite(p: Promise<unknown>, scope: OrderedScope): void {
  orderedListWritesInFlight.set(scope, p);
}

export function clearOrderedListWrite(p: Promise<unknown>, scope: OrderedScope): void {
  if (orderedListWritesInFlight.get(scope) === p) orderedListWritesInFlight.delete(scope);
}

export function isOrderedScopeUnsupported(scope: string): boolean {
  return unsupportedOrderedScopes.has(scope);
}

export function markOrderedScopeUnsupported(scope: string): void {
  unsupportedOrderedScopes.add(scope);
}

/**
 * An old daemon allowlists only `pinned-all` and answers any other scope with
 * a 400 whose (code-less) body names `invalid scope key`. A plain 400 for any
 * other reason (e.g. too many ids) must not trip the fallback.
 */
export function isScopeUnsupportedError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 400 && /invalid scope key/i.test(err.message);
}

/**
 * Log an ordered-list sync failure that is not the expected old-daemon
 * rejection. Scope and HTTP status only: never the id list. No toast — the
 * list is a display order and local state already reflects the user's intent.
 */
export function warnOrderedSyncFailure(scope: OrderedScope, err: unknown): void {
  console.warn("ordered-list sync failed", {
    scope,
    status: err instanceof ApiError ? err.status : undefined,
  });
}

function refetchGlobalPermissionDefault(api: ApiInstance): void {
  if (typeof api.getSettings !== "function") return;
  void api
    .getSettings()
    .then((s) => {
      if (s.permissions) {
        usePermissionsStore.getState().setGlobalDefault(s.permissions.default);
      }
    })
    .catch(() => {});
}

/**
 * Record patch for a `session:exited` / `session:error{gone}` event. Those
 * events carry no reason, and the daemon's `session:state{exited, reason}` (the
 * only carrier of the reason) normally lands first — so a session already
 * `exited` keeps its reason instead of having it wiped by the follow-up.
 */
function exitedPatch(sessionId: string): Partial<Session> {
  const known = useServerStore.getState().sessions.find((s) => s.id === sessionId);
  return known?.state === "exited" ? { state: "exited" } : { state: "exited", stateReason: null };
}

/**
 * Mount once at the top of the authenticated app (in `Workspace`). Owns:
 *
 *   1. The initial bundle fetch (projects/worktrees/sessions in parallel).
 *   2. A refetch on every `ws:open` — initial connect AND every reconnect —
 *      so persisted client caches can't strand a stale view when another
 *      client mutated state while we were offline.
 *   3. The patch reducers for incremental WS events. We update the central
 *      `useServerStore` plus the persisted live `sessionStates` in one place
 *      instead of letting LeftSidebar and DashboardPanel each wire their own.
 *
 * Calling `syncSessionsFromApi` on every refetch is the load-bearing line for
 * the cross-client "done" bug: persisted `sessionStates` survives reload and
 * was beating fresh REST truth in the worktree rollup.
 */
export function useServerSync(api: ApiInstance): void {
  // Session/worktree-domain data access routes through their repositories,
  // not `api` directly (repository-pattern plan, Decision 2). `api.listProjects`
  // and `api.on("project:*"/"ws:open", ...)` stay direct — Project isn't one of
  // the 3 requested repositories (Decision 4). Stable per `api` identity, same
  // lifetime as the `[api, ...]` effect deps below.
  const sessionRepo = useMemo(() => createSessionRepository(api), [api]);
  const worktreeRepo = useMemo(() => createWorktreeRepository(api), [api]);

  const replaceAll = useServerStore((s) => s.replaceAll);
  const replaceAccounts = useServerStore((s) => s.replaceAccounts);
  const applyAccountUpdated = useServerStore((s) => s.applyAccountUpdated);
  const applyAccountRemoved = useServerStore((s) => s.applyAccountRemoved);
  const applyAccountLimited = useServerStore((s) => s.applyAccountLimited);
  const applyProjectCreated = useServerStore((s) => s.applyProjectCreated);
  const applyProjectDeleted = useServerStore((s) => s.applyProjectDeleted);
  const applyProjectUpdated = useServerStore((s) => s.applyProjectUpdated);
  const applyWorktreeCreated = useServerStore((s) => s.applyWorktreeCreated);
  const applyWorktreeDeleted = useServerStore((s) => s.applyWorktreeDeleted);
  const applyWorktreeUpdated = useServerStore((s) => s.applyWorktreeUpdated);
  const applySessionCreated = useServerStore((s) => s.applySessionCreated);
  const applySessionUpdated = useServerStore((s) => s.applySessionUpdated);
  const applySessionDeleted = useServerStore((s) => s.applySessionDeleted);
  const applyWorktreeDiffStat = useServerStore((s) => s.applyWorktreeDiffStat);
  const seedDiffStats = useServerStore((s) => s.seedDiffStats);
  const syncSessionsFromApi = useWorkspaceStore((s) => s.syncSessionsFromApi);
  const patchSessionState = useWorkspaceStore((s) => s.patchSessionState);
  useServerSyncRevamp(api);

  // Refetch on initial mount AND on every WS handshake — dedup via the
  // module-level in-flight guard so the three near-simultaneous triggers on
  // initial load (mount + StrictMode remount + first ws:open) collapse into
  // one HTTP round-trip.
  useEffect(() => {
    function refresh(): Promise<void> {
      const ticket = _baseListTicket("sessions");
      if (inFlightRefresh) {
        return inFlightTicket === ticket ? inFlightRefresh : inFlightRefresh.catch(() => {}).then(refresh);
      }
      inFlightTicket = ticket;
      inFlightRefresh = (async () => {
        try {
          const inTime = <T,>(request: Promise<T>) => withTimeout(request, REFRESH_TIMEOUT_MS, "refresh");
          const [allProjects, allWorktrees, allSessions, diffStatsSnapshot, accounts] = await Promise.all([
            inTime(api.listProjects()),
            inTime(worktreeRepo.listWorktrees()),
            inTime(sessionRepo.listSessions()),
            inTime(api.getDiffStats()).catch(() => ({ stats: {} })),
            // Accounts ride the same load/reconnect fetch (plan B1.4). A failure
            // is non-fatal: `accountsLoaded` stays false and every account
            // surface stays hidden, instead of blocking sessions/projects.
            inTime(api.getAccounts()).catch(() => null),
          ]);
          const projects = allProjects.filter((p) => !wasDeleted("project", p.id));
          const worktrees = allWorktrees.filter(
            (w) => !wasDeleted("worktree", w.id) && !wasDeleted("project", w.projectId),
          );
          const sessions = allSessions.filter(
            (s) =>
              !wasDeleted("session", s.id) &&
              !wasDeleted("worktree", s.worktreeId) &&
              !wasDeleted("project", s.projectId) &&
              !wasDeleted("vibe", s.vibeId),
          );
          // Keep sessions announced via `session:created` while this fetch was in flight: they are newer than it.
          // The store's row also has the events that followed the announcement.
          const mergedSessions = [...sessions];
          const current = useServerStore.getState().sessions;
          for (const [id, snapshot] of sessionsAnnouncedDuringRefresh) {
            if (sessions.some((s) => s.id === id)) continue;
            mergedSessions.push(current.find((s) => s.id === id) ?? snapshot);
          }
          replaceAll({ projects, worktrees, sessions: mergedSessions });
          if (accounts) replaceAccounts(accounts);
          seedDiffStats(diffStatsSnapshot.stats);
          // Overlay fresh REST state onto the persisted live map. Without
          // this, a "done"/"exited" terminal state set by another client
          // while we were offline never overrides our cached "working"/
          // "idle" entry, and the rollup keeps showing the worktree active.
          //
          // The merged list matters here too: a tile for a session created
          // mid-fetch is not stale, and its `sessionStates` entry (still
          // "not_started") must survive the wholesale prune, which the
          // `known === "not_started"` spawn-race guards rely on.
          syncSessionsFromApi(mergedSessions, { prune: true });
          // Prune ghost canvas/tab tiles: any tile whose sessionId is not in
          // the fresh (merged) list is a session deleted while offline. Scope
          // `removeTilesForSession`'s fallback lookup to the ACTIVE worktree —
          // `activeSessionId` (the only thing `remainingSessions` is consulted
          // for) always belongs to `activeWorktreeId`.
          const freshIds = new Set(mergedSessions.map((s) => s.id));
          const { layoutByWorktree, workspaceDocs, activeWorktreeId, activeDirectContextId } =
            useWorkspaceStore.getState();
          const tiledIds = new Set<string>();
          for (const layout of Object.values(layoutByWorktree)) {
            for (const tile of layout.scratchCanvas?.tiles ?? []) {
              if (tile.sessionId) tiledIds.add(tile.sessionId);
            }
          }
          for (const doc of Object.values(workspaceDocs)) {
            for (const tile of doc.tiles) {
              if (tile.sessionId) tiledIds.add(tile.sessionId);
            }
          }
          // Scope the remaining sessions to the active context: the worktree's
          // own sessions, or for a direct context (activeWorktreeId null) this
          // project's direct sessions only — not every direct session of every
          // project.
          const activeWorktreeSessions =
            activeWorktreeId != null
              ? mergedSessions.filter((s) => s.worktreeId === activeWorktreeId)
              : activeDirectContextId != null
                ? mergedSessions.filter((s) => s.worktreeId === null && s.projectId === activeDirectContextId)
                : [];
          for (const staleId of tiledIds) {
            if (freshIds.has(staleId)) continue;
            useWorkspaceStore.getState().removeTilesForSession(staleId, activeWorktreeSessions);
          }
          // Resolve any supersededBy chain this client missed the broadcast
          // for (offline during a reset, or the reset came from the CLI with
          // no browser connected). Keeps using the fetched `sessions`, not
          // `mergedSessions`.
          for (const { oldId, finalId } of resolveSupersededChains(sessions)) {
            useWorkspaceStore.getState().relinkSessionTiles(oldId, finalId, { followSelection: false });
          }
          _releaseBaseSaves("sessions", ticket);
        } finally {
          inFlightRefresh = null;
          sessionsAnnouncedDuringRefresh = new Map();
          deletedDuringRefresh = new Set();
        }
      })();
      return inFlightRefresh;
    }

    // Ordered-list sync (pinned-order-sync Decision 5): mirrors `refresh()`'s
    // trigger points (mount + every `ws:open`, including reconnects) but is a
    // separate, per-scope dedup'd resource. The hydrate branch is skipped
    // while that scope's local drag write is in flight so a reconnect landing
    // mid-drag can't clobber the just-made local order with a stale server
    // value; the pending write's own response/WS-echo settles it right after.
    // `projects` degrades silently against an old daemon (Decision 7).
    function syncOrderedList(scope: OrderedScope): Promise<void> {
      const running = inFlightOrderedSync.get(scope);
      if (running) return running;
      const optional = scope !== "pinned-all";
      if (optional && isOrderedScopeUnsupported(scope)) return Promise.resolve();
      const p = (async () => {
        try {
          const remote = await worktreeRepo.getOrderedList(scope);
          if (remote.updatedAt === null) {
            const local = useWorkspaceStore.getState().sortOrders[scope];
            if (local && local.length > 0) {
              await worktreeRepo.setOrderedList(scope, local.slice(0, 500));
            }
          } else if (!orderedListWritesInFlight.has(scope)) {
            useWorkspaceStore.getState().setSortOrder(scope, remote.itemIds);
          }
        } catch (err) {
          if (!optional) throw err;
          if (isScopeUnsupportedError(err)) markOrderedScopeUnsupported(scope);
          else warnOrderedSyncFailure(scope, err);
          // Every other optional-scope failure is swallowed too: local order stays.
        } finally {
          inFlightOrderedSync.delete(scope);
        }
      })();
      inFlightOrderedSync.set(scope, p);
      return p;
    }

    function refetchPermissions() {
      const loadedIds = Object.keys(usePermissionsStore.getState().bySession);
      for (const sid of loadedIds) {
        if (typeof api.getSessionPermissions === "function") {
          void api
            .getSessionPermissions(sid)
            .then((snap) => usePermissionsStore.getState().applySnapshot(snap))
            .catch(() => {});
        }
      }
      refetchGlobalPermissionDefault(api);
    }

    // One engine per api: it fetches now and on ws:open / ws:resync itself.
    ensureDraftTextSync(api);
    // Before the first read, which must take its ticket after any hold this makes.
    const offConnection = _holdBaseSavesWhileOffline(api, "sessions");
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const refetch = () => {
      clearTimeout(retry);
      refresh().catch(() => {
        if (live) retry = setTimeout(refetch, REFRESH_RETRY_MS);
      });
    };
    refetch();
    refetchPermissions();
    void syncOrderedList("pinned-all");
    for (const scope of OPTIONAL_SCOPES) void syncOrderedList(scope);
    const onReconnect = () => {
      refetch();
      refetchPermissions();
      void syncOrderedList("pinned-all");
      // Re-probe: the daemon may have been upgraded since it was marked.
      for (const scope of OPTIONAL_SCOPES) {
        unsupportedOrderedScopes.delete(scope);
        void syncOrderedList(scope);
      }
    };
    const offOpen = api.on("ws:open", onReconnect);
    const offResync = api.on("ws:resync", () => {
      _holdBaseSaves("sessions");
      onReconnect();
    });
    return () => {
      live = false;
      clearTimeout(retry);
      offConnection();
      offOpen();
      offResync();
    };
    // `api` stays a dep — `listProjects()` above and `ws:open` here are both
    // direct `api` calls, out of Session/WorktreeRepository's scope (Decision 4).
  }, [api, sessionRepo, worktreeRepo, replaceAll, replaceAccounts, syncSessionsFromApi]);

  // Incremental WS event reducers — keep the store current between full
  // refreshes so we don't have to refetch for every transition.
  useEffect(() => {
    const offProjCreated = api.on("project:created", (ev) => {
      if (ev.type === "project:created") applyProjectCreated(ev.project);
    });
    const offProjDeleted = api.on("project:deleted", (ev) => {
      if (ev.type !== "project:deleted") return;
      noteDeleted("project", ev.projectId);
      applyProjectDeleted(ev.projectId);
    });
    // `useServerSyncRevamp` removes the vibe and its chats from the stores.
    const offVibeDeleted = api.on("vibe:deleted", (ev) => {
      if (ev.type === "vibe:deleted") noteDeleted("vibe", ev.vibeId);
    });
    const offProjUpdated = api.on("project:updated", (ev) => {
      if (ev.type === "project:updated") applyProjectUpdated(ev.project);
    });
    const offWtCreated = worktreeRepo.on("worktree:created", (ev) => {
      if (ev.type === "worktree:created") applyWorktreeCreated(ev.worktree);
    });
    const offWtDeleted = worktreeRepo.on("worktree:deleted", (ev) => {
      if (ev.type !== "worktree:deleted") return;
      noteDeleted("worktree", ev.worktreeId);
      applyWorktreeDeleted(ev.worktreeId);
      // The worktree's SESSION tiles are cleaned up by the per-session
      // `session:deleted` events the daemon now cascades ahead of this one.
      // Its `tools:<worktreeId>` tiles have no sessionId, so they need their
      // own sweep or they linger as empty ghost windows.
      useWorkspaceStore.getState().removeToolsTilesForWorktree(ev.worktreeId);
    });
    const offWtUpdated = worktreeRepo.on("worktree:updated", (ev) => {
      if (ev.type === "worktree:updated") applyWorktreeUpdated(ev.worktree);
    });
    const offWtDiffStat = api.on("worktree:diffstat", (ev) => {
      if (ev.type === "worktree:diffstat") {
        applyWorktreeDiffStat(ev.worktreeId, {
          insertions: ev.insertions,
          deletions: ev.deletions,
          state: ev.state,
          rev: ev.rev,
          hint: ev.hint,
        });
      }
    });
    const offSessCreated = sessionRepo.on("session:created", (ev) => {
      if (ev.type !== "session:created") return;
      if (ev.snapshot) {
        const snapshot = {
          ...ev.snapshot,
          parentSessionId: ev.snapshot.parentSessionId ?? ev.parentSessionId ?? null,
        };
        if (inFlightRefresh) sessionsAnnouncedDuringRefresh.set(snapshot.id, snapshot);
        applySessionCreated(snapshot);
        patchSessionState(snapshot.id, snapshot.state);
      }
      // Phase 4c (agent-interaction-workspaces/04-workspaces): a session
      // spawned from a currently-tiled source auto-inserts as a new tile,
      // splitting the source's own tile (S4/S6/Decision 8). `parentSessionId`
      // absent or null (CUJ 6 — no source, the common case today) skips this
      // entirely — no scan, no behavior change from before Phase 4.
      //
      // Fan-out is "insert everywhere the source is tiled" (Risk #9/#10
      // resolved): EVERY scratch canvas and EVERY saved workspace doc that
      // currently tiles the source gets the child. No skip-on-multi-match —
      // a session tiled in two places is tiled deliberately, and skipping
      // silently produced no tile at all, which read as the feature being
      // broken.
      if (ev.parentSessionId) {
        const store = useWorkspaceStore.getState();
        // The everyday canvas mode is a scratch canvas; scanning only saved
        // docs meant this almost never fired in normal use.
        for (const wtId of findScratchCanvasesTilingSession(ev.parentSessionId, store.layoutByWorktree)) {
          store.insertTileIntoScratchCanvas(
            wtId,
            ev.sessionType,
            ev.sessionId,
            ev.worktreeId ?? undefined,
          );
        }
        for (const doc of findWorkspacesTilingSession(ev.parentSessionId, store.workspaceDocs)) {
          store.insertTileIntoWorkspaceDoc(
            doc.id,
            ev.sessionType,
            ev.sessionId,
            ev.worktreeId ?? undefined,
          );
        }
      }
    });
    const offSessState = sessionRepo.on("session:state", (ev) => {
      if (ev.type === "session:state") {
        applySessionUpdated(ev.sessionId, {
          state: ev.state,
          stateReason:
            ev.state === "exited" || ev.state === "waiting_for_human"
              ? (ev.reason ?? null)
              : null,
        });
        patchSessionState(ev.sessionId, ev.state);
      }
    });
    const offSessActivity = sessionRepo.on("session:activity", (ev) => {
      if (ev.type === "session:activity") {
        // A null line means "unknown" (e.g. right after a daemon restart):
        // keep the line we already have rather than blanking the card.
        applySessionUpdated(ev.sessionId, {
          lastActivityAt: ev.lastActivityAt,
          ...(ev.lastLine != null ? { lastLine: ev.lastLine } : {}),
          ...(ev.lastTool != null ? { lastTool: ev.lastTool } : {}),
          ...(ev.lastTurnEndedAt ? { lastTurnEndedAt: ev.lastTurnEndedAt } : {}),
        });
      }
    });
    const offSessExited = sessionRepo.on("session:exited", (ev) => {
      if (ev.type === "session:exited") {
        applySessionUpdated(ev.sessionId, exitedPatch(ev.sessionId));
        patchSessionState(ev.sessionId, "exited");
      }
    });
    // `session:error{reason:"gone"}` → "exited", globally.
    //
    // This translation used to live ONLY in `useSessionOutput`
    // (`useSubscription.ts`), which is wired up by a mounted `TerminalPane`.
    // That made it load-bearing on pane mount: for a direct-PTY (non-tmux)
    // session the daemon's lifecycle poller skips `use_tmux == false`
    // sessions (`rust/vst-lifecycle/src/lifecycle.rs`) and only the
    // tmux-liveness branch calls `mark_session_exited`, so a mounted pane's
    // own attach attempt was the ONLY producer of "exited" for that session.
    // A client with no pane mounted for it (or one that never mounts a pane
    // for it at all) kept showing it as alive forever.
    //
    // Same suppression rule as the pane-local handler it mirrors: only the
    // daemon's explicit "gone" classification implies an exit ("transient"
    // is a stream hiccup and must never flip state), and a session still in
    // the `not_started` spawn window is racing `spawnSession`, not exiting —
    // its eventual `session:state` settles it.
    const offSessError = sessionRepo.on("session:error", (ev) => {
      if (ev.type !== "session:error" || ev.reason !== "gone") return;
      const known = useWorkspaceStore.getState().sessionStates[ev.sessionId];
      if (known === "not_started") return; // race during fresh spawn
      applySessionUpdated(ev.sessionId, exitedPatch(ev.sessionId));
      patchSessionState(ev.sessionId, "exited");
    });
    const offSessResumed = sessionRepo.on("session:resumed", (ev) => {
      if (ev.type === "session:resumed") {
        applySessionUpdated(ev.sessionId, { state: "working", stateReason: null });
        patchSessionState(ev.sessionId, "working");
      }
    });
    const offSessDeleted = sessionRepo.on("session:deleted", (ev) => {
      if (ev.type === "session:deleted") {
        // A create+delete for the same id inside one in-flight refresh() must
        // not leave a stale sessionStates entry behind via the merge in
        // refresh() — see sessionsAnnouncedDuringRefresh above.
        sessionsAnnouncedDuringRefresh.delete(ev.sessionId);
        noteDeleted("session", ev.sessionId);
        // Captured before `applySessionDeleted` removes it from the list —
        // needed below to scope the fallback-session lookup to the deleted
        // session's own worktree/project, and to pass the deleted `Session`
        // (its `sortOrder`) for the direct-agent neighbor pick.
        const deletedSession = useServerStore
          .getState()
          .sessions.find((sess) => sess.id === ev.sessionId);
        const deletedWorktreeId = deletedSession?.worktreeId;
        const deletedProjectId = deletedSession?.projectId;
        applySessionDeleted(ev.sessionId);
        usePermissionsStore.getState().removeSession(ev.sessionId);
        // Explicit deletion (not a natural exit — a session can resume from
        // that) is the "this is gone" signal: drop any canvas/workspace tile
        // still referencing it, live, without a reload (Requirement 5). Pass
        // along the remaining sessions (post-deletion), scoped to the deleted
        // session's own worktree (or, for a direct agent, its own project's
        // direct sessions), so a cleared `activeSessionId` can fall back to a
        // live agent instead of going bare (Requirement 5d follow-up).
        const remainingSessions =
          deletedWorktreeId != null
            ? useServerStore.getState().sessions.filter((sess) => sess.worktreeId === deletedWorktreeId)
            : deletedProjectId != null
              ? useServerStore
                  .getState()
                  .sessions.filter((sess) => sess.worktreeId === null && sess.projectId === deletedProjectId)
              : undefined;
        useWorkspaceStore.getState().removeTilesForSession(ev.sessionId, remainingSessions, deletedSession);
      }
    });
    const offSessUpdated = sessionRepo.on("session:updated", (ev) => {
      if (ev.type === "session:updated") {
        // A live channel toggle (P3, R1.7) patches `channel` (+ the `useTmux`
        // invariant) so the ChatPane/TerminalPane flip; a pin toggle patches
        // `pinnedAt`. Only apply fields that are present.
        const patch: Partial<Session> = {};
        if (ev.channel !== undefined) {
          if (ev.channel === "json") evictChatSnapshot(ev.sessionId);
          patch.channel = ev.channel;
          patch.useTmux = ev.channel === "tmux";
        }
        if (ev.pinnedAt !== undefined) patch.pinnedAt = ev.pinnedAt ?? null;
        if (ev.name !== undefined) patch.name = ev.name ?? null;
        if (ev.archivedAt !== undefined) patch.archivedAt = ev.archivedAt ?? null;
        if (ev.sortOrder !== undefined) patch.sortOrder = ev.sortOrder;
        if (ev.pr !== undefined) patch.pr = ev.pr ?? undefined;
        if (ev.supersededBy !== undefined) patch.supersededBy = ev.supersededBy ?? null;
        // A superseded row never holds a pin (the daemon moves it to the replacement);
        // belt-and-braces for an older daemon / event ordering.
        if (ev.supersededBy) patch.pinnedAt = null;
        if (ev.isMain !== undefined) patch.isMain = ev.isMain;
        if (ev.parentSessionId !== undefined) patch.parentSessionId = ev.parentSessionId ?? null;
        if (ev.worktreeId !== undefined) patch.worktreeId = ev.worktreeId ?? null;
        if (ev.draftPrompt !== undefined) patch.draftPrompt = ev.draftPrompt ?? null;
        if (ev.draftConfig !== undefined) patch.draftConfig = ev.draftConfig ?? null;
        if (ev.modeId !== undefined) patch.modeId = ev.modeId ?? null;
        if (ev.modeIcon !== undefined) patch.modeIcon = ev.modeIcon ?? null;
        applySessionUpdated(ev.sessionId, patch);
        // A reset's replacement takes the archived session's place in every
        // canvas it was tiled in — same tile id/position, just repointed.
        // Fires for every connected client (the broadcast, not the
        // initiator's own response), so a reset triggered from the CLI/
        // another tab relinks here too.
        if (ev.supersededBy) {
          useWorkspaceStore.getState().relinkSessionTiles(ev.sessionId, ev.supersededBy);
        }
      }
    });
    const offOrderedListUpdated = worktreeRepo.on("orderedList:updated", (ev) => {
      if (ev.type !== "orderedList:updated") return;
      if (ev.scopeKey === "pinned-all") {
        useWorkspaceStore.getState().setSortOrder("pinned-all", ev.itemIds);
      } else if (
        ev.scopeKey === "projects" ||
        ev.scopeKey === "spaces" ||
        ev.scopeKey === "vibes"
      ) {
        // An event proves the daemon supports the scope.
        unsupportedOrderedScopes.delete(ev.scopeKey);
        useWorkspaceStore.getState().setSortOrder(ev.scopeKey, ev.itemIds);
      }
    });
    // Accounts: upserts/removals/limited flags are stored centrally. The
    // `account:signin` progress event is deliberately NOT stored — the
    // sign-in dialog consumes it through `api.on("account:signin")`.
    const offAccountUpdated = api.on("account:updated", (ev) => {
      if (ev.type === "account:updated") applyAccountUpdated(ev.account);
    });
    const offAccountRemoved = api.on("account:removed", (ev) => {
      if (ev.type === "account:removed") applyAccountRemoved(ev.cli, ev.accountId);
    });
    const offAccountLimited = api.on("account:limited", (ev) => {
      if (ev.type === "account:limited") applyAccountLimited(ev.cli, ev.accountId, ev.limited);
    });
    const offSessPermissions = api.on("session:permissions", (ev) => {
      if (ev.type === "session:permissions") {
        if (usePermissionsStore.getState().applySnapshot(ev)) {
          applySessionUpdated(ev.sessionId, { pendingApprovals: ev.pending.length });
        }
      }
    });
    const offSettingsUpdated = api.on("settings:updated", (ev) => {
      if (ev.type === "settings:updated") {
        refetchGlobalPermissionDefault(api);
      }
    });
    return () => {
      offProjCreated();
      offProjDeleted();
      offVibeDeleted();
      offProjUpdated();
      offWtCreated();
      offWtDeleted();
      offWtUpdated();
      offWtDiffStat();
      offSessCreated();
      offSessState();
      offSessActivity();
      offSessExited();
      offSessError();
      offSessResumed();
      offSessDeleted();
      offSessUpdated();
      offOrderedListUpdated();
      offAccountUpdated();
      offAccountRemoved();
      offAccountLimited();
      offSessPermissions();
      offSettingsUpdated();
    };
    // `api` stays a dep — `project:*` listeners above are direct `api` calls,
    // out of Session/WorktreeRepository's scope (Decision 4).
  }, [
    api,
    sessionRepo,
    worktreeRepo,
    applyProjectCreated,
    applyProjectDeleted,
    applyProjectUpdated,
    applyWorktreeCreated,
    applyWorktreeDeleted,
    applyWorktreeUpdated,
    applySessionCreated,
    applySessionUpdated,
    applySessionDeleted,
    applyWorktreeDiffStat,
    seedDiffStats,
    patchSessionState,
    applyAccountUpdated,
    applyAccountRemoved,
    applyAccountLimited,
  ]);
}
