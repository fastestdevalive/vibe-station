/**
 * Single-flight with one trailing run, per key.
 *
 * Watcher-driven reads (file body, diff, gutter, tree, changed paths) are
 * re-issued on every `tree:changed` / `file:changed` / `ws:open`. The callers
 * only drop a superseded RESULT (a `cancelled` flag) — the request itself keeps
 * running. Under sustained churn in a worktree (a git checkout/rewrite, a
 * build) requests were therefore issued faster than a slow route (`git status`
 * behind `changed-paths`) answers them, and piled up without bound: the
 * browser's per-origin connection queue filled (every other request, and any
 * new tab on the same origin, hung behind it) and past ~1.3k pending requests
 * Chrome failed new fetches outright ("Failed to fetch").
 *
 * `run(key, fn)` bounds that to at most two logical requests per key:
 *   - nothing in flight: start `fn` now;
 *   - one in flight: queue ONE run that starts when it settles; every caller
 *     arriving meanwhile shares that queued run.
 * A queued run always STARTS after the call that asked for it, so its result
 * is never older than the change that triggered the call — sharing the
 * in-flight request instead would hand back pre-change data.
 *
 * When `opts.backoff` is enabled (for `changed-paths`), a slow run (> 300 ms)
 * sets a per-key cooldown (`min(elapsed * 2, 5000)` ms) so sustained churn
 * backs off instead of hammering, while a single save after idle still runs
 * immediately.
 */
export interface LatestOnlyOptions {
  backoff?: boolean;
}

const BACKOFF_THRESHOLD_MS = 300;
const MAX_BACKOFF_MS = 5000;

export function createLatestOnly() {
  type Slot = { queued: { promise: Promise<unknown>; start: () => void } | null };
  const slots = new Map<string, Slot>();
  const cooldownUntil = new Map<string, number>();

  async function exec<T>(
    key: string,
    slot: Slot,
    fn: () => Promise<T>,
    backoff: boolean,
  ): Promise<T> {
    if (backoff) {
      const until = cooldownUntil.get(key);
      if (until !== undefined) {
        const waitMs = until - Date.now();
        if (waitMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        }
        cooldownUntil.delete(key);
      }
    }

    const startedAt = Date.now();
    let ok = false;
    try {
      const res = await fn();
      ok = true;
      return res;
    } finally {
      if (backoff && ok) {
        const elapsed = Date.now() - startedAt;
        if (elapsed > BACKOFF_THRESHOLD_MS) {
          const delay = Math.min(elapsed * 2, MAX_BACKOFF_MS);
          cooldownUntil.set(key, Date.now() + delay);
        } else {
          cooldownUntil.delete(key);
        }
      }
      const q = slot.queued;
      if (q) {
        slot.queued = null;
        q.start();
      } else {
        slots.delete(key);
      }
    }
  }

  return function run<T>(
    key: string,
    fn: () => Promise<T>,
    opts?: LatestOnlyOptions,
  ): Promise<T> {
    const backoff = opts?.backoff ?? false;
    const slot = slots.get(key);
    if (!slot) {
      const fresh: Slot = { queued: null };
      slots.set(key, fresh);
      return exec(key, fresh, fn, backoff);
    }
    if (!slot.queued) {
      let start!: () => void;
      const gate = new Promise<void>((resolve) => {
        start = resolve;
      });
      slot.queued = { promise: gate.then(() => exec(key, slot, fn, backoff)), start };
    }
    return slot.queued.promise as Promise<T>;
  };
}
