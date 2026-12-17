import type { DashboardLayoutPatch } from "./dashboardLayoutClient";
import type { DashboardLayoutDoc, WSEvent } from "./types";

/** Mock of the daemon's `dashboardLayout` shared pref. `supported: false`
 *  behaves like an old daemon (GET resolves `null`). */
export function createMockDashboardLayout(
  emit: (ev: WSEvent) => void,
  opts?: { supported?: boolean; knownWorktreeIds?: () => Set<string> },
) {
  const supported = opts?.supported ?? true;
  let row: DashboardLayoutDoc = {
    expandedWorktrees: [],
    hiddenDirectAgentProjects: [],
    hideDirectAgentsOnHome: false,
    revision: 0,
    updatedAt: null,
    clientId: null,
  };

  return {
    async getDashboardLayout(): Promise<DashboardLayoutDoc | null> {
      return supported ? { ...row, expandedWorktrees: [...row.expandedWorktrees] } : null;
    },

    /** Patch merge + prune; revision + 1 and a `dashboard-layout:changed` event only on a real change. */
    async putDashboardLayout(patch: DashboardLayoutPatch, clientId: string): Promise<DashboardLayoutDoc> {
      const known = opts?.knownWorktreeIds?.();
      const set = new Set(row.expandedWorktrees);
      for (const id of patch.collapseWorktrees ?? []) set.delete(id);
      for (const id of patch.expandWorktrees ?? []) {
        if (!known || known.has(id)) set.add(id);
      }
      if (known) {
        for (const id of Array.from(set)) {
          if (!known.has(id)) set.delete(id);
        }
      }
      const nextExpanded = Array.from(set).sort();
      const hiddenSet = new Set(row.hiddenDirectAgentProjects);
      for (const id of patch.showDirectAgentProjects ?? []) hiddenSet.delete(id);
      for (const id of patch.hideDirectAgentProjects ?? []) hiddenSet.add(id);
      const nextHidden = Array.from(hiddenSet).sort();
      const nextHome = patch.hideDirectAgentsOnHome ?? row.hideDirectAgentsOnHome;

      const sameExpanded =
        nextExpanded.length === row.expandedWorktrees.length &&
        nextExpanded.every((id, i) => id === row.expandedWorktrees[i]);
      const sameHidden =
        nextHidden.length === row.hiddenDirectAgentProjects.length &&
        nextHidden.every((id, i) => id === row.hiddenDirectAgentProjects[i]);
      if (sameExpanded && sameHidden && nextHome === row.hideDirectAgentsOnHome) {
        return { ...row, expandedWorktrees: [...row.expandedWorktrees] };
      }

      row = {
        expandedWorktrees: nextExpanded,
        hiddenDirectAgentProjects: nextHidden,
        hideDirectAgentsOnHome: nextHome,
        revision: row.revision + 1,
        updatedAt: new Date().toISOString(),
        clientId,
      };
      emit({
        type: "dashboard-layout:changed",
        expandedWorktrees: [...row.expandedWorktrees],
        hiddenDirectAgentProjects: [...row.hiddenDirectAgentProjects],
        hideDirectAgentsOnHome: row.hideDirectAgentsOnHome,
        revision: row.revision,
        updatedAt: row.updatedAt as string,
        clientId,
      });
      return { ...row, expandedWorktrees: [...row.expandedWorktrees] };
    },
  };
}
