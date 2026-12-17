import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { DashboardLayoutDoc } from "@/api/types";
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
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    useDashboardLayoutStore.getState().adoptLayoutDoc(null);
    const st = useDashboardLayoutStore.getState();
    expect(st.layoutStatus).toBe("unsupported");
    expect(st.layout.hasDoc).toBe(false);
    expect(st.layout.expanded.size).toBe(0);
    st.putLayout({ expandWorktrees: ["w2"] });
    expect(putSpy).not.toHaveBeenCalled();
  });

  it("drops_own_echo_and_stale_revisions", () => {
    const s = useDashboardLayoutStore.getState();
    s.adoptLayoutDoc({
      expandedWorktrees: ["wt-1"],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 5,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });

    // Own clientId echo is ignored even with higher revision.
    useDashboardLayoutStore.getState().applyLayoutEvent({
      type: "dashboard-layout:changed",
      expandedWorktrees: ["wt-2"],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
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
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 5,
      updatedAt: "2026-01-01T00:00:01.000Z",
      clientId: "other",
    });
    expect(useDashboardLayoutStore.getState().layout.revision).toBe(5);

    // Newer revision from another client applies.
    useDashboardLayoutStore.getState().applyLayoutEvent({
      type: "dashboard-layout:changed",
      expandedWorktrees: ["wt-2"],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 6,
      updatedAt: "2026-01-01T00:00:02.000Z",
      clientId: "other",
    });
    expect(useDashboardLayoutStore.getState().layout.expanded.has("wt-2")).toBe(true);
    expect(useDashboardLayoutStore.getState().layout.revision).toBe(6);
  });

  it("adopts another client's Show direct agents changes, Home and per project independently", () => {
    const doc = { expandedWorktrees: [], revision: 1, updatedAt: "2026-01-01T00:00:00.000Z", clientId: "other" };
    useDashboardLayoutStore
      .getState()
      .adoptLayoutDoc({ ...doc, hiddenDirectAgentProjects: ["p1"], hideDirectAgentsOnHome: false });
    expect([...useDashboardLayoutStore.getState().layout.hiddenDirectProjects]).toEqual(["p1"]);
    expect(useDashboardLayoutStore.getState().layout.hideDirectOnHome).toBe(false);
    useDashboardLayoutStore.getState().applyLayoutEvent({
      ...doc,
      type: "dashboard-layout:changed",
      hiddenDirectAgentProjects: ["p1"],
      hideDirectAgentsOnHome: true,
      revision: 2,
    });
    expect([...useDashboardLayoutStore.getState().layout.hiddenDirectProjects]).toEqual(["p1"]);
    expect(useDashboardLayoutStore.getState().layout.hideDirectOnHome).toBe(true);
    useDashboardLayoutStore.getState().applyLayoutEvent({
      ...doc,
      type: "dashboard-layout:changed",
      hiddenDirectAgentProjects: ["p2"],
      hideDirectAgentsOnHome: true,
      revision: 3,
    });
    expect([...useDashboardLayoutStore.getState().layout.hiddenDirectProjects]).toEqual(["p2"]);
    expect(useDashboardLayoutStore.getState().layout.hideDirectOnHome).toBe(true);
  });

  it("reads a doc from an older daemon without hideDirectAgentsOnHome as Home checked", () => {
    useDashboardLayoutStore.getState().adoptLayoutDoc({
      expandedWorktrees: [],
      hiddenDirectAgentProjects: [],
      revision: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    } as unknown as DashboardLayoutDoc);
    expect(useDashboardLayoutStore.getState().layout.hideDirectOnHome).toBe(false);
  });

  it("seed_and_reset_helpers", () => {
    seedDashboardLayoutStore({
      expandedWorktrees: ["wt-a", "wt-b"],
      hasDoc: true,
      layoutStatus: "ready",
    });
    const st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded].sort()).toEqual(["wt-a", "wt-b"]);

    resetDashboardLayoutStore();
    const after = useDashboardLayoutStore.getState();
    expect(after.layout.hasDoc).toBe(false);
    expect(after.layout.expanded.size).toBe(0);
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
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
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

  it("a refetch older than a confirmed PUT reply is ignored", async () => {
    const api = createMockApi();
    vi.spyOn(api, "putDashboardLayout").mockResolvedValue({
      expandedWorktrees: ["wt-1"],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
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
    });
    useDashboardLayoutStore.getState().putLayout({ expandWorktrees: ["wt-1"] });
    await Promise.resolve();
    await Promise.resolve();

    // A ws:open refetch issued before the PUTs resolves after them with rev 3.
    useDashboardLayoutStore.getState().adoptLayoutDoc({
      expandedWorktrees: [],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    const st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded]).toEqual(["wt-1"]);
    expect(st.layout.revision).toBe(4);
    expect(st._confirmedLayout.revision).toBe(4);
  });

  it("a refetch landing mid-PUT does not flip the optimistic toggle", async () => {
    const api = createMockApi();
    const layoutResolvers: Array<(doc: DashboardLayoutDoc) => void> = [];
    vi.spyOn(api, "putDashboardLayout").mockImplementation(
      () => new Promise<DashboardLayoutDoc>((resolve) => layoutResolvers.push(resolve)),
    );
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({
      hasDoc: true,
      layoutStatus: "ready",
      expandedWorktrees: [],
      layoutRevision: 1,
    });
    useDashboardLayoutStore.getState().putLayout({ expandWorktrees: ["wt-1"] });

    // Refetch resolves with a newer server doc that predates our PUTs.
    useDashboardLayoutStore.getState().adoptLayoutDoc({
      expandedWorktrees: ["wt-9"],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "other",
    });
    let st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded]).toEqual(["wt-1"]);
    expect(st._confirmedLayout.revision).toBe(2);

    // The PUT replies then snap the view to the server's merged doc.
    layoutResolvers[0]!({
      expandedWorktrees: ["wt-1", "wt-9"],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 3,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: getClientId(),
    });
    await Promise.resolve();
    await Promise.resolve();
    st = useDashboardLayoutStore.getState();
    expect([...st.layout.expanded].sort()).toEqual(["wt-1", "wt-9"]);
    expect(st.layout.revision).toBe(3);
  });

});
