/** The one app toast (S3). Call from anywhere; `<ToastHost>` renders it. Newest replaces the previous. */

/** Optional button on a toast (e.g. Undo). */
export interface ToastAction {
  label: string;
  run: () => void;
}

/** The toast on screen. */
export interface ToastMessage {
  id: number;
  text: string;
  action?: ToastAction;
}

let current: ToastMessage | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Show a toast (the one entry point). Never pass message, draft or memory bodies to logs. */
export function showToast(text: string, opts?: { action?: ToastAction }): void {
  seq += 1;
  current = { id: seq, text, ...(opts?.action ? { action: opts.action } : {}) };
  emit();
}

/** Close the toast (only `id`'s, when given). */
export function dismissToast(id?: number): void {
  if (!current || (id !== undefined && current.id !== id)) return;
  current = null;
  emit();
}

/** Current toast, for the host. */
export function getToast(): ToastMessage | null {
  return current;
}

/** Subscribe to toast changes. */
export function subscribeToast(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
