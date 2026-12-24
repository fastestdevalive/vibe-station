import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createMockApi } from "@/api/mock";
import type { PrStatus, Project, Session, Worktree } from "@/api/types";
import { buildWorktreeCards, type WorktreeCardModel } from "@/lib/worktreeCards";
import { AgentRow, WorktreeCard } from "./WorktreeCard";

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

function renderCard(
  card: WorktreeCardModel,
  extra: Partial<React.ComponentProps<typeof WorktreeCard>> = {},
) {
  const onOpenWorktree = vi.fn();
  const onOpenAgent = vi.fn();
  const onToggleCollapsed = vi.fn();
  const api = createMockApi();
  const utils = render(
    <MemoryRouter>
      <WorktreeCard
        card={card}
        api={api}
        onOpenWorktree={onOpenWorktree}
        onOpenAgent={onOpenAgent}
        onToggleCollapsed={onToggleCollapsed}
        {...extra}
      />
    </MemoryRouter>,
  );
  return { ...utils, onOpenWorktree, onOpenAgent, onToggleCollapsed };
}

describe("WorktreeCard", () => {
  it("ends each agent row with its relative time, with no status or activity word", () => {
    const at = new Date(Date.now() - 40 * 60_000).toISOString();
    const { container } = render(
      <ul>
        <AgentRow session={sess("a", { lastActivityAt: at })} api={createMockApi()} onClick={() => {}} />
      </ul>,
    );
    const row = container.querySelector(".wcard__row")!;
    const time = row.lastElementChild!;
    expect(time.matches("time.wcard__time")).toBe(true);
    expect(time.textContent).toBe("40m");
    expect(time.previousElementSibling).toHaveClass("wcard__label");
    expect(row).not.toHaveTextContent(/Idle/);
  });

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
    // idle draws nothing, not the PR-coloured dot
    expect(row.querySelector(".bg2")).toBeNull();
    expect(container.querySelectorAll(".pr-chip")).toHaveLength(1);
    expect(screen.getByRole("link", { name: /pull request #12/i })).toBeInTheDocument();
  });

  describe("activity band", () => {
    const tool = (detail: string) => ({ name: "Edit", detail });

    it("shows the main agent's last tool call, not a sibling's", () => {
      const { container } = renderCard(
        cardOf([
          sess("m", { isMain: true, state: "working", lastTool: tool("main.ts") }),
          sess("o", { state: "waiting_for_human", lastTool: tool("other.ts") }),
        ]),
      );
      const band = container.querySelector(".wcard > .acard__band:last-child")!;
      expect(band.querySelector(".acard__act")?.textContent).toBe("Editing main.ts");
      expect(band.querySelector(".acard__act-ring")).not.toBeNull();
    });

    it("uses the past tense and the tool glyph once the main agent stops", () => {
      const { container } = renderCard(cardOf([sess("m", { isMain: true, state: "idle", lastTool: tool("main.ts") })]));
      const act = container.querySelector(".acard__band .acard__act")!;
      expect(act.textContent).toBe("Edited main.ts");
      expect(act.querySelector(".acard__act-ring")).toBeNull();
    });

    it("is absent with no tool call and no PR, and for a terminal main agent", () => {
      const a = renderCard(cardOf([sess("m", { isMain: true })]));
      expect(a.container.querySelector(".acard__band")).toBeNull();
      a.unmount();
      const b = renderCard(cardOf([sess("m", { isMain: true, channel: "tmux", lastTool: tool("x.ts") })]));
      expect(b.container.querySelector(".acard__band")).toBeNull();
    });

    it.each([false, true])("a PR alone shows the band, chip at its right end (collapsed: %s)", (collapsed) => {
      const { container } = renderCard(cardOf([sess("m", { isMain: true, pr })]), { collapsed });
      const chips = container.querySelectorAll(".pr-chip");
      expect(chips).toHaveLength(1);
      expect(chips[0]!.parentElement).toHaveClass("acard__band");
      expect(chips[0]!.parentElement!.lastElementChild).toBe(chips[0]);
    });
  });

  it("rows show no status or activity word; it stays in the tooltip", () => {
    renderCard(
      cardOf([
        sess("w", { name: "W", state: "working", lastTool: { name: "Edit", detail: "a.ts" } }),
        sess("n", { name: "N", state: "waiting_for_human" }),
        sess("s", { name: "S", state: "not_started" }),
      ]),
    );
    expect(screen.queryByText(/Editing|Needs you|Starting/)).toBeNull();
    expect(screen.getByTitle(/^W · Editing.*a\.ts$/)).toBeInTheDocument();
    expect(screen.getByTitle("N · Needs you")).toBeInTheDocument();
    expect(screen.getByTitle("S · Starting")).toBeInTheDocument();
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

  it("a card in Working with two waiting agents says 'need you'", () => {
    renderCard(
      cardOf([
        sess("w", { state: "working" }),
        sess("n", { state: "waiting_for_human" }),
        sess("m", { state: "waiting_for_human" }),
      ]),
    );
    expect(screen.getByText("2 need you")).toBeInTheDocument();
  });

  it("a card in Working with a waiting agent shows 'N needs you'", () => {
    renderCard(cardOf([sess("w", { state: "working" }), sess("n", { state: "waiting_for_human" })]));
    expect(screen.getByText("1 needs you")).toBeInTheDocument();
  });

  it("chevron is a sibling button of the title link, toggles without navigating, and supports keyboard", async () => {
    const { onToggleCollapsed, onOpenWorktree } = renderCard(
      cardOf([sess("a", { name: "Alpha" })]),
      { collapsed: true, showChevron: true },
    );
    const link = screen.getByRole("link", { name: "feat/a" });
    const chev = screen.getByRole("button", { name: "Expand worktree feat/a" });
    expect(chev).toHaveAttribute("aria-expanded", "false");
    expect(link.contains(chev)).toBe(false);
    expect(chev.contains(link)).toBe(false);

    await userEvent.click(chev);
    expect(onToggleCollapsed).toHaveBeenCalledWith("wt1");
    expect(onOpenWorktree).not.toHaveBeenCalled();

    chev.focus();
    await userEvent.keyboard("{Enter}");
    expect(onToggleCollapsed).toHaveBeenCalledTimes(2);
  });

  it("tapping the card body opens the worktree; chevron and agent rows keep their own action", async () => {
    const { container, onOpenWorktree, onOpenAgent, onToggleCollapsed } = renderCard(
      cardOf([sess("a", { name: "Alpha" })]),
      { showChevron: true },
    );
    const root = container.querySelector(".wcard") as HTMLElement;
    await userEvent.click(container.querySelector(".wcard__path") as HTMLElement);
    expect(onOpenWorktree).toHaveBeenCalledTimes(1);
    await userEvent.click(root);
    expect(onOpenWorktree).toHaveBeenCalledTimes(2);

    // A modified click on the body is left alone (browser / title-link semantic).
    for (const mod of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
      fireEvent.click(root, { [mod]: true });
    }
    expect(onOpenWorktree).toHaveBeenCalledTimes(2);

    await userEvent.click(screen.getByRole("button", { name: /^Collapse worktree/ }));
    expect(onToggleCollapsed).toHaveBeenCalledTimes(1);
    expect(onOpenWorktree).toHaveBeenCalledTimes(2);

    await userEvent.click(screen.getByRole("button", { name: /Alpha/ }));
    expect(onOpenAgent).toHaveBeenCalledTimes(1);
    expect(onOpenWorktree).toHaveBeenCalledTimes(2);
  });

  it("draws the three-circle worktree icon (as on mobile), not the lucide branch", () => {
    const { container } = renderCard(cardOf([sess("a", { name: "Alpha" })]));
    const icon = container.querySelector(".wcard__icon svg");
    expect(icon?.querySelectorAll("circle")).toHaveLength(3);
    expect(container.querySelector(".lucide-git-branch")).toBeNull();
  });

  it.each([false, true])("head: icon + name, then status, time, chevron; no branch, no +/- (collapsed=%s)", (collapsed) => {
    const { container } = renderCard(cardOf([sess("a")]), { collapsed, showChevron: true });
    const head = container.querySelector(".wcard__head") as HTMLElement;
    const line1 = Array.from(head.querySelector(".wcard__l1")!.children).map((c) => c.classList[c.classList.length - 1]);
    expect(line1.filter((c) => c !== "wcard__time")).toEqual(["wcard__icon", "wcard__title", "wcard__chev"]);
    expect(head.querySelector(".wcard__path")?.textContent).not.toContain("/");
    expect(head.querySelector(".diff-stat-badge, [class*='diff-stat']")).toBeNull();
  });

  it("disabled chevron titles itself 'Offline' only when told the cause is offline", () => {
    const { unmount } = renderCard(cardOf([sess("a")]), {
      collapsed: true,
      showChevron: true,
      chevronDisabled: true,
    });
    expect(screen.getByRole("button", { name: "Expand worktree feat/a" })).toHaveAttribute(
      "title",
      "Expand worktree feat/a",
    );
    unmount();
    renderCard(cardOf([sess("a")]), {
      collapsed: true,
      showChevron: true,
      chevronDisabled: true,
      chevronDisabledTitle: "Offline",
    });
    expect(screen.getByRole("button", { name: "Expand worktree feat/a" })).toHaveAttribute("title", "Offline");
  });

  it("collapsed head shows line 2, 'N needs you' in Working/PR (not Needs you), and the PR chip in the band", () => {
    const { container } = renderCard(
      cardOf([sess("w", { state: "working", isMain: true, pr }), sess("n", { state: "waiting_for_human" })]),
      { collapsed: true, showChevron: true },
    );
    expect(container.firstElementChild).toHaveClass("wcard--collapsed");
    expect(container.querySelectorAll("button.wcard__row")).toHaveLength(0);
    expect(screen.getByText("1 needs you")).toBeInTheDocument();
    expect(container.querySelector(".acard__band .pr-chip")).not.toBeNull();
  });

  it("moves focus to the chevron when a focused row's card collapses", async () => {
    const card = cardOf([sess("a", { name: "Alpha" })]);
    const api = createMockApi();
    const { rerender } = render(
      <MemoryRouter>
        <WorktreeCard
          card={card}
          api={api}
          onOpenWorktree={vi.fn()}
          onOpenAgent={vi.fn()}
          collapsed={false}
          showChevron
        />
      </MemoryRouter>,
    );
    const row = screen.getByRole("button", { name: /Alpha/ });
    row.focus();
    expect(document.activeElement).toBe(row);

    rerender(
      <MemoryRouter>
        <WorktreeCard
          card={card}
          api={api}
          onOpenWorktree={vi.fn()}
          onOpenAgent={vi.fn()}
          collapsed={true}
          showChevron
        />
      </MemoryRouter>,
    );
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Expand worktree feat/a" }));
  });

  it("a done agent with a merged PR keeps the tag on the row and the PR dot on the worktree icon", () => {
    const { container } = renderCard(cardOf([sess("d", { isMain: true, state: "done", pr: { ...pr, state: "merged" } })]));
    expect(container.querySelector(".wcard__icon .bg2--done.bg2--purple")).not.toBeNull();
    const row = container.querySelector("button.wcard__row")!;
    expect(row.querySelector(".dtag--done")).not.toBeNull();
    expect(row.querySelector(".bg2")).toBeNull();
  });

  it("E4 — a row waiting on approval: red dot, shield before the time, word in the tooltip; band says Needs approval", () => {
    const { container } = renderCard(
      cardOf([sess("a", { name: "Alpha", isMain: true, state: "working", pendingApprovals: 1, channel: "tmux" })]),
    );
    const row = container.querySelector("button.wcard__row") as HTMLElement;
    expect(row.getAttribute("data-needs-approval")).toBe("true");
    expect(row.getAttribute("title")).toBe("Alpha · Needs approval");
    expect(row.querySelector(".wcard__appr")?.nextElementSibling).toHaveClass("wcard__time");
    expect(row.lastElementChild?.matches("time.wcard__time")).toBe(true);
    // Terminal main agent: no tool band normally, but an approval forces it.
    const act = container.querySelector(".wcard > .acard__band .acard__act") as HTMLElement;
    expect(act.querySelector(".acard__act-ico--approval")).not.toBeNull();
    expect(act.textContent).toBe("Needs approval");
  });
});
