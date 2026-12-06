import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { DashboardGroupingDoc, DashboardLayoutDoc } from "@/api/types";
import { getClientId } from "@/components/draftsync/clientId";
import {
  _bindDashboardLayoutApi,
  resetDashboardLayoutStore,
  seedDashboardLayoutStore,
  useDashboardLayoutStore,
} from "./dashboardLayoutStore";

beforeEach(() => {
  localStorage.clear();
  resetDashboardLayoutStore();
});

describe("dashboardLayoutStore", () => {
  it("adoptLayoutDoc(null) after a doc resets to no-doc and putLayout sends nothing", () => {
    const api = createMockApi();
    const putSpy = vi.spyOn(api, "putDashboardLayout");
    _bindDashboardLayoutApi(api);
    useDashboardLayoutStore.getState().adoptLayoutDoc({
      expandedWorktrees: ["w1"],
      directAgentsOpen: false,
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    useDashboardLayoutStore.getState().adoptLayoutDoc(null);
    const st = useDashboardLayoutStore.getState();
    expect(st.layoutStatus).toBe("unsupported");
    expect(st.layout.hasDoc).toBe(false);
    expect(st.layout.expanded.size).toBe(0);
    expect(st.layout.directAgentsOpen).toBe(true);
    st.putLayout({ expandWorktrees: ["w2"] });
    expect(putSpy).not.toHaveBeenCalled();
  });

  it("drops_own_echo_and_stale_revisions", () => {
    const s = useDashboardLayoutStore.getState();
    s.adoptLayoutDoc({
      expandedWorktrees: ["wt-1"],
      directAgentsOpen: true,
      revision: 5,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });

    // Own clientId echo is ignored even with higher revision.
    useDashboardLayoutStore.getState().applyLayoutEvent({
      type: "dashboard-layout:changed",
      expandedWorktrees: ["wt-2"],
      directAgentsOpen: false,
      revision: 9,
      updatedAt: "2026-01-01T00:00:01.000Z",
      clientId: getClientId(),
    });
    expect(useDashboardLayoutStore.getState().layout.expanded.has("wt-1")).toBe(true);
    expect(useDashboardLayoutStore.getState().layout.expanded.has("wt-2")).toBe(false);

    // Stale revision <= 5 is ignored.
    useDashboardLayoutStore.getState().applyLayoutEvent({
      type: "dashboard-layout:changed",
      expandedWorktrees: ["wt-2"],
      directAgentsOpen: false,
      revision: 5,
      updatedAt: "2026-01-01T00:00:01.000Z",
      clientId: "other",
    });
    expect(useDashboardLayoutStore.getState().layout.revision).toBe(5);

    // Newer revision from another client applies.
    useDashboardLayoutStore.getState().applyLayoutEvent({
      type: "dashboard-layout:changed",
      expandedWorktrees: ["wt-2"],
      directAgentsOpen: false,
      revision: 6,
      updatedAt: "2026-01-01T00:00:02.000Z",
      clientId: "other",
    });
    expect(useDashboardLayoutStore.getState().layout.expanded.has("wt-2")).toBe(true);
    expect(useDashboardLayoutStore.getState().layout.directAgentsOpen).toBe(false);
    expect(useDashboardLayoutStore.getState().layout.revision).toBe(6);
  });

  it("seed_and_reset_helpers", () => {
    seedDashboardLayoutStore({
      expandedWorktrees: ["wt-a", "wt-b"],
      directAgentsOpen: false,
      hasDoc: true,
      layoutStatus: "ready",
      grouping: "agents",
      groupingStatus: "ready",
    });
    const st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded].sort()).toEqual(["wt-a", "wt-b"]);
    expect(st.layout.directAgentsOpen).toBe(false);
    expect(st.grouping.value).toBe("agents");

    resetDashboardLayoutStore();
    const after = useDashboardLayoutStore.getState();
    expect(after.layout.hasDoc).toBe(false);
    expect(after.layout.expanded.size).toBe(0);
    expect(after.layout.directAgentsOpen).toBe(true);
    expect(after.grouping.value).toBe("worktrees");
  });

  it("out-of-order layout PUT replies never roll the view back", async () => {
    const api = createMockApi();
    const resolvers: Array<(doc: DashboardLayoutDoc) => void> = [];
    vi.spyOn(api, "putDashboardLayout").mockImplementation(
      () => new Promise<DashboardLayoutDoc>((resolve) => resolvers.push(resolve)),
    );
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", expandedWorktrees: [], layoutRevision: 1 });
    const doc = (expanded: string[], revision: number): DashboardLayoutDoc => ({
      expandedWorktrees: expanded,
      directAgentsOpen: true,
      revision,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: getClientId(),
    });

    useDashboardLayoutStore.getState().putLayout({ expandWorktrees: ["wt-1"] });
    useDashboardLayoutStore.getState().putLayout({ expandWorktrees: ["wt-2"] });
    expect([...useDashboardLayoutStore.getState().layout.expanded].sort()).toEqual(["wt-1", "wt-2"]);

    // The FIRST reply lands while the second PUT is still in flight: the
    // later optimistic toggle (wt-2) must stay applied.
    resolvers[0]!(doc(["wt-1"], 2));
    await Promise.resolve();
    await Promise.resolve();
    expect([...useDashboardLayoutStore.getState().layout.expanded].sort()).toEqual(["wt-1", "wt-2"]);

    // Second reply settles everything.
    resolvers[1]!(doc(["wt-1", "wt-2"], 3));
    await Promise.resolve();
    await Promise.resolve();
    let st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded].sort()).toEqual(["wt-1", "wt-2"]);
    expect(st.layout.revision).toBe(3);

    // Replies arriving in reverse: the older (revision 4) reply after the
    // newer (revision 5) one is ignored, not adopted.
    useDashboardLayoutStore.getState().putLayout({ collapseWorktrees: ["wt-1"] });
    useDashboardLayoutStore.getState().putLayout({ collapseWorktrees: ["wt-2"] });
    resolvers[3]!(doc([], 5));
    await Promise.resolve();
    await Promise.resolve();
    expect(useDashboardLayoutStore.getState().layout.expanded.size).toBe(0);
    resolvers[2]!(doc(["wt-2"], 4));
    await Promise.resolve();
    await Promise.resolve();
    st = useDashboardLayoutStore.getState();
    expect(st.layout.expanded.size).toBe(0);
    expect(st.layout.revision).toBe(5);
  });

  it("out-of-order grouping PUT replies never roll the view back", async () => {
    const api = createMockApi();
    const resolvers: Array<(doc: DashboardGroupingDoc) => void> = [];
    vi.spyOn(api, "putDashboardGrouping").mockImplementation(
      () => new Promise<DashboardGroupingDoc>((resolve) => resolvers.push(resolve)),
    );
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({ grouping: "worktrees", groupingRevision: 1, groupingStatus: "ready" });
    const doc = (grouping: "agents" | "worktrees", revision: number): DashboardGroupingDoc => ({
      grouping,
      revision,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: getClientId(),
    });

    useDashboardLayoutStore.getState().putGrouping("agents");
    useDashboardLayoutStore.getState().putGrouping("worktrees");
    expect(useDashboardLayoutStore.getState().grouping.value).toBe("worktrees");

    // Newer reply first, then the stale one: the view stays on the newer value.
    resolvers[1]!(doc("worktrees", 3));
    await Promise.resolve();
    await Promise.resolve();
    expect(useDashboardLayoutStore.getState().grouping.value).toBe("worktrees");
    resolvers[0]!(doc("agents", 2));
    await Promise.resolve();
    await Promise.resolve();
    const st = useDashboardLayoutStore.getState();
    expect(st.grouping.value).toBe("worktrees");
    expect(st.grouping.revision).toBe(3);
  });

  it("a refetch older than a confirmed PUT reply is ignored (layout and grouping)", async () => {
    const api = createMockApi();
    vi.spyOn(api, "putDashboardLayout").mockResolvedValue({
      expandedWorktrees: ["wt-1"],
      directAgentsOpen: true,
      revision: 4,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: getClientId(),
    });
    vi.spyOn(api, "putDashboardGrouping").mockResolvedValue({
      grouping: "agents",
      revision: 4,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: getClientId(),
    });
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({
      hasDoc: true,
      layoutStatus: "ready",
      expandedWorktrees: [],
      layoutRevision: 3,
      grouping: "worktrees",
      groupingRevision: 3,
      groupingStatus: "ready",
    });
    useDashboardLayoutStore.getState().putLayout({ expandWorktrees: ["wt-1"] });
    useDashboardLayoutStore.getState().putGrouping("agents");
    await Promise.resolve();
    await Promise.resolve();

    // A ws:open refetch issued before the PUTs resolves after them with rev 3.
    useDashboardLayoutStore.getState().adoptLayoutDoc({
      expandedWorktrees: [],
      directAgentsOpen: true,
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    useDashboardLayoutStore.getState().adoptGroupingDoc({
      grouping: "worktrees",
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    const st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded]).toEqual(["wt-1"]);
    expect(st.layout.revision).toBe(4);
    expect(st._confirmedLayout.revision).toBe(4);
    expect(st.grouping.value).toBe("agents");
    expect(st.grouping.revision).toBe(4);
    expect(st._confirmedGrouping.value).toBe("agents");
  });

  it("a refetch landing mid-PUT does not flip the optimistic toggle (layout and grouping)", async () => {
    const api = createMockApi();
    const layoutResolvers: Array<(doc: DashboardLayoutDoc) => void> = [];
    const groupingResolvers: Array<(doc: DashboardGroupingDoc) => void> = [];
    vi.spyOn(api, "putDashboardLayout").mockImplementation(
      () => new Promise<DashboardLayoutDoc>((resolve) => layoutResolvers.push(resolve)),
    );
    vi.spyOn(api, "putDashboardGrouping").mockImplementation(
      () => new Promise<DashboardGroupingDoc>((resolve) => groupingResolvers.push(resolve)),
    );
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({
      hasDoc: true,
      layoutStatus: "ready",
      expandedWorktrees: [],
      layoutRevision: 1,
      grouping: "worktrees",
      groupingRevision: 1,
      groupingStatus: "ready",
    });
    useDashboardLayoutStore.getState().putLayout({ expandWorktrees: ["wt-1"] });
    useDashboardLayoutStore.getState().putGrouping("agents");

    // Refetch resolves with a newer server doc that predates our PUTs.
    useDashboardLayoutStore.getState().adoptLayoutDoc({
      expandedWorktrees: ["wt-9"],
      directAgentsOpen: true,
      revision: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    useDashboardLayoutStore.getState().adoptGroupingDoc({
      grouping: "worktrees",
      revision: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    let st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded]).toEqual(["wt-1"]);
    expect(st._confirmedLayout.revision).toBe(2);
    expect(st.grouping.value).toBe("agents");
    expect(st._confirmedGrouping.revision).toBe(2);

    // The PUT replies then snap the view to the server's merged doc.
    layoutResolvers[0]!({
      expandedWorktrees: ["wt-1", "wt-9"],
      directAgentsOpen: true,
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: getClientId(),
    });
    groupingResolvers[0]!({
      grouping: "agents",
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: getClientId(),
    });
    await Promise.resolve();
    await Promise.resolve();
    st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded].sort()).toEqual(["wt-1", "wt-9"]);
    expect(st.layout.revision).toBe(3);
    expect(st.grouping.value).toBe("agents");
    expect(st.grouping.revision).toBe(3);
  });

  it("a failed grouping PUT shows the fixed message, not the raw error", async () => {
    const api = createMockApi();
    vi.spyOn(api, "putDashboardGrouping").mockRejectedValue(new Error("raw server text"));
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({ grouping: "worktrees", groupingRevision: 1, groupingStatus: "ready" });
    useDashboardLayoutStore.getState().putGrouping("agents");
    await Promise.resolve();
    await Promise.resolve();
    const st = useDashboardLayoutStore.getState();
    expect(st.lastError).toBe("Could not save the dashboard grouping");
    expect(st.grouping.value).toBe("worktrees");
  });
});
