import { useEffect, useState } from "react";

const DASHBOARD_VIEW_KEY = "dashboard:view";
const DASHBOARD_SHOW_FINISHED_KEY = "dashboard:showFinished";

export function useDashboardViewState() {
  const [dashboardView, setDashboardView] = useState<"list" | "kanban">(() => {
    try {
      const v = localStorage.getItem(DASHBOARD_VIEW_KEY);
      if (v === "kanban" || v === "list") return v;
    } catch {
      /* ignore */
    }
    return "list";
  });

  useEffect(() => {
    try {
      localStorage.setItem(DASHBOARD_VIEW_KEY, dashboardView);
    } catch {
      /* ignore */
    }
  }, [dashboardView]);

  const [showFinished, setShowFinished] = useState(() => {
    try {
      return localStorage.getItem(DASHBOARD_SHOW_FINISHED_KEY) === "true";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(DASHBOARD_SHOW_FINISHED_KEY, String(showFinished));
    } catch {
      /* ignore */
    }
  }, [showFinished]);

  return {
    dashboardView,
    setDashboardView,
    showFinished,
    setShowFinished,
  };
}
