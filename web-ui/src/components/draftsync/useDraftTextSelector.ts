import { useCallback, useSyncExternalStore } from "react";
import type { ApiInstance } from "@/api";
import { engineFor, onDraftEngineReady } from "./engine";

/**
 * `select` reads draft text (`readDraftText`) and reduces it to what the caller shows. The caller re-renders only
 * when that string changes, not on every keystroke in every composer.
 */
export function useDraftTextSelector(api: ApiInstance, select: () => string): string {
  const subscribe = useCallback(
    (cb: () => void) => {
      const engine = engineFor(api);
      if (engine) return engine.watch(cb);
      let off: (() => void) | undefined;
      const offReady = onDraftEngineReady(api, () => {
        off = engineFor(api)?.watch(cb);
        cb();
      });
      return () => {
        offReady();
        off?.();
      };
    },
    [api],
  );
  return useSyncExternalStore(subscribe, select);
}
