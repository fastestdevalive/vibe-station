import { describe, expect, it, vi } from "vitest";
import { createMockDashboardLayout } from "./mockDashboardLayout";

describe("mockDashboardLayout", () => {
  it("merges_patches_and_emits_only_on_real_change", async () => {
    const emit = vi.fn();
    const mock = createMockDashboardLayout(emit);

    expect(await mock.getDashboardLayout()).toEqual({
      expandedWorktrees: [],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 0,
      updatedAt: null,
      clientId: null,
    });

    const d1 = await mock.putDashboardLayout({ expandWorktrees: ["wt-2", "wt-1"] }, "c1");
    expect(d1.expandedWorktrees).toEqual(["wt-1", "wt-2"]);
    expect(d1.revision).toBe(1);
    expect(emit).toHaveBeenCalledTimes(1);

    // No-op re-expand emits nothing and keeps revision 1.
    const d1b = await mock.putDashboardLayout({ expandWorktrees: ["wt-1"] }, "c2");
    expect(d1b.revision).toBe(1);
    expect(emit).toHaveBeenCalledTimes(1);

    const d2 = await mock.putDashboardLayout({ collapseWorktrees: ["wt-1"], hideDirectAgentProjects: ["p-1"] }, "c2");
    expect(d2.expandedWorktrees).toEqual(["wt-2"]);
    expect(d2.hiddenDirectAgentProjects).toEqual(["p-1"]);
    expect(d2.revision).toBe(2);
    expect(emit).toHaveBeenCalledTimes(2);

    // Home's flag is its own field: setting it leaves the project list alone.
    const d3 = await mock.putDashboardLayout({ hideDirectAgentsOnHome: true }, "c1");
    expect(d3.hideDirectAgentsOnHome).toBe(true);
    expect(d3.hiddenDirectAgentProjects).toEqual(["p-1"]);
    expect(d3.revision).toBe(3);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ hideDirectAgentsOnHome: true }));
    const d3b = await mock.putDashboardLayout({ hideDirectAgentsOnHome: true }, "c2");
    expect(d3b.revision).toBe(3);
    expect(emit).toHaveBeenCalledTimes(3);
  });

  it("unsupported_returns_null", async () => {
    const mock = createMockDashboardLayout(vi.fn(), { supported: false });
    expect(await mock.getDashboardLayout()).toBeNull();
  });
});
