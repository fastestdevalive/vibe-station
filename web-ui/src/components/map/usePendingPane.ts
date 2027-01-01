/**
 * A pick on the map reaches the store at once, so its chat is there while the pane slides in. A close waits for the
 * slide to end (`motion/pendingPane.ts`), and is dropped if the store's selection changes under it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useServerStore } from "@/hooks/useServerStore";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { useMapViewStore } from "@/store/mapViewStore";
import { registerPendingClose } from "./motion/pendingPane";
import { canAnimate } from "./motion/tween";

/** `from` is the store's selection when the close was asked for. */
interface PendingClose {
  mapKey: string;
  from: string | null;
}

export function usePendingPane({ mapKey, storedId, leaving }: { mapKey: string; storedId: string | null; leaving: boolean }) {
  const select = useMapViewStore((s) => s.select);

  const [pending, setPendingState] = useState<PendingClose | null>(null);
  const pendingRef = useRef<PendingClose | null>(null);
  const setPending = useCallback((next: PendingClose | null) => {
    pendingRef.current = next;
    setPendingState(next);
  }, []);
  const closing = !!pending && pending.mapKey === mapKey && pending.from === storedId;
  const selectedId = closing ? null : storedId;
  const [committed, setCommitted] = useState(0);
  const commitPane = useCallback(() => {
    const p = pendingRef.current;
    if (!p) return;
    setPending(null);
    if ((useMapViewStore.getState().selectedByMap[p.mapKey] ?? null) !== p.from) return;
    select(p.mapKey, null);
    setCommitted((n) => n + 1);
  }, [select, setPending]);
  useEffect(() => {
    if (pendingRef.current && pendingRef.current.from !== storedId) setPending(null);
  }, [storedId, setPending]);
  const pickPane = useCallback(
    (id: string) => {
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
    if (canAnimate()) setPending({ mapKey, from });
    else select(mapKey, null);
  }, [mapKey, select, setPending]);

  // Another map, or none: a close that waited is applied to the map it was asked on.
  useLayoutEffect(() => {
    registerPendingClose(commitPane);
    return () => {
      commitPane();
      registerPendingClose(null);
    };
  }, [mapKey, commitPane]);
  useLayoutEffect(() => {
    if (leaving) commitPane();
  }, [leaving, commitPane]);

  return { selectedId, committed, commitPane, pickPane, closePane };
}
