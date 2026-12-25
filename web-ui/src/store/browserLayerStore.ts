/** What the in-app browser's frame layer (`BrowserTabLayer`) is told by the rest of the base view. */
import { create } from "zustand";

interface BrowserLayerState {
  /** Body element of each split on screen: where its page tabs are drawn. */
  bodies: Record<string, HTMLElement>;
  setBody: (groupId: string, el: HTMLElement | null) => void;
  /** Tabs to load even while not shown (an agent opened them behind another tab). */
  requested: string[];
  requestLoad: (tabId: string) => void;
  /** The layer has these requests (one for a tab not in the layout yet stays). */
  takeRequested: (tabIds: ReadonlySet<string>) => void;
  /** Tabs with an open comment box: they stay loaded. */
  held: string[];
  setHeld: (tabId: string, held: boolean) => void;
  /** File tabs showing a live report frame: they stay loaded behind other tabs. */
  framed: string[];
  setFramed: (tabId: string, framed: boolean) => void;
  /** Tab whose address field should take the keyboard. */
  focusAddress: string | null;
  setFocusAddress: (tabId: string | null) => void;
}

export const useBrowserLayerStore = create<BrowserLayerState>()((set) => ({
  bodies: {},
  setBody: (groupId, el) =>
    set((s) => {
      if ((s.bodies[groupId] ?? null) === el) return s;
      const bodies = { ...s.bodies };
      if (el) bodies[groupId] = el;
      else delete bodies[groupId];
      return { bodies };
    }),
  requested: [],
  requestLoad: (tabId) => set((s) => ({ requested: [tabId, ...s.requested.filter((t) => t !== tabId)] })),
  takeRequested: (tabIds) =>
    set((s) => {
      const requested = s.requested.filter((t) => !tabIds.has(t));
      return requested.length === s.requested.length ? s : { requested };
    }),
  held: [],
  setHeld: (tabId, held) =>
    set((s) => {
      const others = s.held.filter((t) => t !== tabId);
      return { held: held ? [...others, tabId] : others };
    }),
  framed: [],
  setFramed: (tabId, framed) =>
    set((s) => {
      if (s.framed.includes(tabId) === framed) return s;
      return { framed: framed ? [...s.framed, tabId] : s.framed.filter((t) => t !== tabId) };
    }),
  focusAddress: null,
  setFocusAddress: (focusAddress) => set({ focusAddress }),
}));
