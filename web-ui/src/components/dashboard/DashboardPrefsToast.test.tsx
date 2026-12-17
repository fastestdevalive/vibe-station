import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { DashboardPanel } from "@/components/layout/DashboardPanel";
import { useDashboardLayoutSync } from "@/hooks/useDashboardLayoutSync";
import { useServerSync } from "@/hooks/useServerSync";
import { resetDashboardLayoutStore } from "@/store/dashboardLayoutStore";

function Harness({ api, children }: { api: ReturnType<typeof createMockApi>; children: React.ReactNode }) {
  useServerSync(api);
  useDashboardLayoutSync(api);
  return <>{children}</>;
}

beforeEach(() => {
  localStorage.clear();
  resetDashboardLayoutStore();
});

describe("DashboardPrefsToast", () => {
  it("shows a toast when a layout PUT fails in DashboardPanel and clears on dismiss", async () => {
    const api = createMockApi();
    api.putDashboardLayout = vi.fn().mockRejectedValue(new Error("save failed"));
    render(
      <MemoryRouter>
        <Harness api={api}>
          <DashboardPanel api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Expand all worktrees" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Could not save the dashboard layout"));
    await act(async () => {
      await userEvent.click(screen.getByRole("button", { name: /dismiss/i }));
    });
    expect(screen.queryByRole("status")).toBeNull();
  });
});
