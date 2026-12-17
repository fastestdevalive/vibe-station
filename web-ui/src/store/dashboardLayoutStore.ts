import { create } from "zustand";
import type { ApiInstance } from "@/api";
import type { DashboardLayoutPatch } from "@/api/dashboardLayoutClient";
import type { DashboardLayoutDoc, WSEvent } from "@/api/types";
import { getClientId } from "@/components/draftsync/clientId";

export const DASHBOARD_PREFS_TIMEOUT_MS = 5000;

export type PrefStatus = "loading" | "ready" | "unsupported" | "error";

type LayoutChangedEvent = Extract<WSEvent, { type: "dashboard-layout:changed" }>;

export interface DashboardLayoutSnapshot {
  expanded: Set<string>;
  /** Project dashboards whose "Show direct agents" is unchecked (never read by Home). */
  hiddenDirectProjects: Set<string>;
  /** Home's "Show direct agents" is unchecked (never read by a project dashboard). */
  hideDirectOnHome: boolean;
  revision: number;
  hasDoc: boolean;
}

export interface DashboardLayoutStoreState {
  layout: DashboardLayoutSnapshot;
  layoutStatus: PrefStatus;
  online: boolean;
  lastError: string | null;
  _confirmedLayout: {
    expanded: Set<string>;
    hiddenDirectProjects: Set<string>;
    hideDirectOnHome: boolean;
    revision: number;
  };

  adoptLayoutDoc: (doc: DashboardLayoutDoc | null) => void;
  applyLayoutEvent: (ev: LayoutChangedEvent, ownClientId?: string) => void;
  setLayoutFetchError: () => void;
  setOnline: (online: boolean) => void;
  clearError: () => void;
  setError: (message: string | null) => void;

  putLayout: (patch: DashboardLayoutPatch) => void;
}

let activeApi: ApiInstance | null = null;
let layoutPutsInFlight = 0;
let bufferedLayoutEvents: LayoutChangedEvent[] = [];

export function _bindDashboardLayoutApi(api: ApiInstance | null): void {
  activeApi = api;
}

export function _getLayoutPutsInFlight(): number {
  return layoutPutsInFlight;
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
        hiddenDirectProjects: new Set(doc.hiddenDirectAgentProjects ?? []),
        hideDirectOnHome: doc.hideDirectAgentsOnHome ?? false,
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
      hiddenDirectProjects: new Set(conf.hiddenDirectProjects),
      hideDirectOnHome: conf.hideDirectOnHome,
      revision: conf.revision,
      hasDoc: get().layout.hasDoc,
    },
  });
  const pending = bufferedLayoutEvents;
  bufferedLayoutEvents = [];
  for (const ev of pending) get().applyLayoutEvent(ev);
}

export function _bufferLayoutEvent(ev: LayoutChangedEvent): void {
  bufferedLayoutEvents.push(ev);
}

function buildInitialState() {
  return {
    layout: {
      expanded: new Set<string>(),
      hiddenDirectProjects: new Set<string>(),
      hideDirectOnHome: false,
      revision: 0,
      hasDoc: false,
    },
    layoutStatus: "loading" as PrefStatus,
    online: true,
    lastError: null as string | null,
    _confirmedLayout: {
      expanded: new Set<string>(),
      hiddenDirectProjects: new Set<string>(),
      hideDirectOnHome: false,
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
        layout: {
          expanded: new Set(),
          hiddenDirectProjects: new Set(),
          hideDirectOnHome: false,
          revision: 0,
          hasDoc: false,
        },
        _confirmedLayout: {
          expanded: new Set(),
          hiddenDirectProjects: new Set(),
          hideDirectOnHome: false,
          revision: 0,
        },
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
          hiddenDirectProjects: new Set(doc.hiddenDirectAgentProjects ?? []),
          hideDirectOnHome: doc.hideDirectAgentsOnHome ?? false,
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
        hiddenDirectProjects: new Set(doc.hiddenDirectAgentProjects ?? []),
        hideDirectOnHome: doc.hideDirectAgentsOnHome ?? false,
        revision: doc.revision,
        hasDoc: true,
      },
      _confirmedLayout: {
        expanded: new Set(doc.expandedWorktrees),
        hiddenDirectProjects: new Set(doc.hiddenDirectAgentProjects ?? []),
        hideDirectOnHome: doc.hideDirectAgentsOnHome ?? false,
        revision: doc.revision,
      },
      layoutStatus: "ready",
    });
  },

  applyLayoutEvent: (ev, ownClientId = getClientId()) => {
    const cur = get();
    if (ev.clientId === ownClientId || ev.revision <= cur.layout.revision) return;
    cur.adoptLayoutDoc({
      expandedWorktrees: ev.expandedWorktrees,
      hiddenDirectAgentProjects: ev.hiddenDirectAgentProjects,
      hideDirectAgentsOnHome: ev.hideDirectAgentsOnHome,
      revision: ev.revision,
      updatedAt: ev.updatedAt,
      clientId: ev.clientId,
    });
  },

  setLayoutFetchError: () => set({ layoutStatus: "error" }),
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

    const nextHidden = new Set(state.layout.hiddenDirectProjects);
    for (const id of patch.showDirectAgentProjects ?? []) nextHidden.delete(id);
    for (const id of patch.hideDirectAgentProjects ?? []) nextHidden.add(id);

    set({
      layout: {
        ...state.layout,
        expanded: nextExpanded,
        hiddenDirectProjects: nextHidden,
        hideDirectOnHome: patch.hideDirectAgentsOnHome ?? state.layout.hideDirectOnHome,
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

}));

/** Reset the singleton store to its pristine state (tests only). */
export function resetDashboardLayoutStore(): void {
  activeApi = null;
  layoutPutsInFlight = 0;
  bufferedLayoutEvents = [];
  useDashboardLayoutStore.setState(buildInitialState());
}

/** Seed the singleton store for tests / gallery scenes. */
export function seedDashboardLayoutStore(partial: {
  expandedWorktrees?: string[];
  hiddenDirectAgentProjects?: string[];
  hideDirectAgentsOnHome?: boolean;
  layoutRevision?: number;
  hasDoc?: boolean;
  layoutStatus?: PrefStatus;
  online?: boolean;
  lastError?: string | null;
}): void {
  const cur = useDashboardLayoutStore.getState();
  const expanded = partial.expandedWorktrees
    ? new Set(partial.expandedWorktrees)
    : new Set(cur.layout.expanded);
  const hiddenDirectProjects = partial.hiddenDirectAgentProjects
    ? new Set(partial.hiddenDirectAgentProjects)
    : new Set(cur.layout.hiddenDirectProjects);
  const hideDirectOnHome = partial.hideDirectAgentsOnHome ?? cur.layout.hideDirectOnHome;
  const layoutRevision = partial.layoutRevision ?? cur.layout.revision;
  const hasDoc = partial.hasDoc ?? cur.layout.hasDoc;

  useDashboardLayoutStore.setState({
    layout: {
      expanded,
      hiddenDirectProjects,
      hideDirectOnHome,
      revision: layoutRevision,
      hasDoc,
    },
    _confirmedLayout: {
      expanded: new Set(expanded),
      hiddenDirectProjects: new Set(hiddenDirectProjects),
      hideDirectOnHome,
      revision: layoutRevision,
    },
    layoutStatus: partial.layoutStatus ?? cur.layoutStatus,
    online: partial.online ?? cur.online,
    lastError: partial.lastError !== undefined ? partial.lastError : cur.lastError,
  });
}
