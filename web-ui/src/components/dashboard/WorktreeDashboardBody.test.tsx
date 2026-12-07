import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import {
  resetDashboardLayoutStore,
  seedDashboardLayoutStore,
  useDashboardLayoutStore,
} from "@/store/dashboardLayoutStore";
import { CollapseAllButtons } from "./CollapseAllButtons";
import { createMockApi } from "@/api/mock";
import type { Project, Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { WorktreeDashboardBody } from "./WorktreeDashboardBody";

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
const wt = (id: string, branch: string): Worktree => ({
  id,
  projectId: "p1",
  branch,
  baseBranch: "main",
  createdAt: "2026-01-01T00:00:00Z",
  pinnedAt: null,
  hiddenAt: null,
  lspEnabled: false,
});
const sess = (id: string, o: Partial<Session> = {}): Session => ({
  id,
  worktreeId: "wt1",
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

function seed(sessions: Session[], worktrees: Worktree[] = [wt("wt1", "feat/a"), wt("wt2", "feat/b")]) {
  useServerStore.setState({ projects: [project()], worktrees, sessions, loaded: true });
}

function renderBody(props: Partial<React.ComponentProps<typeof WorktreeDashboardBody>> = {}) {
  const api = createMockApi();
  return render(
    <MemoryRouter>
      <WorktreeDashboardBody api={api} view="list" showFinished={false} isMobile={false} {...props} />
    </MemoryRouter>,
  );
}

const titles = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLElement>(".wcard__title")).map((a) => a.textContent);

describe("WorktreeDashboardBody", () => {
  beforeEach(() => {
    resetDashboardLayoutStore();
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    useWorkspaceStore.setState({ sessionStates: {} });
  });

  it("list: one card per worktree under its bucket section; finished hidden until asked", () => {
    seed([
      sess("a", { worktreeId: "wt1", state: "working" }),
      sess("b", { worktreeId: "wt2", state: "done" }),
      sess("d", { worktreeId: null, state: "idle", name: "Helper" }),
    ]);
    const { container, rerender } = renderBody();
    const working = container.querySelector("section.dashboard-section")!;
    expect(within(working as HTMLElement).getByText("working")).toBeInTheDocument();
    expect(titles(container)).toEqual(["feat/a", "Proj"]);
    expect(screen.queryByText("finished")).toBeNull();
    expect(screen.getByText("idle")).toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <WorktreeDashboardBody api={createMockApi()} view="list" showFinished isMobile={false} />
      </MemoryRouter>,
    );
    expect(screen.getByText("finished")).toBeInTheDocument();
    expect(titles(container)).toContain("feat/b");
  });

  it("kanban: five columns with finished, per-column empty states and card counts", () => {
    seed([sess("a", { state: "working" })]);
    const { container } = renderBody({ view: "kanban", showFinished: true });
    expect(container.querySelectorAll(".dashboard-kanban__col")).toHaveLength(5);
    expect(container.querySelector(".dashboard-kanban--with-finished")).not.toBeNull();
    expect(screen.getByText("Nothing waiting on you")).toBeInTheDocument();
    expect(screen.getByText("No open or merged PRs")).toBeInTheDocument();
    const counts = Array.from(container.querySelectorAll(".dashboard-kanban__col-count")).map((c) => c.textContent);
    expect(counts).toEqual(["1", "0", "0", "0", "0"]);
  });

  it("phones always get the list layout", () => {
    seed([sess("a", { state: "working" })]);
    const { container } = renderBody({ view: "kanban", isMobile: true });
    expect(container.querySelector(".dashboard-kanban")).toBeNull();
    expect(container.querySelector("section.dashboard-section")).not.toBeNull();
  });

  it("'needs you' header reports waiters in other columns and its button scrolls to them", async () => {
    seed([
      sess("a", { worktreeId: "wt1", state: "working" }),
      sess("a2", { worktreeId: "wt1", state: "waiting_for_human" }),
      sess("b", { worktreeId: "wt2", state: "waiting_for_human" }),
    ]);
    const { container } = renderBody();
    const btn = screen.getByRole("button", { name: "1, and 1 elsewhere" });
    const target = container.querySelector<HTMLElement>('[data-needs-you-elsewhere="true"]')!;
    expect(target).not.toBeNull();
    let scrolled = false;
    target.scrollIntoView = () => {
      scrolled = true;
    };
    await userEvent.click(btn);
    expect(scrolled).toBe(true);
  });

  it("without waiters elsewhere the needs-you header is a plain label", () => {
    seed([sess("b", { worktreeId: "wt2", state: "waiting_for_human" })]);
    renderBody();
    expect(screen.getByText("needs you")).toBeInTheDocument();
    expect(screen.queryByText(/elsewhere/)).toBeNull();
  });

  it("hidden projects' cards are excluded; the projects section is DashboardPanel's, not the body's", () => {
    useServerStore.setState({
      projects: [project(), project({ id: "p2", name: "Secret", hidden: true })],
      worktrees: [wt("wt1", "feat/a")],
      sessions: [sess("a", { state: "idle" }), sess("h", { worktreeId: null, projectId: "p2" })],
      loaded: true,
    });
    const { container } = renderBody();
    expect(screen.queryByText("projects")).toBeNull();
    expect(screen.queryByText("Secret")).toBeNull();
    expect(titles(container)).toEqual(["feat/a"]);
  });

  it("separates sections with a 32px gap (CSS)", () => {
    const css = readFileSync(resolve(__dirname, "dashboard.css"), "utf8");
    const start = css.indexOf(".wbody {");
    expect(css.slice(start, css.indexOf("}", start))).toMatch(/gap:\s*var\(--space-8/);
  });

  it("empty store shows the empty message", () => {
    seed([]);
    renderBody();
    expect(screen.getByText(/No agent sessions yet/)).toBeInTheDocument();
  });

  it("freezes card order while focus is inside and re-sorts after focus leaves", () => {
    seed(
      [
        sess("a", { worktreeId: "wt1", state: "idle", lastActivityAt: "2026-01-01T01:00:00Z" }),
        sess("b", { worktreeId: "wt2", state: "idle", lastActivityAt: "2026-01-01T09:00:00Z" }),
      ],
    );
    const { container } = renderBody();
    expect(titles(container)).toEqual(["feat/b", "feat/a"]);

    const first = container.querySelector<HTMLElement>(".wcard__title")!;
    act(() => first.focus());
    expect(container.querySelector(".wbody")).toHaveAttribute("data-frozen", "true");

    // feat/a becomes far newer than feat/b (beyond the 3 min hysteresis).
    act(() => {
      useServerStore.setState({
        sessions: [
          sess("a", { worktreeId: "wt1", state: "idle", lastActivityAt: "2026-01-02T12:00:00Z" }),
          sess("b", { worktreeId: "wt2", state: "idle", lastActivityAt: "2026-01-01T09:00:00Z" }),
        ],
      });
    });
    expect(titles(container)).toEqual(["feat/b", "feat/a"]);

    act(() => {
      fireEvent.blur(first, { relatedTarget: document.body });
    });
    expect(container.querySelector(".wbody")).not.toHaveAttribute("data-frozen");
    expect(titles(container)).toEqual(["feat/a", "feat/b"]);
  });

  it("opens the worktree on title click", async () => {
    seed([sess("a", { state: "idle" })]);
    renderBody();
    await userEvent.click(screen.getByRole("link", { name: "feat/a" }));
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt1");
  });

  it("collapses cards with chevrons hidden while loading, expands on ready, and shows all expanded when unsupported", () => {
    seed([
      sess("a", { worktreeId: "wt1", state: "working" }),
      sess("d", { worktreeId: null, state: "idle" }),
    ]);
    // Loading (hasDoc: false) => worktree collapsed, chevron hidden, project card open.
    const { container, rerender } = renderBody();
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(1);
    expect(container.querySelectorAll(".wcard__chev")).toHaveLength(0);
    expect(container.querySelectorAll(".wcard--project button.wcard__row")).toHaveLength(1);

    // Ready with wt1 expanded => rows shown and chevron visible.
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", expandedWorktrees: ["wt1"] });
    rerender(
      <MemoryRouter>
        <WorktreeDashboardBody api={createMockApi()} view="list" showFinished={false} isMobile={false} />
      </MemoryRouter>,
    );
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(0);
    expect(container.querySelectorAll(".wcard__chev")).toHaveLength(1);

    // Unsupported => expanded, no chevrons.
    resetDashboardLayoutStore();
    seedDashboardLayoutStore({ layoutStatus: "unsupported", hasDoc: false });
    rerender(
      <MemoryRouter>
        <WorktreeDashboardBody api={createMockApi()} view="list" showFinished={false} isMobile={false} />
      </MemoryRouter>,
    );
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(0);
    expect(container.querySelectorAll(".wcard__chev")).toHaveLength(0);
  });

  it("a doc that becomes unsupported after loading expands cards, drops chevrons and Collapse all", () => {
    seed([sess("a", { worktreeId: "wt1", state: "working" })]);
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", expandedWorktrees: ["wt1"] });
    const { container } = renderBody();
    expect(container.querySelectorAll(".wcard__chev")).toHaveLength(1);
    act(() => {
      useDashboardLayoutStore.getState().adoptLayoutDoc(null);
    });
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(0);
    expect(container.querySelectorAll(".wcard__chev")).toHaveLength(0);
    const buttons = render(<CollapseAllButtons scopeIds={["wt1"]} />);
    expect(buttons.container.firstChild).toBeNull();
  });

  it("a failed first layout fetch shows every card expanded with no chevron", () => {
    seed([sess("a", { worktreeId: "wt1", state: "working" })]);
    seedDashboardLayoutStore({ layoutStatus: "error", hasDoc: false });
    const { container } = renderBody();
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(0);
    expect(container.querySelectorAll(".wcard__chev")).toHaveLength(0);
    expect(container.querySelectorAll(".wcard button.wcard__row")).toHaveLength(1);
  });

  it("disables chevrons when offline", () => {
    seed([sess("a", { worktreeId: "wt1", state: "working" })]);
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", online: false });
    renderBody();
    expect(screen.getByRole("button", { name: "Expand worktree feat/a" })).toBeDisabled();
  });
});
