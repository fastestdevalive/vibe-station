import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Session } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import {
  _bindDashboardLayoutApi,
  resetDashboardLayoutStore,
  seedDashboardLayoutStore,
} from "@/store/dashboardLayoutStore";
import { DirectAgentsSection } from "./DirectAgentsSection";

const sess = (id: string, o: Partial<Session> = {}): Session => ({
  id,
  worktreeId: null,
  projectId: "p1",
  modeId: null,
  type: "agent",
  isMain: false,
  state: "idle",
  lifecycleState: "idle",
  tmuxName: id,
  createdAt: "2026-01-01T00:00:00Z",
  channel: "json",
  ...o,
});

beforeEach(() => {
  resetDashboardLayoutStore();
  useWorkspaceStore.setState({ sessionStates: {} });
});

describe("DirectAgentsSection", () => {
  it("returns null when there are no live direct agents (excludes drafts, terminals, archived)", () => {
    const api = createMockApi();
    const { container } = render(
      <DirectAgentsSection
        api={api}
        projectId="p1"
        sessions={[
          sess("d", { state: "drafting" }),
          sess("t", { type: "terminal", state: "working" }),
          sess("a", { archivedAt: "2026-01-02T00:00:00Z", state: "working" }),
          sess("w", { worktreeId: "wt-1", state: "working" }),
        ]}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("defaults open, keeps dot/count/'N needs you' when collapsed, and toggles global flag", async () => {
    const api = createMockApi();
    const putSpy = vi.spyOn(api, "putDashboardLayout").mockResolvedValue({
      expandedWorktrees: [],
      directAgentsOpen: false,
      revision: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      clientId: "c1",
    });
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", directAgentsOpen: true });

    const sessions = [
      sess("a", { name: "Alpha", state: "working" }),
      sess("b", { name: "Beta", state: "waiting_for_human" }),
    ];

    const { rerender } = render(
      <DirectAgentsSection api={api} projectId="p1" sessions={sessions} />,
    );
    const header = screen.getByRole("button", { name: /Direct agents/i });
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(within(header).getByText("2")).toBeInTheDocument();
    expect(within(header).getByText("1 needs you")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Alpha/ })).toBeInTheDocument();

    await userEvent.click(header);
    expect(putSpy).toHaveBeenCalledWith({ directAgentsOpen: false }, expect.any(String));
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /Alpha/ })).toBeNull();
    expect(within(header).getByText("1 needs you")).toBeInTheDocument();

    // Second project sees the same global closed state.
    rerender(<DirectAgentsSection api={api} projectId="p2" sessions={[sess("c", { projectId: "p2", name: "Gamma" })]} />);
    expect(screen.getByRole("button", { name: /Direct agents/i })).toHaveAttribute("aria-expanded", "false");
  });

  it("caps at 3 rows and expands in place; clicking a row activates the agent", async () => {
    const api = createMockApi();
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", directAgentsOpen: true });
    const setActiveSpy = vi.spyOn(useWorkspaceStore.getState(), "setActiveSession");

    const sessions = ["a", "b", "c", "d"].map((id) => sess(id, { name: `Agent ${id}` }));
    render(<DirectAgentsSection api={api} projectId="p1" sessions={sessions} />);

    expect(screen.queryByRole("button", { name: /Agent d/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "1 more agent" }));
    expect(screen.getByRole("button", { name: /Agent d/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Agent a/ }));
    expect(setActiveSpy).toHaveBeenCalledWith("a");
    setActiveSpy.mockRestore();
  });

  it("header shows the rolled-up status word in a shrinkable .dsec__word", () => {
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready" });
    render(
      <DirectAgentsSection
        api={createMockApi()}
        projectId="p1"
        sessions={[sess("a", { state: "waiting_for_human" })]}
      />,
    );
    const header = screen.getByRole("button", { name: /Direct agents/i });
    expect(header.querySelector(".dsec__word")?.textContent).toBe("Needs you");
  });

  it.each([
    ["unsupported", () => seedDashboardLayoutStore({ layoutStatus: "unsupported", hasDoc: false })],
    ["loading", () => seedDashboardLayoutStore({ layoutStatus: "loading", hasDoc: false })],
  ])("%s: open, not collapsible, no chevron/title, header stays focusable", (_n, seed) => {
    seed();
    render(<DirectAgentsSection api={createMockApi()} projectId="p1" sessions={[sess("a", { name: "Alpha" })]} />);
    const header = screen.getByRole("button", { name: /Direct agents/i });
    expect(header).not.toBeDisabled();
    expect(header).toHaveAttribute("aria-disabled", "true");
    expect(header).not.toHaveAttribute("aria-expanded");
    expect(header).not.toHaveAttribute("aria-controls");
    expect(header).not.toHaveAttribute("title");
    expect(header.querySelector(".dsec__chev")).toBeNull();
    expect(screen.getByRole("button", { name: /Alpha/ })).toBeInTheDocument();
    header.focus();
    expect(document.activeElement).toBe(header);
  });

  it("ready + offline: aria-disabled (still focusable), titled Offline, chevron kept, click is a no-op", async () => {
    const api = createMockApi();
    const putSpy = vi.spyOn(api, "putDashboardLayout");
    _bindDashboardLayoutApi(api);
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", online: false, directAgentsOpen: true });
    render(<DirectAgentsSection api={api} projectId="p1" sessions={[sess("a", { name: "Alpha" })]} />);
    const header = screen.getByRole("button", { name: /Direct agents/i });
    expect(header).not.toBeDisabled();
    expect(header).toHaveAttribute("aria-disabled", "true");
    expect(header).toHaveAttribute("title", "Offline");
    expect(header.querySelector(".dsec__chev")).not.toBeNull();
    header.focus();
    expect(document.activeElement).toBe(header);
    await userEvent.click(header);
    expect(putSpy).not.toHaveBeenCalled();
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /Alpha/ })).toBeInTheDocument();
  });

  it("ready + online + fetch error: aria-disabled but not titled Offline", () => {
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "error", online: true });
    render(<DirectAgentsSection api={createMockApi()} projectId="p1" sessions={[sess("a")]} />);
    const header = screen.getByRole("button", { name: /Direct agents/i });
    expect(header).toHaveAttribute("aria-disabled", "true");
    expect(header).toHaveAttribute("title", "Collapse direct agents");
  });

  it("header carries an aria-hidden '·' separator between caption and status", () => {
    render(<DirectAgentsSection api={createMockApi()} projectId="p1" sessions={[sess("a", { state: "working" })]} />);
    const sep = screen.getByRole("button", { name: /Direct agents/i }).querySelector(".dsec__sep");
    expect(sep?.textContent).toBe("·");
    expect(sep).toHaveAttribute("aria-hidden", "true");
  });

  it("picks 1, 2 or 3 columns from the observed section width", () => {
    let cb: ResizeObserverCallback = () => {};
    class RO {
      constructor(c: ResizeObserverCallback) {
        cb = c;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", RO);
    try {
      render(<DirectAgentsSection api={createMockApi()} projectId="p1" sessions={[sess("a", { state: "working" })]} />);
      const section = screen.getByRole("region", { name: "Direct agents" });
      const at = (width: number) =>
        act(() => cb([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver));
      at(400);
      expect(section).toHaveClass("dsec--cols1");
      expect(section).not.toHaveClass("dsec--cols2");
      at(800);
      expect(section).toHaveClass("dsec--cols2");
      expect(section).not.toHaveClass("dsec--cols1");
      at(1000);
      expect(section).not.toHaveClass("dsec--cols1");
      expect(section).not.toHaveClass("dsec--cols2");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
