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
  directAgentsOpen: boolean;
  setDirectAgentsOpen: (open: boolean) => void;
}

/** Thin selector over `dashboardLayoutStore` for worktree collapse state and
 *  the global Direct agents section flag. */
export function useDashboardLayout(): DashboardLayoutHook {
  const expanded = useDashboardLayoutStore((s) => s.layout.expanded);
  const directAgentsOpen = useDashboardLayoutStore((s) => s.layout.directAgentsOpen);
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

  const setDirectAgentsOpen = useCallback(
    (open: boolean) => {
      if (disabled) return;
      putLayout({ directAgentsOpen: open });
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
    directAgentsOpen,
    setDirectAgentsOpen,
  };
}
