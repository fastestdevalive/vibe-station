import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VcsSidebar, type VcsSidebarProps } from "./VcsSidebar";

vi.mock("./VcsCommitList", () => ({
  VcsCommitList: () => <button type="button" className="vcs-row__btn">list-row</button>,
}));
vi.mock("./VcsCommitDetail", () => ({
  VcsCommitDetail: () => <button type="button" className="vcs-commit-detail__up">detail-up</button>,
}));

function props(over: Partial<VcsSidebarProps> = {}): VcsSidebarProps {
  return {
    level: "list",
    activeSha: "a".repeat(40),
    list: {} as VcsSidebarProps["list"],
    detail: { sha: "a".repeat(40) } as VcsSidebarProps["detail"],
    ...over,
  };
}
const stage = (c: HTMLElement) => c.querySelector(".vcs-sidebar__stage") as HTMLElement;
const levelEl = (c: HTMLElement, which: "list" | "commit") =>
  c.querySelector(`.vcs-sidebar__level--${which}`) as HTMLElement;

describe("VcsSidebar", () => {
  it("flips data-level and inert/aria-hidden in the same render; exactly one level is live", () => {
    const { container, rerender } = render(<VcsSidebar {...props({ level: "list" })} />);
    expect(stage(container).dataset.level).toBe("list");
    expect(levelEl(container, "list").hasAttribute("inert")).toBe(false);
    expect(levelEl(container, "commit").hasAttribute("inert")).toBe(true);
    expect(levelEl(container, "commit").getAttribute("aria-hidden")).toBe("true");
    rerender(<VcsSidebar {...props({ level: "commit" })} />);
    expect(stage(container).dataset.level).toBe("commit");
    expect(levelEl(container, "list").hasAttribute("inert")).toBe(true);
    expect(levelEl(container, "list").getAttribute("aria-hidden")).toBe("true");
    expect(levelEl(container, "commit").hasAttribute("inert")).toBe(false);
    expect(container.querySelectorAll(".vcs-sidebar__level:not([inert])")).toHaveLength(1);
  });

  it("keeps the list node and the commit wrapper across a level flip (no remount)", () => {
    const { container, rerender } = render(<VcsSidebar {...props({ level: "list" })} />);
    const list = levelEl(container, "list");
    const row = container.querySelector(".vcs-row__btn");
    const commitWrap = levelEl(container, "commit");
    rerender(<VcsSidebar {...props({ level: "commit" })} />);
    expect(levelEl(container, "list")).toBe(list);
    expect(container.querySelector(".vcs-row__btn")).toBe(row);
    expect(levelEl(container, "commit")).toBe(commitWrap);
  });

  it("mounts the detail only once a commit is open, but the commit wrapper is always there", () => {
    const { container, rerender } = render(
      <VcsSidebar {...props({ level: "list", activeSha: null, detail: { sha: "" } as VcsSidebarProps["detail"] })} />,
    );
    expect(levelEl(container, "commit")).toBeTruthy();
    expect(container.querySelector(".vcs-commit-detail__up")).toBeNull();
    const wrap = levelEl(container, "commit");
    rerender(<VcsSidebar {...props({ level: "commit" })} />);
    expect(levelEl(container, "commit")).toBe(wrap);
    expect(container.querySelector(".vcs-commit-detail__up")).not.toBeNull();
  });

  it("renders data-tick as parity only after the first step, and data-step", () => {
    const { container, rerender } = render(<VcsSidebar {...props({ tick: -1 })} />);
    expect(stage(container).hasAttribute("data-tick")).toBe(false);
    rerender(<VcsSidebar {...props({ tick: 0, stepDir: "older" })} />);
    expect(stage(container).dataset.tick).toBe("0");
    expect(stage(container).dataset.step).toBe("older");
    rerender(<VcsSidebar {...props({ tick: 3, stepDir: "newer" })} />);
    expect(stage(container).dataset.tick).toBe("1");
  });

  it("the live region carries the announcement text", () => {
    const { rerender } = render(<VcsSidebar {...props({ announce: "Commit 3 of 12: fix" })} />);
    expect(screen.getByRole("status").textContent).toBe("Commit 3 of 12: fix");
    rerender(<VcsSidebar {...props({ announce: "" })} />);
    expect(screen.getByRole("status").textContent).toBe("");
  });
});
