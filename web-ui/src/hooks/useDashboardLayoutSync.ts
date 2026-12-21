import { useEffect } from "react";
import type { ApiInstance } from "@/api";
import type { ConnectionState } from "@/api/client";
import type { WSEvent } from "@/api/types";
import {
  DASHBOARD_PREFS_TIMEOUT_MS,
  _bindDashboardLayoutApi,
  _bufferLayoutEvent,
  _getLayoutPutsInFlight,
  useDashboardLayoutStore,
} from "@/store/dashboardLayoutStore";

type LayoutChangedEvent = Extract<WSEvent, { type: "dashboard-layout:changed" }>;

/**
 * The ONE fetch / WS reconcile / connection-state path for `dashboardLayout`.
 * Mounted once at `Workspace` (and in the gallery's `DashboardScene`), never per
 * dashboard panel.
 */
export function useDashboardLayoutSync(api: ApiInstance): void {
  useEffect(() => {
    let alive = true;
    _bindDashboardLayoutApi(api);

    let settled = false;
    const timer = setTimeout(() => {
      if (!alive || settled) return;
      useDashboardLayoutStore.getState().setLayoutFetchError();
    }, DASHBOARD_PREFS_TIMEOUT_MS);

    const fetchLayout = () => {
      api.getDashboardLayout().then(
        (doc) => {
          if (!alive) return;
          settled = true;
          clearTimeout(timer);
          useDashboardLayoutStore.getState().adoptLayoutDoc(doc);
        },
        () => {
          if (!alive) return;
          settled = true;
          clearTimeout(timer);
          useDashboardLayoutStore.getState().setLayoutFetchError();
        },
      );
    };

    fetchLayout();

    const offLayoutEvent = api.on("dashboard-layout:changed", (e) => {
      const ev = e as LayoutChangedEvent;
      if (_getLayoutPutsInFlight() > 0) _bufferLayoutEvent(ev);
      else useDashboardLayoutStore.getState().applyLayoutEvent(ev);
    });
    const offOpen = api.on("ws:open", fetchLayout);
    const offResync = api.on("ws:resync", fetchLayout);
    const offConn = api.subscribeConnection((s: ConnectionState) => {
      useDashboardLayoutStore.getState().setOnline(s === "online");
    });

    return () => {
      alive = false;
      clearTimeout(timer);
      offLayoutEvent();
      offOpen();
      offResync();
      offConn();
      _bindDashboardLayoutApi(null);
    };
  }, [api]);
}
