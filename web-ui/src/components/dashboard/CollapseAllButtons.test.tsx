import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import {
  _bindDashboardLayoutApi,
  resetDashboardLayoutStore,
  seedDashboardLayoutStore,
} from "@/store/dashboardLayoutStore";
import { CollapseAllButtons } from "./CollapseAllButtons";

beforeEach(() => {
  resetDashboardLayoutStore();
});

describe("CollapseAllButtons", () => {
  it("renders nothing when layout doc is not loaded or scopeIds is empty", () => {
    const { container } = render(<CollapseAllButtons scopeIds={["wt-1"]} />);
    expect(container.firstChild).toBeNull();

    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready" });
    const empty = render(<CollapseAllButtons scopeIds={[]} />);
    expect(empty.container.firstChild).toBeNull();
  });

  it("dims and marks aria-disabled when nothing to do, stays focusable, and sets/clears scope", async () => {
    const api = createMockApi();
    const putSpy = vi.spyOn(api, "putDashboardLayout").mockResolvedValue({
      expandedWorktrees: ["wt-1", "wt-2"],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "c1",
    });
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({
      hasDoc: true,
      layoutStatus: "ready",
      expandedWorktrees: [],
    });

    render(<CollapseAllButtons scopeIds={["wt-1", "wt-2"]} />);
    const collapseBtn = screen.getByRole("button", { name: "Collapse all worktrees" });
    const expandBtn = screen.getByRole("button", { name: "Expand all worktrees" });
    expect(collapseBtn).toHaveAttribute("aria-disabled", "true");
    expect(expandBtn).not.toHaveAttribute("aria-disabled");

    collapseBtn.focus();
    expect(document.activeElement).toBe(collapseBtn);
    await userEvent.click(collapseBtn);
    expect(putSpy).not.toHaveBeenCalled();

    await userEvent.click(expandBtn);
    expect(putSpy).toHaveBeenCalledWith({ expandWorktrees: ["wt-1", "wt-2"] }, expect.any(String));
  });

  it("titles say Offline only when offline, not on a fetch error", () => {
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "error", expandedWorktrees: ["wt-1"] });
    const { unmount } = render(<CollapseAllButtons scopeIds={["wt-1"]} />);
    expect(screen.getByRole("button", { name: "Collapse all worktrees" })).toHaveAttribute(
      "title",
      "Collapse all worktrees",
    );
    expect(screen.getByRole("button", { name: "Expand all worktrees" })).toHaveAttribute(
      "title",
      "Expand all worktrees",
    );
    unmount();
    seedDashboardLayoutStore({ layoutStatus: "ready", online: false });
    render(<CollapseAllButtons scopeIds={["wt-1"]} />);
    expect(screen.getByRole("button", { name: "Collapse all worktrees" })).toHaveAttribute("title", "Offline");
    expect(screen.getByRole("button", { name: "Expand all worktrees" })).toHaveAttribute("title", "Offline");
  });

  it("renders a single flipping button on phone", async () => {
    const api = createMockApi();
    vi.spyOn(api, "putDashboardLayout").mockResolvedValue({
      expandedWorktrees: [],
      hiddenDirectAgentProjects: [],
      hideDirectAgentsOnHome: false,
      revision: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "c1",
    });
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({
      hasDoc: true,
      layoutStatus: "ready",
      expandedWorktrees: ["wt-1"],
    });

    render(<CollapseAllButtons scopeIds={["wt-1", "wt-2"]} flip />);
    const btn = screen.getByRole("button", { name: "Collapse all worktrees" });
    await userEvent.click(btn);
    expect(screen.getByRole("button", { name: "Expand all worktrees" })).toBeInTheDocument();
  });
});
