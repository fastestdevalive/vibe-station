import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { PrStatus, Project, Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { groupNeedYou } from "./model/needYou";
import { buildMapScene, scopeForBase } from "./model/scope";
import { NeedYouMenu } from "./NeedYouMenu";
import { MapStop } from "./render/MapStop";

const now = "2026-01-01T00:00:00.000Z";
const project = { id: "p1", name: "p1", path: "/p", prefix: "p", isGit: true, defaultBranch: "main", createdAt: now } as Project;
const wt = (id: string, branch: string) => ({ id, projectId: "p1", branch, baseBranch: "main", createdAt: now }) as Worktree;
const agent = (id: string, over: Partial<Session> = {}) =>
  ({
    id,
    name: id,
    type: "agent",
    cli: "claude",
    projectId: "p1",
    worktreeId: null,
    dir: "",
    state: "waiting_for_human",
    createdAt: now,
    lastTurnEndedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    ...over,
  }) as Session;

const worktrees = [wt("wt-1", "feat/login"), wt("wt-2", "feat/quiet")];
const sessions = [
  agent("direct-one"),
  agent("in-folder", { dir: "docs" }),
  agent("asks-approval", { worktreeId: "wt-1", state: "working", pendingApprovals: 1 }),
  agent("waits", { worktreeId: "wt-1" }),
  agent("busy", { worktreeId: "wt-2", state: "working" }),
];

/** Grouped from the map's own scene, so the menu's rule and membership are the map's. */
const groups = () => {
  const data = { projects: [project], worktrees, sessions, vibes: [] };
  const scene = buildMapScene({
    ...data,
    scope: scopeForBase({ kind: "project", id: "p1", dir: "" }, worktrees),
    sessionStates: {},
    gitByProject: {},
    spaces: [],
    showMerged: false,
  });
  return groupNeedYou(scene.allAgents, data);
};

describe("the 'need you' menu", () => {
  it("lists who waits by place, and picks an agent or a worktree with the keyboard", async () => {
    useServerStore.getState().replaceAll({ projects: [project], worktrees, sessions });
    const onPickAgent = vi.fn();
    const onPickWorktree = vi.fn();
    const user = userEvent.setup();
    const view = render(<NeedYouMenu groups={groups()} onPickAgent={onPickAgent} onPickWorktree={onPickWorktree} />);
    const button = screen.getByRole("button", { name: "4 need you" });

    const open = async () => {
      await user.click(button);
      return screen.getByRole("menu", { name: "Agents that need you" });
    };
    let menu = await open();
    expect(within(menu).getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual([
      "feat/login",
      "Direct agents",
      "Direct agents · /docs",
    ]);
    const login = within(menu).getByRole("group", { name: "feat/login" });
    const words = (i: HTMLElement) =>
      [".map-need__name", ".sb-menu__hint"].map((part) => i.querySelector(part)?.textContent ?? "").join(" ").trim();
    expect(within(login).getAllByRole("menuitem").map(words)).toEqual([
      "feat/login",
      "asks-approval",
      "waits 5m", // only a finished turn says how long
    ]);

    // The first item has the focus; arrows move, Enter picks, and the button gets the focus back.
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(onPickAgent).toHaveBeenCalledWith(expect.objectContaining({ id: "waits" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(button).toHaveFocus();

    menu = await open();
    await user.keyboard("{Enter}");
    expect(onPickWorktree).toHaveBeenCalledWith("wt-1", ["asks-approval", "waits"]);

    await open();
    await act(() => new Promise((r) => setTimeout(r, 0))); // the document listeners attach after the opening click
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(button).toHaveFocus();

    // Nobody waits any more: the button goes, menu and all.
    await open();
    view.rerender(<NeedYouMenu groups={[]} onPickAgent={onPickAgent} onPickWorktree={onPickWorktree} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("an agent that needs you, on a branch with an open PR", () => {
  it("has the alert badge in the list and on its tile", async () => {
    const pr = { state: "open", number: 7, url: "u" } as PrStatus;
    const [waiting] = groups().flatMap((g) => g.agents).filter((a) => a.id === "waits");
    useServerStore.getState().replaceAll({ projects: [project], worktrees, sessions });
    render(
      <>
        <NeedYouMenu groups={groups()} onPickAgent={vi.fn()} onPickWorktree={vi.fn()} />
        <MapStop agent={waiting!} pr={pr} x={0} y={0} nw={100} selected={false} finished={false} outside={false} side={false} onSelect={vi.fn()} />
      </>,
    );
    const tile = screen.getByTestId("map-agent-waits");
    expect(tile).toHaveClass("is-need");
    expect(tile.querySelector(".bg2--alert")).not.toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "4 need you" }));
    const item = screen.getByRole("menuitem", { name: /waits/ });
    expect(item.querySelector(".bg2--alert")).not.toBeNull();
  });
});
