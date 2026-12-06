import { create } from "zustand";
import type { ApiInstance } from "@/api";
import type { DashboardLayoutPatch } from "@/api/dashboardLayoutClient";
import type { DashboardGrouping, DashboardGroupingDoc, DashboardLayoutDoc, WSEvent } from "@/api/types";
import { getClientId } from "@/components/draftsync/clientId";

export const GROUPING_CACHE_KEY = "vst.dashboard.grouping.cache";
export const DASHBOARD_PREFS_TIMEOUT_MS = 5000;

export type PrefStatus = "loading" | "ready" | "unsupported" | "error";

type LayoutChangedEvent = Extract<WSEvent, { type: "dashboard-layout:changed" }>;
type GroupingChangedEvent = Extract<WSEvent, { type: "dashboard-grouping:changed" }>;

export function readGroupingCache(): DashboardGrouping | null {
  try {
    const v = localStorage.getItem(GROUPING_CACHE_KEY);
    return v === "agents" || v === "worktrees" ? v : null;
  } catch {
    return null;
  }
}

export function writeGroupingCache(g: DashboardGrouping): void {
  try {
    localStorage.setItem(GROUPING_CACHE_KEY, g);
  } catch {
    // storage unavailable: the cache is only a first-paint guess
  }
}

export interface DashboardLayoutSnapshot {
  expanded: Set<string>;
  directAgentsOpen: boolean;
  revision: number;
  hasDoc: boolean;
}

export interface DashboardLayoutStoreState {
  layout: DashboardLayoutSnapshot;
  layoutStatus: PrefStatus;
  grouping: {
    value: DashboardGrouping;
    revision: number;
  };
  groupingStatus: PrefStatus;
  online: boolean;
  lastError: string | null;
  _confirmedLayout: { expanded: Set<string>; directAgentsOpen: boolean; revision: number };
  _confirmedGrouping: { value: DashboardGrouping; revision: number };

  adoptLayoutDoc: (doc: DashboardLayoutDoc | null) => void;
  adoptGroupingDoc: (doc: DashboardGroupingDoc | null) => void;
  applyLayoutEvent: (ev: LayoutChangedEvent, ownClientId?: string) => void;
  applyGroupingEvent: (ev: GroupingChangedEvent, ownClientId?: string) => void;
  setLayoutFetchError: () => void;
  setGroupingFetchError: () => void;
  setOnline: (online: boolean) => void;
  clearError: () => void;
  setError: (message: string | null) => void;

  putLayout: (patch: DashboardLayoutPatch) => void;
  putGrouping: (g: DashboardGrouping) => void;
}

let activeApi: ApiInstance | null = null;
let layoutPutsInFlight = 0;
let groupingPutsInFlight = 0;
let bufferedLayoutEvents: LayoutChangedEvent[] = [];
let bufferedGroupingEvents: GroupingChangedEvent[] = [];

export function _bindDashboardLayoutApi(api: ApiInstance | null): void {
  activeApi = api;
}

export function _getLayoutPutsInFlight(): number {
  return layoutPutsInFlight;
}

export function _getGroupingPutsInFlight(): number {
  return groupingPutsInFlight;
}

/**
 * Folds one PUT reply into the confirmed doc. Replies can land out of order,
 * so a reply older than the confirmed revision is ignored. While other PUTs
 * are still in flight the visible (optimistic) values stay as they are, so an
 * early reply never wipes a later optimistic toggle; once the last PUT
 * settles the view snaps to the newest confirmed doc, which already carries
 * every successful patch (and drops any failed one).
 */
function confirmLayoutReply(
  get: () => DashboardLayoutStoreState,
  set: (partial: Partial<DashboardLayoutStoreState>) => void,
  doc: DashboardLayoutDoc | null,
): void {
  const cur = get();
  if (doc !== null && doc.revision >= cur._confirmedLayout.revision) {
    set({
      _confirmedLayout: {
        expanded: new Set(doc.expandedWorktrees),
        directAgentsOpen: doc.directAgentsOpen,
        revision: doc.revision,
      },
      layout: { ...cur.layout, revision: doc.revision },
      layoutStatus: "ready",
    });
  }
  if (layoutPutsInFlight > 0) return;
  const conf = get()._confirmedLayout;
  set({
    layout: {
      expanded: new Set(conf.expanded),
      directAgentsOpen: conf.directAgentsOpen,
      revision: conf.revision,
      hasDoc: get().layout.hasDoc,
    },
  });
  const pending = bufferedLayoutEvents;
  bufferedLayoutEvents = [];
  for (const ev of pending) get().applyLayoutEvent(ev);
}

