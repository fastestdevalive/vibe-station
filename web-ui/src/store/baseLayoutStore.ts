/**
 * Tabs and splits of each base. Two kinds of state live here, and must not mix:
 *
 *  - SHARED (`entries`): the daemon's layout json plus the user's edits not yet written. Edits are `LayoutOp`s replayed
 *    over whatever the server has, so a conflict never overwrites another window's change.
 *  - PER WINDOW (`windows`, sessionStorage): active tab per group, focused group, fullscreen. Never an op, never sent.
 *
 * Components read through `useBaseView` / `useBaseWindow`. `hooks/useBaseLayoutSync.ts` binds the api and the events.
 */
import { useMemo } from "react";
import { create } from "zustand";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { LayoutResponse, Session, SpaceMember, WSEvent } from "@/api/types";
import { getClientId } from "@/components/draftsync/clientId";
import { useServerStore } from "@/hooks/useServerStore";
import {
  addTab,
  baseKey,
  groupOfTab,
  groupOrder,
  parseBaseLayout,
  reconcile,
  resolveActiveTab,
  terminalTab,
  type BaseLayoutV1,
  type BaseRef,
  type LayoutOp,
  type TabDescriptor,
} from "@/lib/baseLayout";
import { focusPane } from "@/lib/focusPane";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { showToast } from "@/lib/toast";
import { useSpacesStore } from "@/store/spacesStore";

export const SAVE_DELAY_MS = 400;
const MAX_CONFLICT_RETRIES = 3;
/** Backoff between retries of a failed read or save while edits wait. */
export const RETRY_MIN_MS = 1000;
export const RETRY_MAX_MS = 30_000;

/** Server copy plus not-yet-written ops of one base (keyed by `baseKey`). */
export interface BaseLayoutEntry {
  ref: BaseRef;
  server: { rev: number; json: BaseLayoutV1 | null };
  pending: LayoutOp[];
  inFlight: boolean;
  /** `error` = the first read failed: the default layout is drawn, and nothing is written until a read succeeds. */
  status: "loading" | "ready" | "error";
  /** Stored by a newer client: draw the default, never write. */
  readOnly: boolean;
}

/** What one window shows of a base. */
export interface BaseWindow {
  /** Active tab id per group. Read it through `resolveActiveTab`: the tab can be gone. */
  active: Record<string, string>;
  /** Group focus order, most recent first. The first one still in the layout is the focused group. */
  mru: string[];
  fullscreenGroup: string | null;
}

export interface BaseLayoutState {
  entries: Record<string, BaseLayoutEntry>;
  windows: Record<string, BaseWindow>;
  /** Edit the shared layout: shown at once, saved after a short pause. */
  applyOp: (ref: BaseRef, op: LayoutOp) => void;
  /** Show a tab in its group and focus that group. Asks its pane for keyboard focus unless `focus: false`. */
  activateTab: (ref: BaseRef, tabId: string, opts?: { focus?: boolean; quiet?: boolean }) => void;
  focusGroup: (ref: BaseRef, groupId: string) => void;
  setFullscreenGroup: (ref: BaseRef, groupId: string | null) => void;
}

const EMPTY_WINDOW: BaseWindow = { active: {}, mru: [], fullscreenGroup: null };
const storageKey = (key: string) => `vst:baseView:${key}`;

function readWindow(key: string): BaseWindow {
  try {
    const raw = JSON.parse(sessionStorage.getItem(storageKey(key)) ?? "null") as Partial<BaseWindow> | null;
    if (!raw || typeof raw.active !== "object" || !raw.active || !Array.isArray(raw.mru)) return EMPTY_WINDOW;
    return { active: raw.active, mru: raw.mru, fullscreenGroup: raw.fullscreenGroup ?? null };
  } catch {
    return EMPTY_WINDOW;
  }
}

/** Windows read from sessionStorage but not changed yet, so a selector gets the same object every time. */
const restored = new Map<string, BaseWindow>();
function windowOf(state: BaseLayoutState, key: string): BaseWindow {
  const live = state.windows[key];
  if (live) return live;
  let w = restored.get(key);
  if (!w) restored.set(key, (w = readWindow(key)));
  return w;
}

const newEntry = (ref: BaseRef): BaseLayoutEntry => ({
  ref,
  server: { rev: 0, json: null },
  pending: [],
  inFlight: false,
  status: "loading",
  readOnly: false,
});

