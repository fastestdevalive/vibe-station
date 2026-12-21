import { useCallback } from "react";
import { useDashboardLayoutStore, type PrefStatus } from "@/store/dashboardLayoutStore";

export interface DashboardLayoutHook {
  status: PrefStatus;
  hasDoc: boolean;
  disabled: boolean;
  /** True only when the browser is offline (drives the "Offline" tooltip). */
  offline: boolean;
  isExpanded: (worktreeId: string) => boolean;
  toggleWorktree: (id: string) => void;
  setScope: (ids: string[], expanded: boolean) => void;
  /** Project dashboards whose "Show direct agents" filter is unchecked (never read by Home). */
  hiddenDirectProjects: ReadonlySet<string>;
  toggleShowDirectAgents: (projectId: string) => void;
  /** Home's "Show direct agents" filter is unchecked (one flag for the whole Home list). */
  hideDirectOnHome: boolean;
  setShowDirectAgentsOnHome: (show: boolean) => void;
}

/** Thin selector over `dashboardLayoutStore` for worktree collapse state and the two independent
 *  "Show direct agents" filters: Home's single flag and each project dashboard's own. */
export function useDashboardLayout(): DashboardLayoutHook {
  const expanded = useDashboardLayoutStore((s) => s.layout.expanded);
  const hiddenDirectProjects = useDashboardLayoutStore((s) => s.layout.hiddenDirectProjects);
  const hideDirectOnHome = useDashboardLayoutStore((s) => s.layout.hideDirectOnHome);
  const hasDoc = useDashboardLayoutStore((s) => s.layout.hasDoc);
  const status = useDashboardLayoutStore((s) => s.layoutStatus);
  const online = useDashboardLayoutStore((s) => s.online);
  const putLayout = useDashboardLayoutStore((s) => s.putLayout);

  const disabled = !online || status === "error" || !hasDoc;

  const isExpanded = useCallback((worktreeId: string) => expanded.has(worktreeId), [expanded]);

  const toggleWorktree = useCallback(
    (id: string) => {
      if (disabled) return;
      if (expanded.has(id)) putLayout({ collapseWorktrees: [id] });
      else putLayout({ expandWorktrees: [id] });
    },
    [disabled, expanded, putLayout],
  );

  const setScope = useCallback(
    (ids: string[], expand: boolean) => {
      if (disabled || ids.length === 0) return;
      if (expand) putLayout({ expandWorktrees: ids });
      else putLayout({ collapseWorktrees: ids });
    },
    [disabled, putLayout],
  );

  const toggleShowDirectAgents = useCallback(
    (projectId: string) => {
      if (disabled) return;
      if (hiddenDirectProjects.has(projectId)) putLayout({ showDirectAgentProjects: [projectId] });
      else putLayout({ hideDirectAgentProjects: [projectId] });
    },
    [disabled, hiddenDirectProjects, putLayout],
  );

  const setShowDirectAgentsOnHome = useCallback(
    (show: boolean) => {
      if (disabled) return;
      putLayout({ hideDirectAgentsOnHome: !show });
    },
    [disabled, putLayout],
  );

  return {
    status,
    hasDoc,
    disabled,
    offline: !online,
    isExpanded,
    toggleWorktree,
    setScope,
    hiddenDirectProjects,
    toggleShowDirectAgents,
    hideDirectOnHome,
    setShowDirectAgentsOnHome,
  };
}
