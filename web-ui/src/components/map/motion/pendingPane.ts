/**
 * A pick or close on the map reaches the store only when the pane's slide ends (the app redraws on that change, which
 * would delay the slide's start). Whatever reads the map's selection, or leaves the map, applies it first.
 */
import { useSyncExternalStore } from "react";

let waiting: string | null = null;
const listeners = new Set<() => void>();

/** The agent a waiting pick is about. Its chat is not mounted until the pick lands (PaneHostLayer). */
export function setWaitingAgent(id: string | null): void {
  if (id === waiting) return;
  waiting = id;
  listeners.forEach((l) => l());
}

export function useWaitingAgent(): string | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => waiting,
  );
}

let apply: (() => void) | null = null;
let picker: { mapKey: string; pick: (id: string) => boolean } | null = null;

export function registerPendingPane(fn: (() => void) | null, forMap: typeof picker = null): void {
  apply = fn;
  picker = forMap;
}

/** Hand a pick from outside the map to the mounted map, to wait like a click on a tile. False: select it yourself. */
export function pickPaneOnMap(mapKey: string, id: string): boolean {
  return picker?.mapKey === mapKey && picker.pick(id);
}

export function commitPendingPane(): void {
  apply?.();
}
