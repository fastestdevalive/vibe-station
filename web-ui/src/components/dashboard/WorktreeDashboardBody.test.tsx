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
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready" });
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    useWorkspaceStore.setState({ sessionStates: {} });
  });

  it("holds back direct-agent cards until the layout doc says whether the filter is unchecked", () => {
    resetDashboardLayoutStore();
    seed([sess("a", { state: "idle" }), sess("d", { worktreeId: null, state: "idle", name: "Helper" })]);
    const { container } = renderBody();
    expect(titles(container)).toEqual(["feat/a"]);
    expect(screen.queryByText("Helper")).toBeNull();
    act(() => seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready" }));
    expect(screen.getByText("Helper")).toBeInTheDocument();
  });

  it("does not blame the filter for an empty list while the layout is loading", () => {
    resetDashboardLayoutStore();
    seed([sess("d", { worktreeId: null, state: "idle", name: "Helper" })], []);
    renderBody();
    expect(screen.queryByText(/hidden by the filter/)).toBeNull();
  });

  it("shows direct-agent cards when the daemon has no layout pref at all", () => {
    seedDashboardLayoutStore({ hasDoc: false, layoutStatus: "unsupported" });
    seed([sess("d", { worktreeId: null, state: "idle", name: "Helper" })]);
    renderBody();
    expect(screen.getByText("Helper")).toBeInTheDocument();
  });

  it.each(["list", "kanban"] as const)("%s: caps a group at 10 cards, newest first, until 'more' is clicked", async (view) => {
    seed(
      Array.from({ length: 12 }, (_, i) =>
        sess(`d${i}`, {
          worktreeId: null,
          state: "idle",
          name: `Agent ${i}`,
          lastActivityAt: `2026-01-01T${String(i).padStart(2, "0")}:00:00Z`,
        }),
      ),
      [],
    );
    const { container } = renderBody({ view });
    const names = () => Array.from(container.querySelectorAll(".acard__name")).map((n) => n.textContent);
    expect(names()).toEqual(Array.from({ length: 10 }, (_, i) => `Agent ${11 - i}`));
    await userEvent.click(screen.getByRole("button", { name: /more/i }));
    expect(names()).toHaveLength(12);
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
    expect(titles(container)).toEqual(["feat/a"]);
    expect(screen.getByRole("link", { name: "Helper" })).toHaveAttribute("href", "/project/p1/d");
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
    expect(counts).toEqual(["0", "1", "0", "0", "0"]);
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

  it("mixes direct agents and worktrees in one section, newest first, and groups needs-you first", () => {
    seed([
      sess("a", { worktreeId: "wt1", state: "idle", lastActivityAt: "2026-01-01T01:00:00Z" }),
      sess("d", { worktreeId: null, state: "idle", name: "Helper", lastActivityAt: "2026-01-01T05:00:00Z" }),
      sess("b", { worktreeId: "wt2", state: "idle", lastActivityAt: "2026-01-01T09:00:00Z" }),
      sess("w", { worktreeId: null, state: "working", name: "Builder" }),
      sess("n", { worktreeId: null, state: "waiting_for_human", name: "Asker" }),
    ]);
    const { container } = renderBody();
    const sections = Array.from(container.querySelectorAll("section.dashboard-section"));
    expect(sections.map((s) => s.querySelector(".dashboard-section__label")?.textContent)).toEqual(["needs you", "working", "idle"]);
    expect(Array.from(sections[2]!.querySelectorAll(".wcard__title, .acard__name")).map((a) => a.textContent)).toEqual(["feat/b", "Helper", "feat/a"]);
    expect(container.querySelector(".wcard--project")).toBeNull();
  });

  it("showDirectAgents=false hides every direct agent, never a worktree", () => {
    seed([sess("a", { state: "idle" }), sess("d", { worktreeId: null, state: "idle", name: "Helper" })]);
    const shown = renderBody();
    expect(screen.getByText("Helper")).toBeInTheDocument();
    shown.unmount();
    const { container } = renderBody({ showDirectAgents: false });
    expect(titles(container)).toEqual(["feat/a"]);
    expect(screen.queryByText("Helper")).toBeNull();
  });

  it("says the filter hid the direct agents when that left the list empty", () => {
    seed([sess("d", { worktreeId: null, state: "idle", name: "Helper" })], []);
    renderBody({ showDirectAgents: false });
    expect(screen.getByText("No worktree agents. Direct agents are hidden by the filter.")).toBeInTheDocument();
  });

  it("a direct-agent card names its project on Home and not on the project dashboard", () => {
    seed([sess("d", { worktreeId: null, state: "idle", name: "Helper" })]);
    const home = renderBody();
    expect(home.container.querySelector(".acard--direct .acard__project")?.textContent).toBe("Proj");
    home.unmount();
    const dash = renderBody({ showProject: false });
    expect(dash.container.querySelector(".acard--direct .acard__path")).toBeNull();
  });

  it("opens a direct agent's own session", async () => {
    seed([sess("d", { worktreeId: null, state: "idle", name: "Helper" })]);
    renderBody();
    await userEvent.click(screen.getByRole("link", { name: "Helper" }));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("d");
  });

  it("hidden projects' cards are excluded", () => {
    useServerStore.setState({
      projects: [project(), project({ id: "p2", name: "Secret", hidden: true })],
      worktrees: [wt("wt1", "feat/a")],
      sessions: [sess("a", { state: "idle" }), sess("h", { worktreeId: null, projectId: "p2" })],
      loaded: true,
    });
    const { container } = renderBody();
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

  it("shows no empty state while direct-only cards wait for the layout to load", () => {
    seed([sess("d", { worktreeId: null, state: "idle" })]);
    resetDashboardLayoutStore();
    const { container } = renderBody();
    expect(container.querySelector(".acard--direct")).toBeNull();
    expect(container.querySelector(".dashboard-empty")).toBeNull();
  });

  it("collapses cards with chevrons hidden while loading, expands on ready, and shows all expanded when unsupported", () => {
    seed([
      sess("a", { worktreeId: "wt1", state: "working" }),
      sess("d", { worktreeId: null, state: "idle" }),
    ]);
    // Loading (hasDoc: false) => worktree collapsed, chevron hidden; direct cards held back.
    resetDashboardLayoutStore();
    const { container, rerender } = renderBody();
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(1);
    expect(container.querySelectorAll("button.wcard__chev")).toHaveLength(0);
    expect(container.querySelectorAll(".acard--direct")).toHaveLength(0);

    // Ready with wt1 expanded => rows shown and chevron visible.
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", expandedWorktrees: ["wt1"] });
    rerender(
      <MemoryRouter>
        <WorktreeDashboardBody api={createMockApi()} view="list" showFinished={false} isMobile={false} />
      </MemoryRouter>,
    );
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(0);
    expect(container.querySelectorAll("button.wcard__chev")).toHaveLength(1);
    expect(container.querySelectorAll(".acard--direct")).toHaveLength(1);
    expect(container.querySelector(".acard--direct [aria-expanded]")).toBeNull();

    // Unsupported => expanded, no chevrons.
    resetDashboardLayoutStore();
    seedDashboardLayoutStore({ layoutStatus: "unsupported", hasDoc: false });
    rerender(
      <MemoryRouter>
        <WorktreeDashboardBody api={createMockApi()} view="list" showFinished={false} isMobile={false} />
      </MemoryRouter>,
    );
    expect(container.querySelectorAll(".wcard--collapsed")).toHaveLength(0);
    expect(container.querySelectorAll("button.wcard__chev")).toHaveLength(0);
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
