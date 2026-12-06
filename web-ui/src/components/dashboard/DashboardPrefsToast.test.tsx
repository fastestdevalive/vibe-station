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
  it("shows a toast when a grouping PUT fails in DashboardPanel and clears on dismiss", async () => {
    const api = createMockApi();
    api.putDashboardGrouping = vi.fn().mockRejectedValue(new Error("save failed"));
    render(
      <MemoryRouter>
        <Harness api={api}>
          <DashboardPanel api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("radio", { name: "Agents" })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("radio", { name: "Agents" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Could not save the dashboard grouping"));
    await act(async () => {
      await userEvent.click(screen.getByRole("button", { name: /dismiss/i }));
    });
    expect(screen.queryByRole("status")).toBeNull();
  });
});
