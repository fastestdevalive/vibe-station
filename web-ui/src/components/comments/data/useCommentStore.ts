import { create } from "zustand";
import type { ArtifactScopeKind, CommentThread, CommentThreadListResponse, TerminalDelivery } from "@/api/types";

export type CommentsStatus = "idle" | "loading" | "ready" | "error";

export interface CommentScopeState {
  scopeKind: ArtifactScopeKind;
  status: CommentsStatus;
  error?: string;
  /** Sorted by number, resolved ones included. */
  threads: CommentThread[];
  nextNumber: number;
  /** In-flight and just-finished Terminal deliveries by id. */
  deliveries: Record<string, TerminalDelivery>;
  /** `ws:open` / `ws:resync` (or an event that raced a fetch) marked this scope for a refetch. */
  stale: boolean;
  /** A GET is in flight: events landing now may predate its response. */
  fetching: boolean;
  /** The daemon can attach a subset by thread id (from the list response; false until then). */
  attachByIds: boolean;
  /** Like `attachByIds`, but kept while disconnected: the ticks stay on screen, disabled. */
  hadAttachByIds: boolean;
  /** `attach-some` was refused on this connection, whatever the list response says. */
  subsetRefused: boolean;
}

interface CommentStoreState {
  byScope: Record<string, CommentScopeState>;
  /** Bumped whenever the connection drops: an older response never restores `attachByIds`. */
  connEpoch: number;
  markOffline: () => void;
  markSubsetUnsupported: (scopeId: string) => void;
  setLoading: (scopeId: string, kind: ArtifactScopeKind) => void;
  replace: (scopeId: string, kind: ArtifactScopeKind, res: CommentThreadListResponse, epoch?: number) => void;
  setError: (scopeId: string, kind: ArtifactScopeKind, message: string) => void;
  /** `comment-threads:changed`, the only thing (with a refetch) that removes a thread. */
  applyChanged: (ev: { scopeId: string; upserted: CommentThread[]; deleted: string[] }) => void;
  /** The requester's own HTTP response: idempotent with the event that follows. */
  upsertThread: (thread: CommentThread) => void;
  applyDelivery: (delivery: TerminalDelivery) => void;
  /** Forget a finished delivery (its notice was dismissed or acted on). */
  dropDelivery: (scopeId: string, deliveryId: string) => void;
  markAllStale: () => void;
  dropScope: (scopeId: string) => void;
  reset: () => void;
}

const byNumber = (rows: CommentThread[]) => rows.sort((a, b) => a.number - b.number);

const empty = (kind: ArtifactScopeKind): CommentScopeState => ({
  scopeKind: kind,
  status: "idle",
  threads: [],
  nextNumber: 1,
  deliveries: {},
  stale: false,
  fetching: false,
  attachByIds: false,
  hadAttachByIds: false,
  subsetRefused: false,
});

const MAX_FINISHED_DELIVERIES = 5;
const live = (d: TerminalDelivery) => d.state === "waiting" || d.state === "pasting";

function pruneDeliveries(map: Record<string, TerminalDelivery>): Record<string, TerminalDelivery> {
  const finished = Object.values(map)
    .filter((d) => !live(d))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, MAX_FINISHED_DELIVERIES);
  return Object.fromEntries([...Object.values(map).filter(live), ...finished].map((d) => [d.id, d]));
}

/** Upsert by id; an older copy never overwrites a newer one. */
function upsert(threads: CommentThread[], incoming: CommentThread[]): CommentThread[] {
  const byId = new Map(threads.map((t) => [t.id, t]));
  for (const t of incoming) {
    const cur = byId.get(t.id);
    if (!cur || cur.updatedAt <= t.updatedAt) byId.set(t.id, t);
  }
  return byNumber([...byId.values()]);
}

const nextAfter = (threads: CommentThread[], floor: number) => Math.max(floor, ...threads.map((t) => t.number + 1));

/**
 * The single client source for comment threads: seeded by `GET .../comment-threads?status=all` (see
 * `useCommentsSync`) and changed only by events and the requester's own HTTP responses.
 */