export const useBaseLayoutStore = create<BaseLayoutState>()((set, get) => {
  const patchWindow = (ref: BaseRef, change: (w: BaseWindow) => BaseWindow) => {
    const key = baseKey(ref);
    const next = change(windowOf(get(), key));
    set((s) => ({ windows: { ...s.windows, [key]: next } }));
    try {
      sessionStorage.setItem(storageKey(key), JSON.stringify(next));
    } catch {
      /* private mode or full: this window just forgets on reload */
    }
  };
  const focused = (w: BaseWindow, groupId: string): BaseWindow =>
    w.mru[0] === groupId ? w : { ...w, mru: [groupId, ...w.mru.filter((g) => g !== groupId)].slice(0, 16) };

  return {
    entries: {},
    windows: {},
    applyOp: (ref, op) => {
      const key = baseKey(ref);
      const entry = get().entries[key] ?? newEntry(ref);
      if (entry.readOnly) {
        showToast("This layout was saved by a newer version. Update to change it.");
        return;
      }
      set((s) => ({ entries: { ...s.entries, [key]: { ...entry, pending: [...entry.pending, op] } } }));
      scheduleSave(key);
    },
    activateTab: (ref, tabId, opts) => {
      const view = getBaseView(ref);
      const groupId = view && groupOfTab(view, tabId);
      if (!groupId) return;
      // `quiet`: show the tab without moving the group focus or the keyboard.
      if (opts?.quiet) {
        patchWindow(ref, (w) => ({ ...w, active: { ...w.active, [groupId]: tabId } }));
        return;
      }
      patchWindow(ref, (w) => focused({ ...w, active: { ...w.active, [groupId]: tabId } }, groupId));
      // Covers a pane already on screen. One that is still hidden gets the signal from PaneHostLayer when it shows.
      if (opts?.focus !== false) focusPane(tabId);
    },
    focusGroup: (ref, groupId) => patchWindow(ref, (w) => focused(w, groupId)),
    setFullscreenGroup: (ref, fullscreenGroup) => patchWindow(ref, (w) => ({ ...w, fullscreenGroup })),
  };
});

// --- Derived view ---

const NO_MEMBERS: SpaceMember[] = [];
interface CachedView {
  entry: BaseLayoutEntry | undefined;
  sessions: Session[];
  members: SpaceMember[];
  view: BaseLayoutV1;
  json: string;
}
const viewCache = new Map<string, CachedView>();

/** Ops run on the RECONCILED layout: an agent tab only exists there until the first save. */
function computeView(
  entry: BaseLayoutEntry,
  sessions: Session[],
  members: SpaceMember[],
  last: BaseLayoutV1 | undefined,
): BaseLayoutV1 {
  const onScreen = new Set(Object.keys(last?.tabs ?? {}));
  const shown = reconcile(entry.server.json, entry.ref, sessions, members, onScreen);
  if (entry.pending.length === 0) return shown;
  return reconcile(entry.pending.reduce((l, op) => op(l), shown), entry.ref, sessions, members, onScreen);
}

const membersOf = (ref: BaseRef): SpaceMember[] =>
  ref.kind === "space" ? (useSpacesStore.getState().spaces.find((s) => s.id === ref.id)?.members ?? NO_MEMBERS) : NO_MEMBERS;

/**
 * The layout on screen for a base; null until its layout and the sessions have loaded. Same object while nothing in it
 * changed, although `sessions` changes on every status event.
 */
export function getBaseView(ref: BaseRef): BaseLayoutV1 | null {
  const key = baseKey(ref);
  const entry = useBaseLayoutStore.getState().entries[key];
  const { sessions, loaded } = useServerStore.getState();
  if (!entry || entry.status === "loading" || !loaded) return null;
  if (ref.kind === "space" && !useSpacesStore.getState().loaded) return null;
  const members = membersOf(ref);
  const cached = viewCache.get(key);
  if (cached && cached.entry === entry && cached.sessions === sessions && cached.members === members) return cached.view;
  const view = computeView(entry, sessions, members, cached?.view);
  const json = JSON.stringify(view);
  const same = cached?.json === json;
  const next = { entry, sessions, members, view: same ? cached.view : view, json };
  viewCache.set(key, next);
  return next.view;
}

export function getBaseWindow(ref: BaseRef): BaseWindow {
  return windowOf(useBaseLayoutStore.getState(), baseKey(ref));
}

/** The focused group of a base in this window, always one that exists. */
export function focusedGroupId(view: BaseLayoutV1, win: BaseWindow): string {
  return win.mru.find((g) => view.groups[g]) ?? groupOrder(view)[0]!;
}

/** The tab a group shows in this window, following a reset agent to its replacement. */
export function activeTabOf(view: BaseLayoutV1, win: BaseWindow, groupId: string): TabDescriptor | null {
  const id = win.active[groupId];
  const session = id?.match(/^(agent|terminal):(.+)$/);
  const current = session
    ? `${session[1]}:${resolveSupersededChain(session[2]!, useServerStore.getState().sessions)}`
    : id;
  return resolveActiveTab(view, groupId, current);
}

