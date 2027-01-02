/**
 * Explicit "the user activated this pane" signal (M11): panes no longer remount on a tab switch, so they can't
 * rely on focus-on-mount. Layout code sends it; the panes (TerminalPane, Composer) subscribe.
 */
type Listener = (key: string) => void;
const listeners = new Set<Listener>();

/** Ask the pane with this key (`agent:<id>` / `terminal:<id>`) to take focus. */
export function focusPane(key: string): void {
  listeners.forEach((l) => l(key));
}

/** Subscribe to focus requests; returns the unsubscribe. */
export function onFocusPane(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * True while the user is typing a new name in a list. A pane that focuses itself on appearing must not: the first
 * click of the double-click opened it, and the loss of focus would end the rename.
 */
export function renameHasFocus(): boolean {
  return !!document.activeElement?.matches("[data-inline-rename]");
}
