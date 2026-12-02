import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createMockApi } from "@/api/mock";
import type { PrStatus, Project, Session, Worktree } from "@/api/types";
import { buildWorktreeCards, type WorktreeCardModel } from "@/lib/worktreeCards";
import { WorktreeCard } from "./WorktreeCard";

vi.mock("@/lib/openExternal", () => ({ openExternal: vi.fn() }));

const project: Project = {
  id: "p1",
  name: "Proj",
  path: "/p",
  prefix: "P",
  isGit: true,
  createdAt: "2026-01-01T00:00:00Z",
  hidden: false,
  lspEnabled: false,
};
const wt: Worktree = {
  id: "wt1",
  projectId: "p1",
  branch: "feat/a",
  baseBranch: "main",
  createdAt: "2026-01-01T00:00:00Z",
  pinnedAt: null,
  hiddenAt: null,
  lspEnabled: false,
};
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
const pr: PrStatus = {
  state: "open",
  number: 12,
  url: "https://example.test/pull/12",
  checkedAt: "2026-01-01T00:00:00Z",
  prBranch: "feat/a",
};

function cardOf(sessions: Session[], direct = false): WorktreeCardModel {
  const cards = buildWorktreeCards({
    projects: [project],
    worktrees: direct ? [] : [wt],
    sessions,
    sessionStates: {},
  });
  return cards[0]!;
}

function renderCard(card: WorktreeCardModel) {
  const onOpenWorktree = vi.fn();
  const onOpenAgent = vi.fn();
  const api = createMockApi();
  const utils = render(
    <MemoryRouter>
      <WorktreeCard card={card} api={api} onOpenWorktree={onOpenWorktree} onOpenAgent={onOpenAgent} />
    </MemoryRouter>,
  );
  return { ...utils, onOpenWorktree, onOpenAgent };
}

describe("WorktreeCard", () => {
  it("root is a div; title is a link and rows are buttons, none nested", () => {
    const { container } = renderCard(cardOf([sess("a", { name: "Alpha" }), sess("b", { name: "Beta" })]));
    const root = container.firstElementChild as HTMLElement;
    expect(root.tagName).toBe("DIV");
    const link = within(root).getByRole("link", { name: "feat/a" });
    expect(link).toHaveAttribute("href", "/worktree/wt1");
    const rows = root.querySelectorAll("button.wcard__row");
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.querySelector("a, button")).toBeNull();
    expect(link.closest("button")).toBeNull();
  });

  it("row dot is lifecycle only even when the card has a PR", () => {
    const { container } = renderCard(
      cardOf([sess("m", { isMain: true, state: "idle", pr })]),
    );
    const row = container.querySelector("button.wcard__row")!;
    // idle glyph, not the PR-coloured dot
    expect(row.querySelector(".status-dot")?.textContent).toBe("○");
    expect(container.querySelectorAll(".pr-chip")).toHaveLength(1);
    expect(screen.getByRole("link", { name: /pull request #12/i })).toBeInTheDocument();
  });

  it("row word: tool activity for working Rich Chat, state words otherwise", () => {
    renderCard(
      cardOf([
        sess("w", { name: "W", state: "working", lastTool: { name: "Edit", detail: "a.ts" } }),
        sess("n", { name: "N", state: "waiting_for_human" }),
        sess("s", { name: "S", state: "not_started" }),
      ]),
    );
    expect(screen.getByText(/Editing/)).toHaveTextContent(/a\.ts/);
    expect(screen.getByText("Needs you")).toBeInTheDocument();
    expect(screen.getByText("Starting")).toBeInTheDocument();
  });

  it("caps at 3 rows and offers 'N more agents' that opens the worktree", async () => {
    const agents = ["a", "b", "c", "d", "e"].map((id) => sess(id, { name: id.toUpperCase() }));
    const { container, onOpenWorktree } = renderCard(cardOf(agents));
    expect(container.querySelectorAll("button.wcard__row")).toHaveLength(3);
    await userEvent.click(screen.getByRole("button", { name: "2 more agents" }));
    expect(onOpenWorktree).toHaveBeenCalledTimes(1);
  });

  it("row click opens that agent; title click opens the worktree; modified click is left to the browser", async () => {
    const { onOpenAgent, onOpenWorktree } = renderCard(cardOf([sess("a", { name: "Alpha" })]));
    await userEvent.click(screen.getByRole("button", { name: /Alpha/ }));
    expect(onOpenAgent).toHaveBeenCalledWith(expect.objectContaining({ key: "wt:wt1" }), expect.objectContaining({ id: "a" }));
    await userEvent.click(screen.getByRole("link", { name: "feat/a" }));
    expect(onOpenWorktree).toHaveBeenCalledTimes(1);
    const link = screen.getByRole("link", { name: "feat/a" });
    link.addEventListener("click", (e) => e.preventDefault()); // keep jsdom from "navigating"
    fireEvent.click(link, { metaKey: true });
    expect(onOpenWorktree).toHaveBeenCalledTimes(1);
  });

  it("a card in Working with a waiting agent shows 'N needs you'", () => {
    renderCard(cardOf([sess("w", { state: "working" }), sess("n", { state: "waiting_for_human" })]));
    expect(screen.getByText("1 needs you")).toBeInTheDocument();
  });

  it("direct card: 'direct' label, no PR chip, links to the project session", () => {
    const { container } = renderCard(
      cardOf([sess("d", { worktreeId: null, name: "Helper", pr })], true),
    );
    expect(container.querySelector(".dtag")?.textContent).toBe("direct");
    expect(container.querySelector(".pr-chip")).toBeNull();
    expect(screen.getByRole("link", { name: "Helper" })).toHaveAttribute("href", "/project/p1/d");
  });

  it("Terminal agent rows carry the framed terminal icon class", () => {
    const { container } = renderCard(cardOf([sess("t", { channel: "tmux" })]));
    expect(container.querySelector(".wcard__agent--tty")).not.toBeNull();
  });
});
