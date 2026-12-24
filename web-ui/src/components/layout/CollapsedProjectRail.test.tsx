import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { Project, Session, SessionState, Space, Vibe, Worktree } from "@/api/types";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { CollapsedProjectRail } from "./CollapsedProjectRail";

const project = { id: "p1", name: "Proj One", path: "/tmp/p1" } as unknown as Project;
const worktree = { id: "w1", projectId: "p1", branch: "feat", name: "feat" } as unknown as Worktree;

function agent(id: string, state: SessionState, overrides: Partial<Session> = {}): Session {
  return {
    id,
    worktreeId: "w1",
    projectId: "p1",
    modeId: null,
    type: "agent",
    isMain: false,
    state,
    lifecycleState: state,
    tmuxName: id,
    createdAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function renderRail(sessions: Session[]) {
  return render(
    <MemoryRouter>
      <CollapsedProjectRail
        projects={[project]}
        pinnedItems={[]}
        workspaces={[]}
        worktreeMap={{ p1: [worktree] }}
        directSessionMap={{}}
        sessionMap={{ w1: sessions }}
        sessionStates={{}}
        activeProjectId={null}
        projectById={{ p1: project }}
        onSelectProject={() => {}}
        onSelectWorktree={() => {}}
        onNewSession={() => {}}
      />
    </MemoryRouter>,
  );
}

describe("CollapsedProjectRail — superseded sessions", () => {
  const sessions = [
    agent("old", "working", { supersededBy: "new" }),
    agent("new", "idle", { isMain: true }),
  ];

  it("project tile dot ignores a superseded working row", () => {
    renderRail(sessions);
    const tile = screen.getByRole("button", { name: /Proj One/i });
    // Idle draws no badge at all.
    expect(within(tile).queryByLabelText(/^status:/)).toBeNull();
  });

  it("flyout worktree row ignores a superseded working row", async () => {
    const user = userEvent.setup();
    renderRail(sessions);
    await user.click(screen.getByRole("button", { name: /Proj One/i }));
    const row = (await screen.findAllByRole("menuitem")).find((el) => /feat/.test(el.textContent ?? ""))!;
    // Idle draws no badge, and the superseded working row adds none.
    expect(within(row).queryByLabelText(/^status:/)).toBeNull();
  });
});

describe("CollapsedProjectRail — Pinned flyout actions", () => {
  it("gives each pinned worktree and agent row its own action trigger", async () => {
    const user = userEvent.setup();
    const pinnedAgent = agent("a1", "idle", { name: "Pinned Agent", pinnedAt: "2026-01-01T00:00:00Z" });
    const pinnedWt = { ...worktree, pinnedAt: "2026-01-01T00:00:00Z" };
    const onSessionMenu = vi.fn();
    const onWorktreeMenu = vi.fn();

    render(
      <MemoryRouter>
        <CollapsedProjectRail
          projects={[project]}
          pinnedItems={[
            { id: pinnedWt.id, kind: "worktree", data: pinnedWt },
            { id: pinnedAgent.id, kind: "session", data: pinnedAgent },
          ]}
          workspaces={[]}
          worktreeMap={{ p1: [pinnedWt] }}
          directSessionMap={{}}
          sessionMap={{ w1: [pinnedAgent] }}
          sessionStates={{}}
          activeProjectId={null}
          projectById={{ p1: project }}
          onSelectProject={() => {}}
          onSelectWorktree={() => {}}
          onNewSession={() => {}}
          onSessionMenu={onSessionMenu}
          onWorktreeMenu={onWorktreeMenu}
        />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole("button", { name: "Pinned" }));

    const wtBtn = await screen.findByRole("button", { name: "Worktree actions for feat" });
    const sessBtn = await screen.findByRole("button", { name: "Session actions for Pinned Agent" });

    await user.click(wtBtn);
    expect(onWorktreeMenu).toHaveBeenCalledTimes(1);
    expect(onWorktreeMenu.mock.calls[0]?.[0].id).toBe(pinnedWt.id);
    expect(onSessionMenu).not.toHaveBeenCalled();

    await user.click(sessBtn);
    expect(onSessionMenu).toHaveBeenCalledTimes(1);
    expect(onSessionMenu.mock.calls[0]?.[0].id).toBe(pinnedAgent.id);
  });
});

describe("CollapsedProjectRail — Escape handling", () => {
  it("closes the flyout on Escape when no other menu is open, and keeps it open when a context menu is open", async () => {
    const user = userEvent.setup();
    renderRail([agent("a1", "idle", { isMain: true })]);

    await user.click(screen.getByRole("button", { name: /Proj One/i }));
    expect(screen.getByRole("menu")).toBeTruthy();

    const extraMenu = document.createElement("div");
    extraMenu.setAttribute("role", "menu");
    document.body.appendChild(extraMenu);
    try {
      await user.keyboard("{Escape}");
      expect(screen.getAllByRole("menu").length).toBe(2);
    } finally {
      extraMenu.remove();
    }

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("CollapsedProjectRail — Space and Vibe selection", () => {
  const space: Space = {
    id: "sp-1",
    name: "Design",
    icon: "layers",
    members: [],
    rev: 1,
    needsYou: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const vibe = {
    id: "v-1",
    name: "Nova",
    dir: "/tmp/nova",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as Vibe;

  it("calls onSelectSpace and onSelectVibe when collapsed is false", async () => {
    const user = userEvent.setup();
    useSpacesStore.setState({ spaces: [space] });
    useVibesStore.setState({ vibes: [vibe] });
    const onSelectSpace = vi.fn();
    const onSelectVibe = vi.fn();
    try {
      render(
        <MemoryRouter>
          <CollapsedProjectRail
            collapsed={false}
            projects={[project]}
            pinnedItems={[]}
            workspaces={[]}
            worktreeMap={{ p1: [worktree] }}
            directSessionMap={{}}
            sessionMap={{ w1: [] }}
            sessionStates={{}}
            activeProjectId={null}
            projectById={{ p1: project }}
            onSelectProject={() => {}}
            onSelectWorktree={() => {}}
            onSelectSpace={onSelectSpace}
            onSelectVibe={onSelectVibe}
            onNewSession={() => {}}
          />
        </MemoryRouter>,
      );

      await user.click(screen.getByRole("button", { name: /Design, space/i }));
      expect(onSelectSpace).toHaveBeenCalledTimes(1);
      expect(onSelectSpace.mock.calls[0]?.[0].id).toBe("sp-1");
      expect(screen.queryByRole("menu")).toBeNull();

      await user.click(screen.getByRole("link", { name: /Nova, Vibe/i }));
      expect(onSelectVibe).toHaveBeenCalledTimes(1);
      expect(onSelectVibe.mock.calls[0]?.[0].id).toBe("v-1");
    } finally {
      useSpacesStore.setState({ spaces: [] });
      useVibesStore.setState({ vibes: [] });
    }
  });

  it("keeps flyout/navigate behavior when collapsed is true", async () => {
    const user = userEvent.setup();
    useSpacesStore.setState({ spaces: [space] });
    useVibesStore.setState({ vibes: [vibe] });
    const onSelectSpace = vi.fn();
    const onSelectVibe = vi.fn();
    try {
      render(
        <MemoryRouter>
          <CollapsedProjectRail
            collapsed
            projects={[project]}
            pinnedItems={[]}
            workspaces={[]}
            worktreeMap={{ p1: [worktree] }}
            directSessionMap={{}}
            sessionMap={{ w1: [] }}
            sessionStates={{}}
            activeProjectId={null}
            projectById={{ p1: project }}
            onSelectProject={() => {}}
            onSelectWorktree={() => {}}
            onSelectSpace={onSelectSpace}
            onSelectVibe={onSelectVibe}
            onNewSession={() => {}}
          />
        </MemoryRouter>,
      );

      await user.click(screen.getByRole("button", { name: /Design, space/i }));
      expect(onSelectSpace).not.toHaveBeenCalled();
      expect(screen.getByRole("menu")).toBeTruthy();

      await user.click(screen.getByRole("link", { name: /Nova, Vibe/i }));
      expect(onSelectVibe).not.toHaveBeenCalled();
    } finally {
      useSpacesStore.setState({ spaces: [] });
      useVibesStore.setState({ vibes: [] });
    }
  });
});
