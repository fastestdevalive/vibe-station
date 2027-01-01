/**
 * A close of the map's pane reaches the store only when the slide ends: the pane keeps its chat while it leaves.
 * Whatever picks another agent, or leaves the map, applies it first. A pick is never held back.
 */
let apply: (() => void) | null = null;

export function registerPendingClose(fn: (() => void) | null): void {
  apply = fn;
}

export function commitPendingClose(): void {
  apply?.();
}
