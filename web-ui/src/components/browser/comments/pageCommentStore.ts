/**
 * What the page surface adds to the shared comment stores: which agent opened a page (shared by every window, so
 * each takes in what another one wrote).
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { CommentPathKind } from "@/api/types";

const MAX_OPENERS = 100;
const OPENERS_KEY = "vst:pageOpeners";
const openerId = (scopeId: string, key: string) => `${scopeId}\n${key}`;

/** A dev page's opener holds for its whole origin (redirects and navigation change the path); a report's for its file. */
export function openerKey(ref: string, pathKind?: CommentPathKind): string {
  if (pathKind) return ref;
  try {
    return new URL(ref).origin;
  } catch {
    return "";
  }
}

interface PageOpenerState {
  openedBy: Record<string, string>;
  /** `vst browser open` by an agent. `key` is from `openerKey`. */
  setOpenedBy: (scopeId: string, key: string, sessionId: string) => void;
  openerOf: (scopeId: string, key: string) => string | undefined;
}

export const usePageOpenerStore = create<PageOpenerState>()(
  persist(
    (set, get) => ({
      openedBy: {},
      setOpenedBy: (scopeId, key, sessionId) =>
        set((s) => {
          const id = openerId(scopeId, key);
          const others = Object.entries(s.openedBy).filter(([k]) => k !== id);
          return { openedBy: Object.fromEntries([...others, [id, sessionId] as const].slice(-MAX_OPENERS)) };
        }),
      openerOf: (scopeId, key) => get().openedBy[openerId(scopeId, key)],
    }),
    { name: OPENERS_KEY },
  ),
);

// Another window wrote: take it in before this one writes over it.
window.addEventListener("storage", (event) => {
  if (event.key === OPENERS_KEY) void usePageOpenerStore.persist.rehydrate();
});
