import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Project, Session } from "@/api/types";
import { buildWorktreeCards } from "@/lib/worktreeCards";
import { ProjectCard } from "./ProjectCard";

const project: Project = {
  id: "p1",
  name: "northstar-api",
  path: "/p",
  prefix: "N",
  isGit: true,
  createdAt: "2026-01-01T00:00:00Z",
  hidden: false,
  lspEnabled: false,
};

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

describe("ProjectCard", () => {
  it("renders folder tile, project title link, 'project' pill, 3-row cap, no chevron, no PR chip", async () => {
    const sessions = ["a", "b", "c", "d"].map((id, i) =>
      sess(id, {
        name: `Agent ${id}`,
        state: i === 0 ? "working" : i === 1 ? "waiting_for_human" : "idle",
      }),
    );
    const [card] = buildWorktreeCards({
      projects: [project],
      worktrees: [],
      sessions,
      sessionStates: {},
    });
    const onOpenProject = vi.fn();
    const onOpenAgent = vi.fn();
    const { container } = render(
      <MemoryRouter>
        <ProjectCard
          card={card!}
          api={createMockApi()}
          onOpenProject={onOpenProject}
          onOpenAgent={onOpenAgent}
        />
      </MemoryRouter>,
    );

    expect(container.firstElementChild).toHaveClass("wcard--project");
    expect(container.querySelector(".wcard__ptile")).not.toBeNull();
    expect(container.querySelector(".wcard__chev")).toBeNull();
    expect(container.querySelector(".pr-chip")).toBeNull();
    expect(container.querySelector(".dtag")?.textContent).toBe("project");
    expect(container.querySelectorAll("button.wcard__row")).toHaveLength(3);
    expect(screen.getByText("1 needs you")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("link", { name: "northstar-api" }));
    expect(onOpenProject).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "1 more agent" }));
    expect(onOpenProject).toHaveBeenCalledTimes(2);

    await userEvent.click(screen.getByRole("button", { name: /Agent a/ }));
    expect(onOpenAgent).toHaveBeenCalledTimes(1);
  });

  it("omits footer when not in Working", () => {
    const [card] = buildWorktreeCards({
      projects: [project],
      worktrees: [],
      sessions: [sess("n", { state: "waiting_for_human" })],
      sessionStates: {},
    });
    render(
      <MemoryRouter>
        <ProjectCard
          card={card!}
          api={createMockApi()}
          onOpenProject={vi.fn()}
          onOpenAgent={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/needs you/)).toBeNull();
  });

  it("renders the latest activity time in the head, none when there is no activity", () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const [card] = buildWorktreeCards({
      projects: [project],
      worktrees: [],
      sessions: [sess("t1", { state: "working", lastActivityAt: at })],
      sessionStates: {},
    });
    const { container, rerender } = render(
      <MemoryRouter>
        <ProjectCard card={card!} api={createMockApi()} onOpenProject={vi.fn()} onOpenAgent={vi.fn()} />
      </MemoryRouter>,
    );
    const time = container.querySelector(".wcard__head time.wcard__time");
    expect(time?.textContent).toBe("1m");

    rerender(
      <MemoryRouter>
        <ProjectCard
          card={{ ...card!, activityAt: null }}
          api={createMockApi()}
          onOpenProject={vi.fn()}
          onOpenAgent={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector("time")).toBeNull();
  });
});
