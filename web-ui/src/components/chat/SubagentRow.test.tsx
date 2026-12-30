import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SubagentRow } from "./SubagentRow";
import { freezeOrder, orderChips } from "./SubagentChips";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import * as baseRoutes from "@/lib/baseRoutes";
import { createMockApi } from "@/api/mock";
import type { ApiInstance } from "@/api";
import type { Session, Worktree } from "@/api/types";

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    worktreeId: "wt-1",
    projectId: "proj-1",
    modeId: "m1",
    type: "agent",
    isMain: false,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: `tmux-${overrides.id}`,
    createdAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function seed(sessions: Session[]): void {
  useServerStore.getState().replaceAll({ projects: [], worktrees: [], sessions });
}

const chipNames = () =>
  Array.from(document.querySelectorAll('[data-variant="chip"] .chat-subagent-row__label')).map((e) => e.textContent);

beforeEach(() => {
  useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
  useWorkspaceStore.setState({ sessionStates: {}, appDialog: null });
});

describe("SubagentRow (agent bar links)", () => {
  it("renders only its middle slot without a parent or subagents", () => {
    const me = makeSession({ id: "p1" });
    seed([me]);
    render(<SubagentRow session={me} onOpen={vi.fn()}>me</SubagentRow>);
    expect(screen.getByText("me")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("orders chips needs-you, working, rest; shows three and lists all behind the overflow", async () => {
    const user = userEvent.setup();
    const me = makeSession({ id: "p1", name: "lead" });
    const kid = (id: string, state: Session["state"]) => makeSession({ id, name: id, state, parentSessionId: "p1" });
    seed([me, kid("rest", "idle"), kid("busy", "working"), kid("asks", "waiting_for_human"), kid("last", "idle")]);
    const onOpen = vi.fn();
    render(<SubagentRow session={me} onOpen={onOpen} />);
    expect(chipNames()).toEqual(["asks", "busy", "rest"]);
    await user.click(screen.getByRole("button", { name: "All 4 subagents" }));
    const menu = screen.getByRole("menu", { name: "Subagents" });
    expect(within(menu).getByText("needs you")).toBeInTheDocument();
    await user.click(within(menu).getByText("last"));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "last" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("the overflow list counts the working agents below a child", async () => {
    const user = userEvent.setup();
    const me = makeSession({ id: "p1" });
    seed([
      me,
      makeSession({ id: "c1", name: "kid", parentSessionId: "p1" }),
      makeSession({ id: "g1", parentSessionId: "c1", state: "working" }),
      makeSession({ id: "g2", parentSessionId: "g1", state: "working" }),
    ]);
    render(<SubagentRow session={me} onOpen={vi.fn()} />);
    expect(screen.getByTitle("2 working below")).toHaveTextContent("· 2 working");
    await user.click(screen.getByRole("button", { name: "All 1 subagent" }));
    expect(within(screen.getByRole("menu", { name: "Subagents" })).getByText("2 working below")).toBeInTheDocument();
  });

  it("+ opens the New subagent draft for this agent", async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(baseRoutes, "openNewSubagent").mockImplementation(() => {});
    const me = makeSession({ id: "p1" });
    seed([me, makeSession({ id: "c1", parentSessionId: "p1" })]);
    render(<SubagentRow session={me} onOpen={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "New subagent" }));
    expect(open).toHaveBeenCalledWith("p1");
    open.mockRestore();
  });

  it("the parent crumb opens the parent and can be left after a confirm", async () => {
    const user = userEvent.setup();
    const api = createMockApi() as unknown as ApiInstance;
    const delink = vi.spyOn(api, "delinkSession").mockResolvedValue({ ok: true });
    const parent = makeSession({ id: "p1", name: "lead" });
    const me = makeSession({ id: "c1", name: "kid", parentSessionId: "p1" });
    seed([parent, me]);
    const onOpen = vi.fn();
    render(<SubagentRow session={me} api={api} onOpen={onOpen} />);
    await user.click(screen.getByTitle("Back to lead. kid reports to it."));
    expect(onOpen).toHaveBeenCalledWith(parent);
    await user.click(screen.getByRole("button", { name: "Leave parent lead" }));
    await user.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(delink).toHaveBeenCalledWith("c1"));
  });

  it("says place and parent in one link, and this agent's own place only when the parent lives elsewhere", () => {
    const worktrees = [{ id: "wt-1", branch: "cart" }, { id: "wt-2", branch: "search" }] as Worktree[];
    const kid = makeSession({ id: "c1", parentSessionId: "p1" });
    const line = (parent: Session) => {
      useServerStore.getState().replaceAll({ projects: [], worktrees, sessions: [parent, kid] });
      const { container, unmount } = render(<SubagentRow session={kid} onOpen={vi.fn()}>kid</SubagentRow>);
      const text = container.textContent!.replace(/[\s◈]/g, "");
      unmount();
      return text;
    };
    expect(line(makeSession({ id: "p1", name: "lead" }))).toBe("cart/leadkid");
    expect(line(makeSession({ id: "p1", name: "lead", worktreeId: "wt-2" }))).toBe("search/leadcart/kid");
  });

  it("holds the order it had while frozen", () => {
    const [a, b, c] = ["a", "b", "c"].map((id) => makeSession({ id }));
    expect(orderChips([a!, b!], (s) => (s.id === "b" ? 0 : 2)).map((s) => s.id)).toEqual(["b", "a"]);
    expect(freezeOrder([c!, a!, b!], ["a", "b"]).map((s) => s.id)).toEqual(["a", "b", "c"]);
  });
});
