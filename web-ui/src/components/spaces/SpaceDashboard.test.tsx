import { DndContext } from "@dnd-kit/core";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { Project, Session, Space, Vibe, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useFoldersStore } from "@/store/foldersStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { SpaceDashboard } from "./SpaceDashboard";

vi.mock("@/lib/baseRoutes", () => ({
  openBase: vi.fn(),
  openBaseInNewWindow: vi.fn(),
  openSession: vi.fn(),
}));

vi.mock("@/lib/appDialogs", () => ({
  openAppDialog: vi.fn(),
}));

const api = {} as ApiInstance;

const makeSession = (overrides: Partial<Session> & { id: string }): Session =>
  ({
    type: "agent",
    state: "idle",
    projectId: "p1",
    worktreeId: "wt1",
    name: overrides.id,
    harness: "claude",
    ...overrides,
  }) as Session;

const projects: Project[] = [
  { id: "p1", name: "Alpha", path: "/alpha" } as Project,
];

const worktrees: Worktree[] = [
  { id: "wt1", projectId: "p1", name: "feat-one", branch: "feat/one", path: "/alpha/wt1" } as unknown as Worktree,
  { id: "wt2", projectId: "p1", name: "feat-pr", branch: "feat/pr", path: "/alpha/wt2" } as unknown as Worktree,
];

const vibes: Vibe[] = [
  { id: "v1", name: "Design Chat" } as Vibe,
];

const baseSessions: Session[] = [
  makeSession({ id: "s-need", name: "Need Agent", state: "waiting_for_human", worktreeId: "wt1" }),
  makeSession({ id: "s-work", name: "Work Agent", state: "working", worktreeId: "wt1" }),
  makeSession({
    id: "s-pr",
    name: "PR Agent",
    state: "idle",
    worktreeId: "wt2",
    isMain: true,
    pr: { state: "open", prBranch: "feat/pr", number: 42, url: "https://example.com/42" } as Session["pr"],
  }),
  makeSession({ id: "s-idle", name: "Idle Agent", state: "idle", worktreeId: "wt1" }),
  makeSession({ id: "s-done", name: "Done Agent", state: "done", worktreeId: "wt1" }),
  makeSession({ id: "s-vibe", name: "Vibe Chat", state: "idle", worktreeId: undefined, vibeId: "v1" }),
];

const fullSpace: Space = {
  id: "sp1",
  name: "Ship",
  rev: 1,
  members: baseSessions.map((s, i) => ({
    id: `m-${s.id}`,
    kind: "session" as const,
    sessionId: s.id,
    position: i + 1,
    addedAt: "",
  })),
} as unknown as Space;

function renderDashboard(spaceId = "sp1") {
  return render(
    <DndContext>
      <SpaceDashboard api={api} spaceId={spaceId} />
    </DndContext>,
  );
}

