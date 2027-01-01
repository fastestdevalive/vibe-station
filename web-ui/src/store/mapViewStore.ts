import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Session, Worktree } from "@/api/types";
import { baseKey, type BaseRef } from "@/lib/baseLayout";
import { parseBasePath } from "@/lib/baseRoutes";

export type PlaceView = "tabs" | "map";

const MAX_HELD_PANES = 6;
export const MIN_MAP_PANE_WIDTH = 360;
export const DEFAULT_MAP_PANE_WIDTH = 420;

export interface MapCamera {
  x: number;
  y: number;
  z: number;
  home: boolean;
}

export interface MapReturnTo {
  route: string;
  mapKey: string;
  agentId: string;
  leftAt: string;
}

export interface MapViewState {
  viewByPlace: Record<string, PlaceView>;
  /** Memory-only: counts view switches, also one that lands on the view a place already has (back to a map left for
   *  another place). The Tabs <-> map transition starts from it. */
  switchSeq: number;
  cameraByMap: Record<string, MapCamera>;
  selectedByMap: Record<string, string | null>;
  focusByMap: Record<string, string | null>;
  /** Memory-only: last agent brought into view on each map so re-entering keeps the saved camera. */
  keptByMap: Record<string, string>;
  /** Memory-only: "Whole project" mode per map key. */
  wholeProjectByMap: Record<string, boolean>;
  /** LRU of held agent session ids (most recent last, max 6). */
  heldPanes: string[];
  returnTo: MapReturnTo | null;
  showMerged: boolean;
  showLinks: boolean;
  paneWidth: number;

  setView: (placeKey: string, view: PlaceView) => void;
  setCamera: (mapKey: string, camera: MapCamera) => void;
  select: (mapKey: string, sessionId: string | null) => void;
  setFocusKey: (mapKey: string, focusKey: string | null) => void;
  setKeptAgent: (mapKey: string, sessionId: string | null) => void;
  setWholeProject: (mapKey: string, on: boolean) => void;
  holdPane: (sessionId: string) => void;
  pruneHeldPanes: (sessions: Pick<Session, "id" | "state">[]) => void;
  setReturnTo: (returnTo: MapReturnTo | null) => void;
  /** Forget the views of places that are gone. A kind with no list is not loaded yet and is left alone. */
  pruneViews: (existing: Partial<Record<BaseRef["kind"], ReadonlySet<string>>>) => void;
  setShowMerged: (show: boolean) => void;
  setShowLinks: (show: boolean) => void;
  setPaneWidth: (width: number) => void;
}

/** Map identity: one camera/selection per `project:<id>`, `space:<id>`, or `vibe:<id>`. */
export function mapKeyForBase(ref: BaseRef, worktrees: Pick<Worktree, "id" | "projectId">[]): string {
  if (ref.kind === "space" || ref.kind === "vibe" || ref.kind === "project") {
    return `${ref.kind}:${ref.id}`;
  }
  const wt = worktrees.find((w) => w.id === ref.id);
  return wt ? `project:${wt.projectId}` : `worktree:${ref.id}`;
}

/** True while another window's change is being read in. */
let syncing = false;

/** The place this window is showing. Its view is this window's own: another window does not switch it. */
function shownPlace(): string | null {
  if (typeof window === "undefined") return null;
  const base = parseBasePath(window.location.pathname, window.location.search);
  return base ? baseKey(base) : null;
}

function pushLru(list: string[], id: string): string[] {
  if (list[list.length - 1] === id) return list;
  const next = list.filter((x) => x !== id);
  next.push(id);
  return next.length > MAX_HELD_PANES ? next.slice(next.length - MAX_HELD_PANES) : next;
}