/** The active tab of the focused group of a base in this window. */
export function getFocusedTab(ref: BaseRef): TabDescriptor | null {
  const view = getBaseView(ref);
  if (!view) return null;
  const win = getBaseWindow(ref);
  return activeTabOf(view, win, focusedGroupId(view, win));
}

/** React form of `getBaseView`. */
export function useBaseView(ref: BaseRef | null): BaseLayoutV1 | null {
  const key = ref ? baseKey(ref) : "";
  const entry = useBaseLayoutStore((s) => s.entries[key]);
  const sessions = useServerStore((s) => s.sessions);
  const loaded = useServerStore((s) => s.loaded);
  const spaces = useSpacesStore((s) => (ref?.kind === "space" ? s : null));
  // The deps are what `getBaseView` reads from the stores; `key` stands for `ref`.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (ref ? getBaseView(ref) : null), [key, entry, sessions, loaded, spaces]);
}

/** React form of `getBaseWindow`. */
export function useBaseWindow(ref: BaseRef | null): BaseWindow {
  const key = ref ? baseKey(ref) : "";
  return useBaseLayoutStore((s) => (key ? windowOf(s, key) : EMPTY_WINDOW));
}

// --- Sync engine ---

type LayoutApi = Pick<ApiInstance, "getBaseLayout" | "putBaseLayout">;
type LayoutEvent = Extract<WSEvent, { type: "base:layout" }>;

let api: LayoutApi | null = null;
/** How many mounted components show each base. */
const watched = new Map<string, number>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Bases asked to save while a write was already running; that write reschedules them when it ends. */
const saveAgain = new Set<string>();
/** Per base: the waiting retry, and how many ran in a row. */
const retries = new Map<string, { timer: ReturnType<typeof setTimeout> | null; count: number }>();

const entryOf = (key: string): BaseLayoutEntry | undefined => useBaseLayoutStore.getState().entries[key];

function patchEntry(key: string, change: (e: BaseLayoutEntry) => Partial<BaseLayoutEntry>): void {
  useBaseLayoutStore.setState((s) => {
    const e = s.entries[key];
    return e ? { entries: { ...s.entries, [key]: { ...e, ...change(e) } } } : s;
  });
}

function adopt(key: string, res: LayoutResponse): void {
  const { layout, readOnly } = parseBaseLayout(res.json);
  if (readOnly && entryOf(key)?.pending.length) discardedEdits++;
  patchEntry(key, (e) =>
    // A slow read must not undo a newer save or event.
    e.status === "ready" && res.rev < e.server.rev
      ? {}
      : { server: { rev: res.rev, json: layout }, status: "ready", readOnly, ...(readOnly ? { pending: [] } : {}) },
  );
}

/** Read a base's layout. Resolves false when the read failed (the shown layout stays). */
async function load(key: string): Promise<boolean> {
  const entry = entryOf(key);
  if (!api || !entry) return false;
  const { kind, id, dir } = entry.ref;
  try {
    adopt(key, await api.getBaseLayout(kind, id, dir));
    return true;
  } catch {
    patchEntry(key, (e) => (e.status === "loading" ? { status: "error" } : {}));
    scheduleRetry(key);
    return false;
  }
}

function scheduleSave(key: string, delay = SAVE_DELAY_MS): void {
  clearTimeout(saveTimers.get(key));
  saveTimers.set(
    key,
    setTimeout(() => {
      saveTimers.delete(key);
      void save(key);
    }, delay),
  );
}

/** A read or save failed: try again later, as long as edits are waiting. */
function scheduleRetry(key: string): void {
  if (!entryOf(key)?.pending.length) return;
  const retry = retries.get(key) ?? { timer: null, count: 0 };
  if (retry.timer !== null) return;
  retry.timer = setTimeout(
    async () => {
      retry.timer = null;
      if (entryOf(key)?.status !== "ready" && !(await load(key))) return;
      void save(key);
    },
    Math.min(RETRY_MIN_MS * 2 ** retry.count, RETRY_MAX_MS),
  );
  retry.count++;
  retries.set(key, retry);
}

/** Forget one base's backoff, or all of them. */
function clearRetries(only?: string): void {
  for (const key of only === undefined ? [...retries.keys()] : [only]) {
    const timer = retries.get(key)?.timer;
    if (timer) clearTimeout(timer);
    retries.delete(key);
  }
}