/** Grouping counterpart of {@link confirmLayoutReply}. */
function confirmGroupingReply(
  get: () => DashboardLayoutStoreState,
  set: (partial: Partial<DashboardLayoutStoreState>) => void,
  doc: DashboardGroupingDoc | null,
): void {
  const cur = get();
  if (doc !== null && doc.revision >= cur._confirmedGrouping.revision) {
    writeGroupingCache(doc.grouping);
    set({
      _confirmedGrouping: { value: doc.grouping, revision: doc.revision },
      grouping: { ...cur.grouping, revision: doc.revision },
      groupingStatus: "ready",
    });
  }
  if (groupingPutsInFlight > 0) return;
  set({ grouping: { ...get()._confirmedGrouping } });
  const pending = bufferedGroupingEvents;
  bufferedGroupingEvents = [];
  for (const ev of pending) get().applyGroupingEvent(ev);
}

export function _bufferLayoutEvent(ev: LayoutChangedEvent): void {
  bufferedLayoutEvents.push(ev);
}

export function _bufferGroupingEvent(ev: GroupingChangedEvent): void {
  bufferedGroupingEvents.push(ev);
}

function buildInitialState() {
  const cache = readGroupingCache();
  return {
    layout: {
      expanded: new Set<string>(),
      directAgentsOpen: true,
      revision: 0,
      hasDoc: false,
    },
    layoutStatus: "loading" as PrefStatus,
    grouping: {
      value: (cache ?? "worktrees") as DashboardGrouping,
      revision: 0,
    },
    groupingStatus: (cache ? "ready" : "loading") as PrefStatus,
    online: true,
    lastError: null as string | null,
    _confirmedLayout: {
      expanded: new Set<string>(),
      directAgentsOpen: true,
      revision: 0,
    },
    _confirmedGrouping: {
      value: (cache ?? "worktrees") as DashboardGrouping,
      revision: 0,
    },
  };
}

export const useDashboardLayoutStore = create<DashboardLayoutStoreState>()((set, get) => ({
  ...buildInitialState(),

  adoptLayoutDoc: (doc) => {
    if (doc === null) {
      set({
        layoutStatus: "unsupported",
        layout: { expanded: new Set(), directAgentsOpen: true, revision: 0, hasDoc: false },
        _confirmedLayout: { expanded: new Set(), directAgentsOpen: true, revision: 0 },
      });
      return;
    }
    const cur = get();
    // A refetch (ws:open / ws:resync) can resolve after a newer PUT reply was
    // already confirmed: never let it roll the confirmed doc back.
    if (doc.revision < cur._confirmedLayout.revision) return;
    if (layoutPutsInFlight > 0) {
      // Keep the optimistic view; the last PUT reply snaps it to the newest
      // confirmed doc (confirmLayoutReply).
      set({
        _confirmedLayout: {
          expanded: new Set(doc.expandedWorktrees),
          directAgentsOpen: doc.directAgentsOpen,
          revision: doc.revision,
        },
        layout: { ...cur.layout, revision: doc.revision, hasDoc: true },
        layoutStatus: "ready",
      });
      return;
    }
    const expanded = new Set(doc.expandedWorktrees);
    set({
      layout: {
        expanded,
        directAgentsOpen: doc.directAgentsOpen,
        revision: doc.revision,
        hasDoc: true,
      },
      _confirmedLayout: {
        expanded: new Set(doc.expandedWorktrees),
        directAgentsOpen: doc.directAgentsOpen,
        revision: doc.revision,
      },
      layoutStatus: "ready",
    });
  },

  adoptGroupingDoc: (doc) => {
    if (doc === null) {
      set({
        groupingStatus: "unsupported",
        grouping: { value: "agents", revision: 0 },
        _confirmedGrouping: { value: "agents", revision: 0 },
      });
      return;
    }
    const cur = get();
    // See adoptLayoutDoc: ignore an older refetch; mid-PUT, confirm only.
    if (doc.revision < cur._confirmedGrouping.revision) return;
    writeGroupingCache(doc.grouping);
    if (groupingPutsInFlight > 0) {
      set({
        _confirmedGrouping: { value: doc.grouping, revision: doc.revision },
        grouping: { ...cur.grouping, revision: doc.revision },
        groupingStatus: "ready",
      });
      return;
    }
    set({
      grouping: { value: doc.grouping, revision: doc.revision },
      _confirmedGrouping: { value: doc.grouping, revision: doc.revision },
      groupingStatus: "ready",
    });
  },

  applyLayoutEvent: (ev, ownClientId = getClientId()) => {
    const cur = get();
    if (ev.clientId === ownClientId || ev.revision <= cur.layout.revision) return;
    cur.adoptLayoutDoc({
      expandedWorktrees: ev.expandedWorktrees,
      directAgentsOpen: ev.directAgentsOpen,
      revision: ev.revision,
      updatedAt: ev.updatedAt,
      clientId: ev.clientId,
    });
  },

  applyGroupingEvent: (ev, ownClientId = getClientId()) => {
    const cur = get();
    if (ev.clientId === ownClientId || ev.revision <= cur.grouping.revision) return;
    cur.adoptGroupingDoc({
      grouping: ev.grouping,
      revision: ev.revision,
      updatedAt: ev.updatedAt,
      clientId: ev.clientId,
    });
  },

  setLayoutFetchError: () => set({ layoutStatus: "error" }),
  setGroupingFetchError: () => set({ groupingStatus: "error" }),
  setOnline: (online) => set({ online }),
  clearError: () => set({ lastError: null }),
  setError: (message) => set({ lastError: message }),

  putLayout: (patch) => {
    const state = get();
    if (!state.online || state.layoutStatus === "error" || state.layoutStatus === "unsupported" || !state.layout.hasDoc || !activeApi) {
      return;
    }
    const api = activeApi;
    const nextExpanded = new Set(state.layout.expanded);
    for (const id of patch.collapseWorktrees ?? []) nextExpanded.delete(id);
    for (const id of patch.expandWorktrees ?? []) nextExpanded.add(id);
    const nextDirect = patch.directAgentsOpen ?? state.layout.directAgentsOpen;

    set({
      layout: {
        ...state.layout,
        expanded: nextExpanded,
        directAgentsOpen: nextDirect,
      },
    });

    layoutPutsInFlight += 1;
    api.putDashboardLayout(patch, getClientId()).then(
      (doc) => {
        layoutPutsInFlight = Math.max(0, layoutPutsInFlight - 1);
        confirmLayoutReply(get, set, doc);
      },
      () => {
        layoutPutsInFlight = Math.max(0, layoutPutsInFlight - 1);
        set({ lastError: "Could not save the dashboard layout" });
        // Rolls back to the confirmed doc once nothing else is in flight.
        confirmLayoutReply(get, set, null);
      },
    );
  },

  putGrouping: (g) => {
    const state = get();
    if (!state.online || state.groupingStatus === "error" || !activeApi) {
      return;
    }
    if (g === state._confirmedGrouping.value && g === state.grouping.value) return;
    const api = activeApi;

    set({
      grouping: { ...state.grouping, value: g },
    });

    groupingPutsInFlight += 1;
    api.putDashboardGrouping(g, getClientId()).then(
      (doc) => {
        groupingPutsInFlight = Math.max(0, groupingPutsInFlight - 1);
        confirmGroupingReply(get, set, doc);
      },
      () => {
        groupingPutsInFlight = Math.max(0, groupingPutsInFlight - 1);
        set({ lastError: "Could not save the dashboard grouping" });
        // Rolls back to the confirmed doc once nothing else is in flight.
        confirmGroupingReply(get, set, null);
      },
    );
  },
}));