export const useMapViewStore = create<MapViewState>()(
  persist(
    (set) => ({
      viewByPlace: {},
      switchSeq: 0,
      cameraByMap: {},
      selectedByMap: {},
      focusByMap: {},
      keptByMap: {},
      wholeProjectByMap: {},
      heldPanes: [],
      returnTo: null,
      showMerged: false,
      showLinks: true,
      paneWidth: DEFAULT_MAP_PANE_WIDTH,

      setView: (placeKey, view) =>
        set((s) => ({
          switchSeq: s.switchSeq + 1,
          ...(s.viewByPlace[placeKey] === view ? {} : { viewByPlace: { ...s.viewByPlace, [placeKey]: view } }),
        })),
      setCamera: (mapKey, camera) =>
        set((s) => ({ cameraByMap: { ...s.cameraByMap, [mapKey]: camera } })),
      setFocusKey: (mapKey, focusKey) =>
        set((s) => (s.focusByMap[mapKey] === focusKey ? s : { focusByMap: { ...s.focusByMap, [mapKey]: focusKey } })),
      setKeptAgent: (mapKey, sessionId) =>
        set((s) => {
          if (sessionId === null) {
            if (!(mapKey in s.keptByMap)) return s;
            const next = { ...s.keptByMap };
            delete next[mapKey];
            return { keptByMap: next };
          }
          return s.keptByMap[mapKey] === sessionId ? s : { keptByMap: { ...s.keptByMap, [mapKey]: sessionId } };
        }),
      setWholeProject: (mapKey, on) =>
        set((s) => (!!s.wholeProjectByMap[mapKey] === on ? s : { wholeProjectByMap: { ...s.wholeProjectByMap, [mapKey]: on } })),
      select: (mapKey, sessionId) =>
        set((s) => ({
          selectedByMap: { ...s.selectedByMap, [mapKey]: sessionId },
          // Closing the map pane (sessionId === null) drops only the selection; LRU keeps the hold.
          heldPanes: sessionId ? pushLru(s.heldPanes, sessionId) : s.heldPanes,
        })),
      holdPane: (sessionId) =>
        set((s) => {
          const next = pushLru(s.heldPanes, sessionId);
          return next === s.heldPanes ? s : { heldPanes: next };
        }),
      pruneHeldPanes: (sessions) =>
        set((s) => {
          if (s.heldPanes.length === 0) return s;
          const live = new Set(sessions.filter((x) => x.state !== "drafting").map((x) => x.id));
          const next = s.heldPanes.filter((id) => live.has(id));
          return next.length === s.heldPanes.length ? s : { heldPanes: next };
        }),
      setReturnTo: (returnTo) => set({ returnTo }),
      pruneViews: (existing) =>
        set((s) => {
          const kept = Object.entries(s.viewByPlace).filter(([key]) => {
            const [kind, id] = key.split(":");
            return existing[kind as BaseRef["kind"]]?.has(id!) ?? true;
          });
          return kept.length === Object.keys(s.viewByPlace).length ? s : { viewByPlace: Object.fromEntries(kept) };
        }),
      setShowMerged: (showMerged) => set({ showMerged }),
      setShowLinks: (showLinks) => set({ showLinks }),
      setPaneWidth: (width) => set({ paneWidth: Math.max(MIN_MAP_PANE_WIDTH, Math.round(width)) }),
    }),
    {
      name: "vst-map-view",
      partialize: (s) => ({
        // Only maps: Tabs is what a place shows when nothing is said.
        viewByPlace: Object.fromEntries(Object.entries(s.viewByPlace).filter(([, view]) => view === "map")),
        showMerged: s.showMerged,
        showLinks: s.showLinks,
        paneWidth: s.paneWidth,
      }),
      merge: (persisted, current) => {
        const next = { ...current, ...(persisted as Partial<MapViewState>) };
        const shown = syncing ? shownPlace() : null;
        if (shown) next.viewByPlace = { ...next.viewByPlace, [shown]: current.viewByPlace[shown] ?? "tabs" };
        return next;
      },
    },
  ),
);

// Another window wrote: read it in, so the next write from here does not undo it.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== "vst-map-view") return;
    syncing = true;
    // `localStorage` is read at once, so the flag covers the whole of it.
    void useMapViewStore.persist.rehydrate();
    syncing = false;
  });
}
