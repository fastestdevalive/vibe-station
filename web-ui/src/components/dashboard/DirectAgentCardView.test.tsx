import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DirectAgentCardView } from "./DirectAgentCardView";
import type { Session } from "@/api/types";

const at = "2026-10-20T10:00:00Z";
const agent = (o: Partial<Session> = {}): Session => ({
  id: "a1",
  worktreeId: null,
  projectId: "p1",
  modeId: null,
  type: "agent",
  isMain: false,
  state: "idle",
  lifecycleState: "idle",
  tmuxName: "a1",
  name: "Planner",
  createdAt: at,
  channel: "json",
  ...o,
});
const chip = (
  o: Partial<Session> = {},
  props: Partial<React.ComponentProps<typeof DirectAgentCardView>> = {},
) => (
  <DirectAgentCardView session={agent(o)} projectLabel="Project Zero" href="/project/p1/a1" onClick={() => {}} {...props} />
);

describe("DirectAgentCardView (direct-agent card)", () => {
  it("draws the mode's harness icon before the name", () => {
    const { container } = render(chip({}, { modeIconKey: "claude" }));
    expect(container.querySelector(".mode-icon")).not.toBeNull();
  });

  it("is an <article>: icon + name, then direct / status / time; the project is line two; no chevron", () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
    const { container } = render(chip({ lastActivityAt: twoDaysAgo }));
    const card = container.firstElementChild as HTMLElement;
    expect(card.tagName).toBe("ARTICLE");
    expect(card).toHaveClass("acard", "acard--direct");
    expect(Array.from(card.children).map((c) => c.className)).toEqual(["acard__head"]);
    const head = card.querySelector(".acard__head")!;
    expect(Array.from(head.children).map((c) => c.className)).toEqual(["acard__l1", "acard__path acard__path--direct"]);
    expect(head.querySelector(".acard__agent .mode-icon")).not.toBeNull();
    expect(Array.from(head.querySelector(".acard__trail")!.children).map((c) => c.className)).toEqual(["dtag", "acard__status", "acard__time"]);
    expect(head.querySelector("time.acard__time")?.textContent).toBe("2d");
    expect(head.querySelector(".acard__path")?.textContent).toBe("Project Zero");
    expect(card.querySelector("[aria-expanded], .pr-chip")).toBeNull();
  });

  it("drops line two when no project label is given (the project's own dashboard)", () => {
    const { container } = render(chip({}, { projectLabel: null }));
    expect(container.querySelector(".acard__path")).toBeNull();
  });

  it("puts the account initials between the direct tag and the status", () => {
    const { container } = render(chip({}, { accountMark: <span className="account-chip">WK</span> }));
    const trail = container.querySelector(".acard__trail")!;
    expect(Array.from(trail.children).map((c) => c.className)).toEqual(["dtag", "account-chip", "acard__status", "acard__time"]);
  });

  it("shows the status of the session's state", () => {
    const { container } = render(chip({ state: "waiting_for_human" }));
    const slot = container.querySelector(".acard__status") as HTMLElement;
    expect(slot.getAttribute("data-status")).toBe("waiting for human");
    expect(within(slot).getByLabelText(/^status: waiting/)).toBeInTheDocument();
  });

  it("working: band with a ring and the present-tense tool call", () => {
    const { container } = render(chip({ state: "working", lastTool: { name: "Edit", detail: "plan.md" } }));
    const act = container.querySelector(".acard__band .acard__act")!;
    expect(act.textContent).toBe("Editing plan.md");
    expect(act.querySelector(".acard__act-ring")).not.toBeNull();
    expect(act.querySelector("code")?.textContent).toBe("plan.md");
  });

  it.each(["idle", "waiting_for_human", "done"] as const)("%s: band with the tool glyph and the past-tense tool call", (state) => {
    const { container } = render(chip({ state, lastTool: { name: "Edit", detail: "plan.md" } }));
    const act = container.querySelector(".acard__band .acard__act")!;
    expect(act.textContent).toBe("Edited plan.md");
    expect(act.querySelector("svg.acard__act-ico")).not.toBeNull();
    expect(act.querySelector(".acard__act-ring")).toBeNull();
  });

  it("no band without a tool call, or for a terminal agent", () => {
    const { container, rerender } = render(chip({ state: "working" }));
    expect(container.querySelector(".acard__band")).toBeNull();
    rerender(chip({ state: "working", channel: "tmux", lastTool: { name: "Edit", detail: "a.ts" } }));
    expect(container.querySelector(".acard__band")).toBeNull();
  });

  it("never draws a PR chip, even when the session carries a PR", () => {
    const pr = { state: "open", number: 142, url: "https://github.com/acme/repo/pull/142", checkedAt: at } as const;
    const { container } = render(chip({ pr }));
    expect(container.querySelector(".pr-chip")).toBeNull();
  });

  it("name link carries the folded tooltip (the stretched ::after blocks child tooltips)", () => {
    render(chip({ state: "working", lastTool: { name: "Edit", detail: "a.ts" } }));
    const t = screen.getByRole("link", { name: "Planner" }).getAttribute("title") ?? "";
    expect(t).toContain("Planner · working — Project Zero — Editing a.ts");
    expect(t).toContain("Last activity ");
  });

  it("name is a stretched link that opens in-app on a plain click only", async () => {
    const onClick = vi.fn();
    const { container } = render(chip({}, { onClick }));
    const link = screen.getByRole("link", { name: "Planner" });
    expect(link).toHaveClass("acard__name");
    expect(link).toHaveAttribute("href", "/project/p1/a1");
    expect(container.firstElementChild?.tagName).not.toBe("A");
    fireEvent.click(link, { metaKey: true });
    fireEvent.click(link, { ctrlKey: true });
    expect(onClick).not.toHaveBeenCalled();
    await userEvent.click(link);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("json channel renders the bare icon; terminal channels get the framed icon", () => {
    const { container, rerender } = render(chip({}, { modeIconKey: "claude" }));
    expect(container.querySelector(".mode-icon--terminal")).toBeNull();
    expect(container.querySelector(".acard__agent--tty")).toBeNull();
    rerender(chip({ channel: "tmux" }, { modeIconKey: "claude" }));
    expect(container.querySelector(".mode-icon--terminal")).not.toBeNull();
    expect(container.querySelector(".acard__agent--tty")).not.toBeNull();
  });

  it("does not use lucide FolderGit2 anywhere in the card code", () => {
    for (const f of ["DirectAgentCardView.tsx", "../layout/DashboardPanel.tsx", "../layout/ProjectHomeTab.tsx"]) {
      const src = readFileSync(resolve(__dirname, f), "utf8");
      expect(src).not.toMatch(/FolderGit2/);
    }
  });
});

describe("AgentCard.css", () => {
  const css = readFileSync(resolve(__dirname, "../layout/AgentCard.css"), "utf8");
  const rule = (sel: string) => {
    const m = css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`));
    return m?.[1] ?? "";
  };

  it("path row grid shares space between project and branch and never wraps", () => {
    const r = rule(".acard__path");
    expect(r).toMatch(/grid-template-columns:\s*minmax\(0,\s*max-content\)\s+max-content\s+minmax\(10%,\s*max-content\)/);
    expect(r).toMatch(/white-space:\s*nowrap/);
  });

  it("name link is stretched over the card; band is 32px with a top border; time is right-aligned in the head", () => {
    expect(rule(".acard__name::after")).toMatch(/position:\s*absolute;[\s\S]*inset:\s*0/);
    const band = rule(".acard__band");
    expect(band).toMatch(/min-height:\s*32px/);
    expect(band).toMatch(/border-top:\s*1px solid var\(--border-default\)/);
    expect(rule(".acard__band .pr-chip")).toMatch(/z-index:\s*1/);
    expect(rule(".acard__trail")).toMatch(/margin-left:\s*auto/);
    expect(rule(".acard__time")).toMatch(/flex:\s*none/);
    expect(rule(".acard__name")).toMatch(/flex:\s*1 1 auto/);
    expect(rule(".acard__name")).toMatch(/min-width:\s*0/);
  });

  it("waiting on approval: the band shows Needs approval with the preview, on any channel, and the title says so", () => {
    const { container, rerender } = render(
      chip(
        { name: "Term Agent", state: "waiting_for_human", stateReason: "approval", channel: "tmux", lastTool: { name: "Bash", detail: "old command" } },
        { approval: { preview: "npm test" } },
      ),
    );
    const act = container.querySelector(".acard__band .acard__act") as HTMLElement;
    expect(act.querySelector(".acard__act-ico--approval")).not.toBeNull();
    expect(act.textContent).toBe("Needs approval · npm test");
    expect(act.querySelector("code")?.textContent).toBe("npm test");
    const title = screen.getByText("Term Agent").getAttribute("title") ?? "";
    expect(title).toContain("needs approval");
    expect(title).toContain("Needs approval · npm test");
    expect(title).not.toContain("old command");

    rerender(chip({ name: "Term Agent", state: "waiting_for_human", stateReason: "approval", channel: "tmux" }, { approval: { preview: null } }));
    expect(container.querySelector(".acard__band .acard__act")?.textContent).toBe("Needs approval");
  });
});
