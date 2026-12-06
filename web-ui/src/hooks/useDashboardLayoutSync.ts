import { useEffect } from "react";
import type { ApiInstance } from "@/api";
import type { ConnectionState } from "@/api/client";
import type { WSEvent } from "@/api/types";
import {
  DASHBOARD_PREFS_TIMEOUT_MS,
  _bindDashboardLayoutApi,
  _bufferGroupingEvent,
  _bufferLayoutEvent,
  _getGroupingPutsInFlight,
  _getLayoutPutsInFlight,
  useDashboardLayoutStore,
} from "@/store/dashboardLayoutStore";

type LayoutChangedEvent = Extract<WSEvent, { type: "dashboard-layout:changed" }>;
type GroupingChangedEvent = Extract<WSEvent, { type: "dashboard-grouping:changed" }>;

/**
 * The ONE fetch / WS reconcile / connection-state path for both
 * `dashboardLayout` and `dashboardGrouping`. Mounted once at `Workspace` (and
 * in the gallery's `DashboardScene`), never per dashboard panel.
 */
export function useDashboardLayoutSync(api: ApiInstance): void {
  useEffect(() => {
    let alive = true;
    _bindDashboardLayoutApi(api);

    let layoutSettled = false;
    let groupingSettled = false;

    const layoutTimer = setTimeout(() => {
      if (!alive || layoutSettled) return;
      useDashboardLayoutStore.getState().setLayoutFetchError();
    }, DASHBOARD_PREFS_TIMEOUT_MS);

    const groupingTimer = setTimeout(() => {
      if (!alive || groupingSettled) return;
      useDashboardLayoutStore.getState().setGroupingFetchError();
    }, DASHBOARD_PREFS_TIMEOUT_MS);

    const fetchLayout = () => {
      api.getDashboardLayout().then(
        (doc) => {
          if (!alive) return;
          layoutSettled = true;
          clearTimeout(layoutTimer);
          useDashboardLayoutStore.getState().adoptLayoutDoc(doc);
        },
        () => {
          if (!alive) return;
          layoutSettled = true;
          clearTimeout(layoutTimer);
          useDashboardLayoutStore.getState().setLayoutFetchError();
        },
      );
    };

    const fetchGrouping = () => {
      api.getDashboardGrouping().then(
        (doc) => {
          if (!alive) return;
          groupingSettled = true;
          clearTimeout(groupingTimer);
          useDashboardLayoutStore.getState().adoptGroupingDoc(doc);
        },
        () => {
          if (!alive) return;
          groupingSettled = true;
          clearTimeout(groupingTimer);
          useDashboardLayoutStore.getState().setGroupingFetchError();
        },
      );
    };

    fetchLayout();
    fetchGrouping();

    const offLayoutEvent = api.on("dashboard-layout:changed", (e) => {
      const ev = e as LayoutChangedEvent;
      if (_getLayoutPutsInFlight() > 0) _bufferLayoutEvent(ev);
      else useDashboardLayoutStore.getState().applyLayoutEvent(ev);
    });

    const offGroupingEvent = api.on("dashboard-grouping:changed", (e) => {
      const ev = e as GroupingChangedEvent;
      if (_getGroupingPutsInFlight() > 0) _bufferGroupingEvent(ev);
      else useDashboardLayoutStore.getState().applyGroupingEvent(ev);
    });

    const refetchAll = () => {
      fetchLayout();
      fetchGrouping();
    };
    const offOpen = api.on("ws:open", refetchAll);
    const offResync = api.on("ws:resync", refetchAll);
    const offConn = api.subscribeConnection((s: ConnectionState) => {
      useDashboardLayoutStore.getState().setOnline(s === "online");
    });

    return () => {
      alive = false;
      clearTimeout(layoutTimer);
      clearTimeout(groupingTimer);
      offLayoutEvent();
      offGroupingEvent();
      offOpen();
      offResync();
      offConn();
      _bindDashboardLayoutApi(null);
    };
  }, [api]);
}