/** Reset the singleton store to its pristine state (tests only). */
export function resetDashboardLayoutStore(): void {
  activeApi = null;
  layoutPutsInFlight = 0;
  groupingPutsInFlight = 0;
  bufferedLayoutEvents = [];
  bufferedGroupingEvents = [];
  useDashboardLayoutStore.setState(buildInitialState());
}

/** Seed the singleton store for tests / gallery scenes. */
export function seedDashboardLayoutStore(partial: {
  expandedWorktrees?: string[];
  directAgentsOpen?: boolean;
  layoutRevision?: number;
  hasDoc?: boolean;
  layoutStatus?: PrefStatus;
  grouping?: DashboardGrouping;
  groupingRevision?: number;
  groupingStatus?: PrefStatus;
  online?: boolean;
  lastError?: string | null;
}): void {
  const cur = useDashboardLayoutStore.getState();
  const expanded = partial.expandedWorktrees
    ? new Set(partial.expandedWorktrees)
    : new Set(cur.layout.expanded);
  const directAgentsOpen = partial.directAgentsOpen ?? cur.layout.directAgentsOpen;
  const layoutRevision = partial.layoutRevision ?? cur.layout.revision;
  const hasDoc = partial.hasDoc ?? cur.layout.hasDoc;
  const groupingValue = partial.grouping ?? cur.grouping.value;
  const groupingRevision = partial.groupingRevision ?? cur.grouping.revision;

  useDashboardLayoutStore.setState({
    layout: {
      expanded,
      directAgentsOpen,
      revision: layoutRevision,
      hasDoc,
    },
    _confirmedLayout: {
      expanded: new Set(expanded),
      directAgentsOpen,
      revision: layoutRevision,
    },
    layoutStatus: partial.layoutStatus ?? cur.layoutStatus,
    grouping: { value: groupingValue, revision: groupingRevision },
    _confirmedGrouping: { value: groupingValue, revision: groupingRevision },
    groupingStatus: partial.groupingStatus ?? cur.groupingStatus,
    online: partial.online ?? cur.online,
    lastError: partial.lastError !== undefined ? partial.lastError : cur.lastError,
  });
}
