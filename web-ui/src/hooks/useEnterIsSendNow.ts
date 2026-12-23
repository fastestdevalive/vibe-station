import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api as defaultApi, type ApiInstance } from "@/api";

const DEFAULT_ENTER_IS_SEND_NOW = false;
let currentEnterIsSendNow = DEFAULT_ENTER_IS_SEND_NOW;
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
  return currentEnterIsSendNow;
}

let bootedApi: ApiInstance | null = null;
let bootUnsub: (() => void) | null = null;

/** Test-only: reset module state for test isolation. */
export function __resetEnterIsSendNowForTests(): void {
  bootUnsub?.();
  bootUnsub = null;
  bootedApi = null;
  currentEnterIsSendNow = DEFAULT_ENTER_IS_SEND_NOW;
  listeners.clear();
}

/**
 * Server-synced "Enter is send now" preference.
 * Boot once per api, sync via settings:updated, optimistic set + revert on rejection.
 */
export function useEnterIsSendNow(api: ApiInstance = defaultApi): [boolean, (next: boolean) => void] {
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (bootedApi === api) return;
    bootUnsub?.();
    bootedApi = api;

    void (async () => {
      try {
        const settings = await api.getSettings();
        if (settings.enterIsSendNow !== undefined) {
          currentEnterIsSendNow = settings.enterIsSendNow;
          emitChange();
        }
      } catch {
        // Server unreachable — keep fallback/optimistic value
      }
    })();

    bootUnsub = api.on("settings:updated", (ev) => {
      if (ev.type === "settings:updated" && ev.enterIsSendNow !== undefined) {
        currentEnterIsSendNow = ev.enterIsSendNow;
        emitChange();
      }
    });
  }, [api]);

  const setEnterIsSendNow = useCallback(
    (next: boolean) => {
      const prev = currentEnterIsSendNow;
      currentEnterIsSendNow = next;
      emitChange();
      void api.updateSettings({ enterIsSendNow: next }).catch(() => {
        currentEnterIsSendNow = prev;
        emitChange();
      });
    },
    [api],
  );

  return [value, setEnterIsSendNow];
}
