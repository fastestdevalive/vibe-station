import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api as defaultApi, type ApiInstance } from "@/api";

const DEFAULT_COMPACT_TOOL_BLOCKS = false;
let currentCompactToolBlocks = DEFAULT_COMPACT_TOOL_BLOCKS;
const listeners = new Set<() => void>();

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return currentCompactToolBlocks;
}

let bootedApi: ApiInstance | null = null;
let bootUnsub: (() => void) | null = null;

/** Test-only: reset module state for test isolation. */
export function __resetCompactToolBlocksForTests(): void {
  bootUnsub?.();
  bootUnsub = null;
  bootedApi = null;
  currentCompactToolBlocks = DEFAULT_COMPACT_TOOL_BLOCKS;
  listeners.clear();
}

/**
 * Server-synced Rich Chat tool-block density preference.
 * Boot once per api, sync via settings:updated, optimistic set + revert on rejection.
 */
export function useCompactToolBlocks(api: ApiInstance = defaultApi): [boolean, (next: boolean) => void] {
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (bootedApi === api) return;
    bootUnsub?.();
    bootedApi = api;

    void (async () => {
      try {
        const settings = await api.getSettings();
        if (settings.compactToolBlocks !== undefined) {
          currentCompactToolBlocks = settings.compactToolBlocks;
          emitChange();
        }
      } catch {
        // Server unreachable — keep fallback/optimistic value
      }
    })();

    bootUnsub = api.on("settings:updated", (ev) => {
      if (ev.type === "settings:updated" && ev.compactToolBlocks !== undefined) {
        currentCompactToolBlocks = ev.compactToolBlocks;
        emitChange();
      }
    });
  }, [api]);

  const setCompactToolBlocks = useCallback(
    (next: boolean) => {
      const prev = currentCompactToolBlocks;
      currentCompactToolBlocks = next;
      emitChange();
      void api.updateSettings({ compactToolBlocks: next }).catch(() => {
        currentCompactToolBlocks = prev;
        emitChange();
      });
    },
    [api],
  );

  return [value, setCompactToolBlocks];
}