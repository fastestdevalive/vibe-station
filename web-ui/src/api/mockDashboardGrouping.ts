import type { DashboardGrouping, DashboardGroupingDoc, WSEvent } from "./types";

/** Mock of the daemon's `dashboardGrouping` shared pref. `supported: false`
 *  behaves like an old daemon (GET resolves `null`). */
export function createMockDashboardGrouping(emit: (ev: WSEvent) => void, opts?: { supported?: boolean }) {
  const supported = opts?.supported ?? true;
  let row: DashboardGroupingDoc = { grouping: "worktrees", revision: 0, updatedAt: null, clientId: null };

  return {
    async getDashboardGrouping(): Promise<DashboardGroupingDoc | null> {
      return supported ? { ...row } : null;
    },

    /** Revision + 1 and a `dashboard-grouping:changed` event only on a real change. */
    async putDashboardGrouping(grouping: DashboardGrouping, clientId: string): Promise<DashboardGroupingDoc> {
      if (grouping === row.grouping) return { ...row };
      row = { grouping, revision: row.revision + 1, updatedAt: new Date().toISOString(), clientId };
      emit({
        type: "dashboard-grouping:changed",
        grouping,
        revision: row.revision,
        updatedAt: row.updatedAt as string,
        clientId,
      });
      return { ...row };
    },
  };
}
