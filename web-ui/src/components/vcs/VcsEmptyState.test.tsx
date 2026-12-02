import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VcsEmptyState } from "./VcsEmptyState";

describe("VcsEmptyState", () => {
  it("docked: points at the commit list, no keyboard hint and no button", () => {
    render(<VcsEmptyState dockHidden={false} onShowCommits={vi.fn()} />);
    expect(screen.getByText("Pick a commit")).toBeInTheDocument();
    expect(screen.getByText("Choose one from the commit list.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent).not.toMatch(/\]/);
  });

  it("has no live region (the sidebar owns announcements)", () => {
    const { container } = render(<VcsEmptyState dockHidden={false} onShowCommits={vi.fn()} />);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("dock hidden: says so and Show commits calls the setter", () => {
    const onShow = vi.fn();
    render(<VcsEmptyState dockHidden onShowCommits={onShow} />);
    expect(screen.getByText("The commit list is hidden.")).toBeInTheDocument();
    expect(document.querySelector(".vcs-empty__toward")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show commits" }));
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it("forwards its ref to the Show commits button", () => {
    const ref = { current: null as HTMLButtonElement | null };
    render(<VcsEmptyState ref={ref} dockHidden onShowCommits={vi.fn()} />);
    expect(ref.current).toBe(screen.getByRole("button", { name: "Show commits" }));
  });
});
