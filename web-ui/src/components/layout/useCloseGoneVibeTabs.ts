import { useEffect } from "react";
import type { ApiInstance } from "@/api";
import { baseKey, closeTab, type BaseRef, type CheckoutRef } from "@/lib/baseLayout";
import type { ComposedLayout } from "@/lib/baseViews";
import { getFullBaseView, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useVibesStore } from "@/store/vibesStore";

/** The Vibe tabs of a space, as `[tab id, Vibe id]`. */
function vibeTabs(base: BaseRef): [string, string][] {
  return Object.values(getFullBaseView(base)?.tabs ?? {}).flatMap((tab) => {
    // Tabs written by a newer client are untyped, hence the cast.
    const checkout = "checkout" in tab ? (tab.checkout as CheckoutRef | undefined) : undefined;
    return checkout?.kind === "vibe" ? [[tab.id, checkout.id] as [string, string]] : [];
  });
}

/** A layout from a newer version is not ours to change (`applyOp` would only toast). */
function isReadOnly(base: BaseRef): boolean {
  return useBaseLayoutStore.getState().entries[baseKey(base)]?.readOnly === true;
}

/**
 * A space keeps content tabs of any checkout: close those of a deleted Vibe, so the tools pane does not stay on it.
 * (A Vibe's own base is left by `useBaseGuard`.)
 * The store's list only nominates: it can be stale after a reconnect, so a read made now decides.
 */
export function useCloseGoneVibeTabs(api: ApiInstance, base: BaseRef, view: ComposedLayout | null): void {
  const vibes = useVibesStore((s) => s.vibes);
  const loaded = useVibesStore((s) => s.loaded);
  useEffect(() => {
    if (base.kind !== "space" || !view || !loaded || isReadOnly(base)) return;
    const known = new Set(vibes.map((v) => v.id));
    const candidates = new Set(vibeTabs(base).map(([, id]) => id).filter((id) => !known.has(id)));
    if (candidates.size === 0) return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => api.listVibes())
      .then((list) => {
        if (cancelled || isReadOnly(base)) return;
        const alive = new Set(list.map((v) => v.id));
        const { applyOp } = useBaseLayoutStore.getState();
        for (const [tabId, id] of vibeTabs(base)) {
          if (candidates.has(id) && !alive.has(id)) applyOp(base, closeTab(tabId));
        }
      })
      // Offline or an old daemon: close nothing; the next layout or list change tries again.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, base, view, vibes, loaded]);
}
