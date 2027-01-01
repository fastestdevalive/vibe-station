/**
 * A pick or close of the map's agent pane that waits for the slide to end before it reaches the store
 * (`motion/pendingPane.ts`). Dropped if the store's selection changes under it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useServerStore } from "@/hooks/useServerStore";
import type { BaseRef } from "@/lib/baseLayout";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { useMapViewStore } from "@/store/mapViewStore";
import { registerPendingPane, setWaitingAgent } from "./motion/pendingPane";
import { canAnimate } from "./motion/tween";

/** `id` is what was picked (null: closing); `from` is the store's selection at that moment. */
interface PendingPane {
  mapKey: string;
  from: string | null;
  id: string | null;
}

export function usePendingPane({
  base,
  mapKey,
  storedId,
  isMobile,
  leaving,
}: {
  base: BaseRef;
  mapKey: string;
  storedId: string | null;
  isMobile: boolean;
  leaving: boolean;
}) {
  const select = useMapViewStore((s) => s.select);

  const [pending, setPendingState] = useState<PendingPane | null>(null);
  const pendingRef = useRef<PendingPane | null>(null);
  const setPending = useCallback((next: PendingPane | null) => {
    pendingRef.current = next;
    setWaitingAgent(next?.id ?? null);
    setPendingState(next);
  }, []);
  const waiting = pending && pending.mapKey === mapKey && pending.from === storedId ? pending : null;
  const selectedId = waiting ? waiting.id : storedId;
  const [committed, setCommitted] = useState(0);
  const commitPane = useCallback(() => {
    const p = pendingRef.current;
    if (!p) return;
    setPending(null);
    if ((useMapViewStore.getState().selectedByMap[p.mapKey] ?? null) !== p.from) return;
    select(p.mapKey, p.id);
    setCommitted((n) => n + 1);
  }, [select, setPending]);
  useEffect(() => {
    if (pendingRef.current && pendingRef.current.from !== storedId) setPending(null);
  }, [storedId, setPending]);
  /** With no pane open, or one already waiting, only the slide hears of the pick until it ends. */
  const pickPane = useCallback(
    (id: string) => {
      const stored = useMapViewStore.getState().selectedByMap[mapKey] ?? null;
      if (stored === null && canAnimate()) {
        setPending({ mapKey, from: null, id });
        return;
      }
      setPending(null);
      select(mapKey, id);
    },
    [mapKey, select, setPending],
  );
  const closePane = useCallback(() => {
    const from = useMapViewStore.getState().selectedByMap[mapKey] ?? null;
    // Focus inside the pane goes with it: to its agent on the map, not to the page.
    if (from && document.activeElement?.closest(".map-pane")) {
      const head = resolveSupersededChain(from, useServerStore.getState().sessions);
      const stop = [...document.querySelectorAll<HTMLElement>(".map-cv .map-stop[data-agent]")].find((e) => e.dataset.agent === head);
      (stop ?? document.querySelector<HTMLElement>(".map-cv"))?.focus({ preventScroll: true });
    }
    if (canAnimate()) setPending({ mapKey, from, id: null });
    else select(mapKey, null);
  }, [mapKey, select, setPending]);

  // The same pick, coming from the sidebar or a chat link.
  const pickFromOutside = useCallback(
    (id: string) => {
      // A phone's Vibe shows no pane, and an unknown agent never slides in: neither would end the wait.
      if (isMobile && base.kind === "vibe") return false;
      if (!useServerStore.getState().sessions.some((s) => s.id === id && !s.archivedAt)) return false;
      pickPane(id);
      return true;
    },
    [isMobile, base.kind, pickPane],
  );
  // Another map, or none: what waited is applied to the map it was picked on.
  useLayoutEffect(() => {
    registerPendingPane(commitPane, { mapKey, pick: pickFromOutside });
    return () => {
      commitPane();
      registerPendingPane(null);
    };
  }, [mapKey, commitPane, pickFromOutside]);
  useLayoutEffect(() => {
    if (leaving) commitPane();
  }, [leaving, commitPane]);

  /** A first pick still waiting: the pane slides in as a shell, before the store knows the agent. */
  const opening = !!waiting && storedId === null;

  return { selectedId, opening, committed, commitPane, pickPane, closePane };
}
