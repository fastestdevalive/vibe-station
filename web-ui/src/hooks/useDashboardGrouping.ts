import { useCallback } from "react";
import type { DashboardGrouping } from "@/api/types";
import {
  DASHBOARD_PREFS_TIMEOUT_MS,
  GROUPING_CACHE_KEY,
  useDashboardLayoutStore,
} from "@/store/dashboardLayoutStore";

export { GROUPING_CACHE_KEY };
export const GROUPING_FETCH_TIMEOUT_MS = DASHBOARD_PREFS_TIMEOUT_MS;

export interface DashboardGroupingState {
  grouping: DashboardGrouping;
  status: "loading" | "ready" | "unsupported";
  setGrouping: (g: DashboardGrouping) => void;
  disabled: boolean;
  offline: boolean;
}

/** Thin selector over `dashboardLayoutStore`. Syncing is owned by `useDashboardLayoutSync`. */
export function useDashboardGrouping(): DashboardGroupingState {
  const grouping = useDashboardLayoutStore((s) => s.grouping.value);
  const rawStatus = useDashboardLayoutStore((s) => s.groupingStatus);
  const online = useDashboardLayoutStore((s) => s.online);
  const putGrouping = useDashboardLayoutStore((s) => s.putGrouping);

  const setGrouping = useCallback((g: DashboardGrouping) => putGrouping(g), [putGrouping]);
  const status = rawStatus === "error" ? "ready" : rawStatus;
  const disabled = !online || rawStatus === "error";

  return { grouping, status, setGrouping, disabled, offline: !online };
}