export const useCommentStore = create<CommentStoreState>((set) => {
  const patch = (scopeId: string, change: (cur: CommentScopeState) => CommentScopeState | null) =>
    set((s) => {
      const cur = s.byScope[scopeId];
      const next = cur ? change(cur) : null;
      return next ? { byScope: { ...s.byScope, [scopeId]: next } } : s;
    });

  return {
    byScope: {},
    connEpoch: 0,

    markOffline: () =>
      set((s) => ({
        connEpoch: s.connEpoch + 1,
        byScope: Object.fromEntries(
          Object.entries(s.byScope).map(([id, st]) => [id, { ...st, attachByIds: false, subsetRefused: false }]),
        ),
      })),

    markSubsetUnsupported: (scopeId) => patch(scopeId, (cur) => ({ ...cur, attachByIds: false, hadAttachByIds: false, subsetRefused: true })),

    setLoading: (scopeId, kind) =>
      set((s) => {
        const cur = s.byScope[scopeId] ?? empty(kind);
        // A refetch of a ready scope keeps its rows on screen.
        const status = cur.status === "ready" ? "ready" : "loading";
        return { byScope: { ...s.byScope, [scopeId]: { ...cur, status, error: undefined, stale: false, fetching: true } } };
      }),

    replace: (scopeId, kind, res, epoch) =>
      set((s) => {
        const cur = s.byScope[scopeId] ?? empty(kind);
        const deliveries: Record<string, TerminalDelivery> = {};
        for (const d of res.terminalDeliveries) deliveries[d.id] = d;
        // Keep finished deliveries the server no longer lists (the outcome stays until dismissed).
        for (const d of Object.values(cur.deliveries)) if (!deliveries[d.id] && !live(d)) deliveries[d.id] = d;
        const threads = byNumber([...res.threads]);
        const fresh = epoch === undefined || epoch === s.connEpoch;
        const attachByIds = fresh ? res.attachByThreadIds === true && !cur.subsetRefused : cur.attachByIds;
        return {
          byScope: {
            ...s.byScope,
            [scopeId]: {
              scopeKind: kind,
              status: "ready",
              threads,
              nextNumber: res.nextNumber,
              deliveries: pruneDeliveries(deliveries),
              // An event that landed mid-fetch may postdate this response: keep the flag so one more refetch runs.
              stale: cur.fetching ? cur.stale : false,
              fetching: false,
              attachByIds,
              hadAttachByIds: fresh ? attachByIds : cur.hadAttachByIds,
              subsetRefused: cur.subsetRefused,
            },
          },
        };
      }),

    setError: (scopeId, kind, message) =>
      set((s) => {
        const cur = s.byScope[scopeId];
        // Rows already loaded stay; only the error is added.
        const next: CommentScopeState =
          cur?.status === "ready"
            ? { ...cur, fetching: false, stale: false, error: message }
            : { ...empty(kind), status: "error", error: message };
        return { byScope: { ...s.byScope, [scopeId]: next } };
      }),

    applyChanged: (ev) =>
      patch(ev.scopeId, (cur) => {
        if (cur.status === "idle") return null;
        if (cur.status !== "ready") return { ...cur, stale: true };
        const gone = new Set(ev.deleted);
        const threads = upsert(cur.threads, ev.upserted).filter((t) => !gone.has(t.id));
        return { ...cur, threads, nextNumber: nextAfter(threads, cur.nextNumber), stale: cur.stale || cur.fetching };
      }),

    upsertThread: (thread) =>
      patch(thread.scopeId, (cur) => {
        if (cur.status !== "ready") return null;
        const threads = upsert(cur.threads, [thread]);
        return { ...cur, threads, nextNumber: nextAfter(threads, cur.nextNumber) };
      }),

    applyDelivery: (delivery) =>
      patch(delivery.scopeId, (cur) =>
        cur.status === "idle" ? null : { ...cur, deliveries: pruneDeliveries({ ...cur.deliveries, [delivery.id]: delivery }) },
      ),

    dropDelivery: (scopeId, deliveryId) =>
      patch(scopeId, (cur) => {
        if (!cur.deliveries[deliveryId]) return null;
        const deliveries = { ...cur.deliveries };
        delete deliveries[deliveryId];
        return { ...cur, deliveries };
      }),

    markAllStale: () =>
      set((s) => ({
        byScope: Object.fromEntries(
          Object.entries(s.byScope).map(([id, st]) => [id, st.status === "idle" ? st : { ...st, stale: true }]),
        ),
      })),

    dropScope: (scopeId) =>
      set((s) => {
        if (!s.byScope[scopeId]) return s;
        const byScope = { ...s.byScope };
        delete byScope[scopeId];
        return { byScope };
      }),

    reset: () => set({ byScope: {} }),
  };
});
