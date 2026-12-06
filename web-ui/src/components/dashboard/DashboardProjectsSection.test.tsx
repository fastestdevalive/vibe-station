import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDashboardLayoutStore } from "@/store/dashboardLayoutStore";
import type { Project } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { DashboardProjectsSection } from "./DashboardProjectsSection";

const project = (o: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Proj",
  path: "/p",
  prefix: "P",
  isGit: true,
  createdAt: "2026-01-01T00:00:00Z",
  hidden: false,
  lspEnabled: false,
  ...o,
});

describe("DashboardProjectsSection", () => {
  beforeEach(() => {
    resetDashboardLayoutStore();
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: true });
    useWorkspaceStore.setState({ sessionStates: {} });
  });

  it("lists visible projects once and excludes hidden ones", () => {
    useServerStore.setState({
      projects: [project(), project({ id: "p2", name: "Secret", hidden: true })],
    });
    render(
      <MemoryRouter>
        <DashboardProjectsSection />
      </MemoryRouter>,
    );
    expect(screen.getAllByText("projects")).toHaveLength(1);
    expect(screen.getByText("Proj")).toBeInTheDocument();
    expect(screen.queryByText("Secret")).toBeNull();
  });

  it("honours projectFilter and renders nothing when empty", () => {
    useServerStore.setState({ projects: [project()] });
    const { container } = render(
      <MemoryRouter>
        <DashboardProjectsSection projectFilter="other" />
      </MemoryRouter>,
    );
    expect(container.textContent).toBe("");
  });
});
