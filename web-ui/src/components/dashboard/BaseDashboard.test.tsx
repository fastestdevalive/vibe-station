import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Project, Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import * as projectDraft from "@/lib/projectDraft";
import { resetDashboardLayoutStore, seedDashboardLayoutStore } from "@/store/dashboardLayoutStore";
import { BaseDashboard } from "./BaseDashboard";
import { folderRows } from "./useBaseDashboardData";

const project = { id: "p1", name: "Project One", isGit: true, defaultBranch: "main" } as Project;
const worktree = { id: "wt-1", projectId: "p1", branch: "feat/x", name: "Fix login" } as Worktree;

function session(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    name: id,
    projectId: "p1",
    worktreeId: null,
    type: "agent",
    state: "idle",
    createdAt: new Date(0).toISOString(),
    ...extra,
  } as Session;
}

describe("BaseDashboard", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetDashboardLayoutStore();
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready" });
    useWorkspaceStore.setState({ sessionStates: {}, sidebarFocusProjectId: null });
    useServerStore.setState({
      projects: [project],
      worktrees: [worktree, { ...worktree, id: "wt-2", branch: "feat/y", name: "Quiet" }],
      sessions: [
        session("root agent"),
        session("folder agent", { dir: "docs" }),
        session("wt agent", {
          worktreeId: "wt-1",
          isMain: true,
          channel: "json",
          lastTool: { name: "Bash", detail: "cargo test" },
        }),
        session("draft", { state: "drafting" }),
      ],
      diffStats: {},
      loaded: true,
    });
  });

  it("project: defaults to By status Kanban grouping, excludes drafts, and New agent targets the root", async () => {
    useWorkspaceStore.setState({ sessionStates: { "wt agent": "waiting_for_human" } });
    const open = vi.spyOn(projectDraft, "openNewAgentDraft").mockResolvedValue(null);
    const { container } = render(
      <MemoryRouter>
        <BaseDashboard api={createMockApi()} base={{ kind: "project", id: "p1", dir: "" }} />
      </MemoryRouter>,
    );

    expect(screen.getByRole("radio", { name: "By status" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "By type" })).toHaveAttribute("aria-checked", "false");
    expect(container.querySelector(".bdash")).toHaveClass("bdash--wide");
    expect(container.querySelector(".dashboard-kanban--with-finished")).toBeNull();

    const needsCol = container.querySelector<HTMLElement>(".dashboard-kanban__col--needsYou");
    const idleCol = container.querySelector<HTMLElement>(".dashboard-kanban__col--idle");
    expect(needsCol).not.toBeNull();
    expect(idleCol).not.toBeNull();
    expect(within(needsCol!).getByText("Fix login")).toBeInTheDocument();
    expect(within(idleCol!).getByText("root agent")).toBeInTheDocument();
    expect(within(idleCol!).getByText("folder agent")).toBeInTheDocument();
    expect(screen.queryByText("draft")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "New agent" }));
    expect(open).toHaveBeenCalledWith(expect.anything(), { base: { kind: "project", id: "p1", dir: "" } });
  });

  it("project: switches By status to list view when container is narrower than 640px", () => {
    const spy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
    try {
      useServerStore.setState({ sessions: [], worktrees: [] });
      const { container } = render(
        <MemoryRouter>
          <BaseDashboard api={createMockApi()} base={{ kind: "project", id: "p1", dir: "" }} />
        </MemoryRouter>,
      );

      expect(container.querySelector(".bdash")).not.toHaveClass("bdash--wide");
      expect(container.querySelector(".dashboard-kanban")).toBeNull();
      expect(screen.getByText("No agents yet")).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  it("project: switches to By type with Direct agents, Worktrees, and Folders sections", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <BaseDashboard api={createMockApi()} base={{ kind: "project", id: "p1", dir: "" }} />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole("radio", { name: "By type" }));
    expect(screen.getByRole("radio", { name: "By type" })).toHaveAttribute("aria-checked", "true");
    expect(container.querySelector(".bdash")).not.toHaveClass("bdash--wide");

    const section = (label: string) => screen.getByText(label).closest<HTMLElement>(".dashboard-section")!;
    expect(within(section("Direct agents")).getByText("root agent")).toBeInTheDocument();
    expect(within(section("Direct agents")).queryByText("folder agent")).toBeNull();
    // The same cards as Home, with the main agent's last tool call.
    const card = within(section("Worktrees")).getByText("Fix login").closest<HTMLElement>(".wcard")!;
    expect(card.querySelector(".acard__band")).toHaveTextContent("cargo test");
    expect(within(screen.getByRole("region", { name: "Worktrees without agents" })).getByText("Quiet")).toBeInTheDocument();

    const subdirs = screen.getByRole("region", { name: "Folders" });
    expect(within(subdirs).getByText("/docs")).toBeInTheDocument();
  });

  it("project: finished work is hidden in both groupings until Show finished is on", async () => {
    const user = userEvent.setup();
    useWorkspaceStore.setState({ sessionStates: { "root agent": "done" } });
    render(
      <MemoryRouter>
        <BaseDashboard api={createMockApi()} base={{ kind: "project", id: "p1", dir: "" }} />
      </MemoryRouter>,
    );
    const box = screen.getByRole("checkbox", { name: "Show finished" });
    expect(box).not.toBeChecked();
    expect(screen.queryByText("root agent")).toBeNull();
    await user.click(screen.getByRole("radio", { name: "By type" }));
    expect(screen.queryByText("root agent")).toBeNull();
    expect(screen.getByText("All finished")).toBeInTheDocument();

    await user.click(box);
    expect(screen.getByText("root agent")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "By status" }));
    expect(screen.getByText("root agent")).toBeInTheDocument();
  });

  it("folder: lists only that folder's agents, and worktree root returns null", () => {
    const { unmount } = render(
      <BaseDashboard api={createMockApi()} base={{ kind: "project", id: "p1", dir: "docs" }} />,
    );
    expect(screen.getByText("folder agent")).toBeInTheDocument();
    expect(screen.queryByText("root agent")).toBeNull();
    unmount();

    useServerStore.setState({ sessions: [session("sub", { worktreeId: "wt-1", dir: "api" })] });
    const { unmount: unmountApi } = render(
      <BaseDashboard api={createMockApi()} base={{ kind: "worktree", id: "wt-1", dir: "api" }} />,
    );
    expect(screen.getByText("sub")).toBeInTheDocument();
    unmountApi();

    const { container: wtRootContainer } = render(
      <BaseDashboard api={createMockApi()} base={{ kind: "worktree", id: "wt-1", dir: "" }} />,
    );
    expect(wtRootContainer.firstChild).toBeNull();
  });

  it("folderRows leaves out hidden folders even when an agent runs there", () => {
    const hidden = { dir: "a", hiddenAt: "2026-01-01", submodule: false } as never;
    expect(folderRows([hidden], [session("x", { dir: "a" }), session("y", { dir: "b" })]).map((f) => f.dir)).toEqual(["b"]);
  });
});