/** Add each group's active tab as the hint for a window that has no state of its own. */
function withLastActive(view: BaseLayoutV1, win: BaseWindow): BaseLayoutV1 {
  const groups = Object.fromEntries(
    Object.entries(view.groups).map(([id, g]) => {
      const active = win.active[id];
      return [id, active && g.tabs.includes(active) ? { ...g, lastActive: active } : g];
    }),
  );
  return { ...view, groups };
}

// --- Holding saves ---

/**
 * A save reconciles with the session list (and a space's members), and drops tabs of anything it does not know. After
 * the connection was lost those lists are stale, so nothing is written until they have been read again.
 */
type ListKind = "sessions" | "spaces";
const holds: Record<ListKind, { seq: number; held: boolean; offline: boolean }> = {
  sessions: { seq: 0, held: false, offline: false },
  spaces: { seq: 0, held: false, offline: false },
};
const savesHeld = (ref: BaseRef) => holds.sessions.held || (ref.kind === "space" && holds.spaces.held);

/** Events were missed: keep edits queued until the list is read again. */
export function _holdBaseSaves(list: ListKind): void {
  holds[list].seq++;
  holds[list].held = true;
}

/**
 * Hold saves from a lost connection until a read that started after the reconnect. A read that succeeds while the
 * socket is still down releases nothing: events keep being missed after it. Call it before the first read of the list.
 */
export function _holdBaseSavesWhileOffline(conn: Partial<Pick<ApiInstance, "subscribeConnection">>, list: ListKind): () => void {
  const hold = holds[list];
  let wasOnline = false;
  const off = conn.subscribeConnection?.((state) => {
    if (state === "online") {
      wasOnline = true;
      if (!hold.offline) return;
      hold.offline = false;
      // A new ticket, so a read started while offline cannot release. `ws:open` follows at once and reads again.
      _holdBaseSaves(list);
    } else if (wasOnline) {
      wasOnline = false;
      hold.offline = true;
      _holdBaseSaves(list);
    }
  });
  return () => off?.();
}

/** Take this before reading a list, and hand it to `_releaseBaseSaves`. It changes with every hold. */
export const _baseListTicket = (list: ListKind): number => holds[list].seq;

/** The list was read. A read that started before the latest hold, or one made while offline, releases nothing. */
export function _releaseBaseSaves(list: ListKind, ticket: number): void {
  const hold = holds[list];
  if (!hold.held || hold.offline || hold.seq !== ticket) return;
  hold.held = false;
  for (const [key, entry] of Object.entries(useBaseLayoutStore.getState().entries)) {
    if (entry.pending.length) scheduleSave(key, 0);
  }
}

/** Edits the daemon refused, or that a newer version's layout replaced. */
let discardedEdits = 0;

/** Calls `done` once the edits queued now have all been saved; never if one was discarded or none are queued. */
export function whenQueuedLayoutsSaved(done: () => void): () => void {
  const queued = () => Object.values(useBaseLayoutStore.getState().entries).some((e) => e.pending.length > 0);
  if (!queued()) return () => {};
  const before = discardedEdits;
  const off = useBaseLayoutStore.subscribe(() => {
    if (queued()) return;
    off();
    if (discardedEdits === before) done();
  });
  return off;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Write the pending edits of one base. A conflict reads the newer layout and replays the same edits over it. With the
 * daemon unreachable the edits stay queued; `_reconnectBaseLayouts` sends them.
 */
async function save(key: string, keepalive = false): Promise<void> {
  const start = entryOf(key);
  if (!api || !start || start.pending.length === 0) return;
  if (start.status !== "ready") {
    if (start.status === "error") scheduleRetry(key);
    return;
  }
  if (start.inFlight) {
    saveAgain.add(key);
    return;
  }
  patchEntry(key, () => ({ inFlight: true }));
  const { ref } = start;
  let sent = 0;
  let landed = false;
  try {
    for (let attempt = 0; ; attempt++) {
      const entry = entryOf(key);
      const view = getBaseView(ref);
      // Sessions not loaded or stale, or a newer client's layout arrived: nothing may be written now.
      if (!api || !entry || !view || entry.readOnly || savesHeld(ref)) return;
      sent = entry.pending.length;
      const { sessions } = useServerStore.getState();
      const unchanged = reconcile(entry.server.json, ref, sessions, membersOf(ref));
      if (JSON.stringify(unchanged) === JSON.stringify(view)) {
        patchEntry(key, (e) => ({ pending: e.pending.slice(sent) }));
        landed = true;
        return;
      }
      const json = withLastActive(view, getBaseWindow(ref));
      try {
        const body = { rev: entry.server.rev, clientId: getClientId(), json };
        const res = await api.putBaseLayout(ref.kind, ref.id, ref.dir, body, { keepalive });
        patchEntry(key, (e) => ({
          pending: e.pending.slice(sent),
          // An event may already have brought a newer layout; it was built on this save.
          server: res.rev > e.server.rev ? { rev: res.rev, json } : e.server,
        }));
        landed = true;
        return;
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 409) throw err;
        if (attempt >= MAX_CONFLICT_RETRIES) throw err;
        if (attempt > 0) await wait(50 + Math.random() * 200);
        if (!(await load(key))) return;
      }
    }
  } catch (err) {
    // The daemon answered and refused (or kept conflicting): the edits cannot land. Anything else is a lost connection.
    if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 401) {
      discardedEdits++;
      patchEntry(key, (e) => ({ pending: e.pending.slice(sent) }));
      showToast("Couldn't save the tab layout. Your last change was undone.");
      clearRetries(key);
    } else scheduleRetry(key);
  } finally {
    patchEntry(key, () => ({ inFlight: false }));
    // Edits made while the write ran. After a failure they wait for the next edit or the reconnect, unless one of
    // those already asked for a save during this write.
    const again = saveAgain.delete(key);
    if (landed) clearRetries(key);
    if ((landed || again) && entryOf(key)?.pending.length) scheduleSave(key);
  }
}