describe("SpaceDashboard", () => {
  beforeEach(() => {
    useServerStore.setState({ projects, worktrees, sessions: baseSessions });
    localStorage.clear();
    useWorkspaceStore.setState({ sessionStates: {} });
    useVibesStore.setState({ vibes });
    useFoldersStore.setState({ byBase: {} });
    useSpacesStore.setState({ spaces: [fullSpace], loaded: true });
  });

  it("defaults to By status, omits redundant headings/badges, and groups members by bucket order", () => {
    renderDashboard();

    expect(screen.getByRole("radio", { name: "By status" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "By projects" })).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: /Collapse all|Expand all/i })).not.toBeInTheDocument();

    expect(screen.queryByRole("heading", { name: "Needs you" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Members, by where they live" })).not.toBeInTheDocument();

    // Finished is off until asked for, as on the project dashboard.
    const columns = () =>
      [...document.querySelectorAll(".dashboard-kanban__col-header")].map((h) => h.textContent);
    expect(columns()).toEqual(["needs you1", "working1", "pr created1", "idle2"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Show finished" }));
    expect(columns()).toEqual(["needs you1", "working1", "pr created1", "idle2", "finished1"]);
    expect(screen.getByRole("button", { name: "New agent" })).toBeInTheDocument();

    expect(screen.getByText("Need Agent")).toBeInTheDocument();
    expect(screen.getByText("Vibe Chat")).toBeInTheDocument();
    expect(screen.getByText("Vibe · Design Chat")).toBeInTheDocument();
    // No per-row badge: the column already says it.
    expect(document.querySelector(".space-row__need")).toBeNull();
  });

  it("shows pinned-places hint in By status when worktree rules have no agents yet", async () => {
    const user = userEvent.setup();
    const emptyRuleSpace: Space = {
      id: "sp-rule",
      name: "Pinned",
      rev: 1,
      members: [{ id: "m-wt", kind: "worktree", baseKind: "worktree", baseId: "wt1", position: 1, addedAt: "" }],
    } as unknown as Space;
    useServerStore.setState({ sessions: [] });
    useSpacesStore.setState({ spaces: [emptyRuleSpace], loaded: true });

    renderDashboard("sp-rule");

    expect(screen.getByText("No agents in these places yet. Switch to By projects to see pinned places.")).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "By projects" }));
    expect(screen.getByText("Alpha · feat-one")).toBeInTheDocument();
    expect(screen.getByText("whole worktree")).toBeInTheDocument();
  });

  it("switches to By projects, hides header counts, and supports single-card collapse and expand", async () => {
    const user = userEvent.setup();
    renderDashboard();

    await user.click(screen.getByRole("radio", { name: "By projects" }));

    expect(screen.getByRole("radio", { name: "By projects" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/\d+ agents?$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ chats?$/)).not.toBeInTheDocument();

    const collapseVibes = screen.getByRole("button", { name: "Collapse Vibes" });
    expect(collapseVibes).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Vibe Chat")).toBeInTheDocument();
    expect(screen.getByText("Vibe Chat").closest(".space-card__body")).not.toBeNull();
    expect(screen.getByText("Need Agent").closest(".space-card__body")).not.toBeNull();

    await user.click(collapseVibes);
    expect(screen.getByRole("button", { name: "Expand Vibes" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Vibe Chat")).not.toBeInTheDocument();
    expect(screen.getByText("Need Agent")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Expand Vibes" }));
    expect(screen.getByRole("button", { name: "Collapse Vibes" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Vibe Chat")).toBeInTheDocument();
  });

  it("collapses and expands all cards with the Collapse all / Expand all button", async () => {
    const user = userEvent.setup();
    renderDashboard();

    await user.click(screen.getByRole("radio", { name: "By projects" }));

    const collapseAll = screen.getByRole("button", { name: "Collapse all" });
    await user.click(collapseAll);

    expect(screen.getByRole("button", { name: "Expand all" })).toBeInTheDocument();
    expect(screen.queryByText("Vibe Chat")).not.toBeInTheDocument();
    expect(screen.queryByText("Need Agent")).not.toBeInTheDocument();
    expect(screen.queryByText("PR Agent")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Expand all" }));

    expect(screen.getByRole("button", { name: "Collapse all" })).toBeInTheDocument();
    expect(screen.getByText("Vibe Chat")).toBeInTheDocument();
    expect(screen.getByText("Need Agent")).toBeInTheDocument();
    expect(screen.getByText("PR Agent")).toBeInTheDocument();
  });

  it("resets collapsed cards when spaceId changes", async () => {
    const user = userEvent.setup();
    const secondSpace: Space = { ...fullSpace, id: "sp2", name: "Next" } as unknown as Space;
    useSpacesStore.setState({ spaces: [fullSpace, secondSpace], loaded: true });

    const { rerender } = renderDashboard("sp1");
    await user.click(screen.getByRole("radio", { name: "By projects" }));
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByText("Vibe Chat")).not.toBeInTheDocument();

    rerender(
      <DndContext>
        <SpaceDashboard api={api} spaceId="sp2" />
      </DndContext>,
    );

    expect(within(screen.getByRole("heading", { level: 2 })).getByText("Next")).toBeInTheDocument();
    expect(screen.getByText("Vibe Chat")).toBeInTheDocument();
  });
});
