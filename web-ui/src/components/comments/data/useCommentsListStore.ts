import type { VirtualItem } from "@tanstack/react-virtual";
import { create } from "zustand";
import type { CheckoutRef } from "@/lib/baseLayout";

/** What the comment list of one scope remembers in this window. */
export interface ScopeListState {
  open: boolean;
  /** The open list hides the whole tool (phone or short pane): opening anything closes it. */
  covering: boolean;
  scrollTop: number;
  /** Row heights as last measured: `scrollTop` only means the same place over the same heights. */
  measured: VirtualItem[];
  folds: ReadonlySet<string>;
  /** One switch per scope, for the list and every tab's pins. */
  showResolved: boolean;
  terminalPick: string | null;
  /** Comments left out of the next Terminal send. */
  terminalUnticked: ReadonlySet<string>;
  lastRichTarget: string | null;
  /** Ticks not yet confirmed by the server: thread id to the session asked for (`null` = detach). */
  pendingTicks: Readonly<Record<string, string | null>>;
  /** The last failed tick write. */
  tickError: string | null;
  groupRequest: { groupKey: string; seq: number } | null;
  /** The row focus goes back to when its box closes. */
  returnRow: string | null;
  /** The unfinished comment being written now: not listed under "Not finished". */
  writingId: string | null;
}

interface CommentsListStore {
  byScope: Record<string, ScopeListState>;
  height: number | null;
  lastSpaceCheckout: Record<string, CheckoutRef>;
  patch(scopeId: string, change: Partial<ScopeListState>): void;
  openAtGroup(scopeId: string, groupKey: string): void;
  toggleFold(scopeId: string, groupKey: string): void;
  setHeight(px: number | null): void;
  setSpaceCheckout(spaceId: string, checkout: CheckoutRef): void;
}

const HEIGHT_KEY = "vst:comments:listHeight";

const NONE: ScopeListState = {
  open: false,
  covering: false,
  scrollTop: 0,
  measured: [],
  folds: new Set(),
  showResolved: false,
  terminalPick: null,
  terminalUnticked: new Set(),
  lastRichTarget: null,
  pendingTicks: {},
  tickError: null,
  groupRequest: null,
  returnRow: null,
  writingId: null,
};

function loadHeight(): number | null {
  try {
    const n = Number(globalThis.localStorage?.getItem(HEIGHT_KEY));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

let requestSeq = 0;

export const useCommentsListStore = create<CommentsListStore>((set, get) => ({
  byScope: {},
  height: loadHeight(),
  lastSpaceCheckout: {},
  patch: (scopeId, change) =>
    set((s) => ({ byScope: { ...s.byScope, [scopeId]: { ...(s.byScope[scopeId] ?? NONE), ...change } } })),
  openAtGroup: (scopeId, groupKey) => {
    const folds = new Set(get().byScope[scopeId]?.folds);
    folds.delete(groupKey);
    get().patch(scopeId, { open: true, folds, groupRequest: { groupKey, seq: ++requestSeq } });
  },
  toggleFold: (scopeId, groupKey) => {
    const folds = new Set(get().byScope[scopeId]?.folds);
    if (!folds.delete(groupKey)) folds.add(groupKey);
    get().patch(scopeId, { folds });
  },
  setHeight: (px) => {
    try {
      if (px == null) globalThis.localStorage?.removeItem(HEIGHT_KEY);
      else globalThis.localStorage?.setItem(HEIGHT_KEY, String(Math.round(px)));
    } catch {
      /* storage unavailable: the height lasts for this window */
    }
    set({ height: px });
  },
  setSpaceCheckout: (spaceId, checkout) =>
    set((s) => {
      const cur = s.lastSpaceCheckout[spaceId];
      if (cur && cur.kind === checkout.kind && cur.id === checkout.id) return s;
      return { lastSpaceCheckout: { ...s.lastSpaceCheckout, [spaceId]: checkout } };
    }),
}));

export const listState = (scopeId: string): ScopeListState => useCommentsListStore.getState().byScope[scopeId] ?? NONE;

/** A thread's box was closed: focus goes back to the row it was opened from, if the list is still open. */
export function returnToRow(scopeId: string, threadId: string): boolean {
  const { open, returnRow } = listState(scopeId);
  if (!open || returnRow !== threadId) return false;
  const row = [...document.querySelectorAll<HTMLElement>("[data-row-id]")].find((el) => el.dataset.rowId === threadId);
  const button = row?.querySelector("button");
  if (!button) return false;
  button.focus();
  useCommentsListStore.getState().patch(scopeId, { returnRow: null });
  return true;
}

/** One scope's list state (defaults until something is set). */
export function useScopeList(scopeId: string | null | undefined): ScopeListState {
  return useCommentsListStore((s) => (scopeId ? s.byScope[scopeId] : undefined)) ?? NONE;
}