/** The api used for layout calls; null on unmount. Called by `useBaseLayoutSync`. */
export function _bindBaseLayoutApi(next: LayoutApi | null): void {
  api = next;
  if (!next) clearRetries();
}

/** Keep a base loaded while something shows it. Returns the release, which saves waiting edits at once. */
export function _watchBase(ref: BaseRef): () => void {
  const key = baseKey(ref);
  watched.set(key, (watched.get(key) ?? 0) + 1);
  if (!entryOf(key)) useBaseLayoutStore.setState((s) => ({ entries: { ...s.entries, [key]: newEntry(ref) } }));
  void load(key).then((ok) => {
    if (ok && entryOf(key)?.pending.length) scheduleSave(key, 0);
  });
  return () => {
    const n = (watched.get(key) ?? 1) - 1;
    if (n > 0) watched.set(key, n);
    else watched.delete(key);
    if (saveTimers.has(key)) scheduleSave(key, 0);
  };
}

/** Another window saved a layout. */
export function _onBaseLayoutEvent(ev: LayoutEvent): void {
  const key = baseKey({ kind: ev.baseKind, id: ev.baseId, dir: ev.dir });
  const entry = entryOf(key);
  // A base nobody shows is read again when it is next opened.
  if (!entry || !watched.has(key) || ev.rev <= entry.server.rev) return;
  if (ev.clientId === getClientId()) return;
  void load(key);
}

/** After a reconnect: read first (events were missed), then send what queued up offline. */
export function _reconnectBaseLayouts(): void {
  clearRetries();
  for (const [key, entry] of Object.entries(useBaseLayoutStore.getState().entries)) {
    if (!watched.has(key) && entry.pending.length === 0) continue;
    void load(key).then((ok) => {
      if (ok && entryOf(key)?.pending.length) scheduleSave(key, 0);
    });
  }
}

/** The page is going away: do not wait for the pause. */
export function _flushBaseLayouts(): void {
  for (const [key, timer] of [...saveTimers]) {
    clearTimeout(timer);
    saveTimers.delete(key);
    // The browser may abort a plain request while the page unloads.
    void save(key, true);
  }
}

/** Tests and the demo's hard reset. */
export function _resetBaseLayouts(): void {
  for (const t of saveTimers.values()) clearTimeout(t);
  saveTimers.clear();
  clearRetries();
  saveAgain.clear();
  watched.clear();
  viewCache.clear();
  restored.clear();
  for (const hold of Object.values(holds)) hold.held = hold.offline = false;
  useBaseLayoutStore.setState({ entries: {}, windows: {} });
}

/** Show a shell the user just asked for: unseen terminals start hidden (`reconcile`). */
export function revealTerminal(ref: BaseRef, sessionId: string): void {
  useBaseLayoutStore.getState().applyOp(ref, addTab(terminalTab(sessionId)));
}

/**
 * Bring a base's dashboard tab to the front. False when it already is, or the base has no layout yet. A sidebar row
 * whose URL is current calls this before folding, as a file or terminal tab can still be in front.
 */
export function showDashboard(ref: BaseRef): boolean {
  const focused = getFocusedTab(ref);
  if (!focused || focused.id === "dashboard") return false;
  useBaseLayoutStore.getState().activateTab(ref, "dashboard");
  return true;
}
