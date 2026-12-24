import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusBadge } from "./StatusBadge";

const pr = { state: "open" as const, checkedAt: "" };
const badge = (el: React.ReactElement) => render(el).container.querySelector(".bg2");

describe("StatusBadge", () => {
  it("keeps the icon wrapped and draws nothing when idle or done without a PR", () => {
    for (const status of ["idle", "done"] as const) {
      const { container } = render(
        <StatusBadge status={status} size={14} surface="card">
          <i data-testid="icon" />
        </StatusBadge>,
      );
      expect(container.querySelector(".rg > i")).not.toBeNull();
      expect(container.querySelector(".bg2")).toBeNull();
    }
  });

  it("shows the count only on tiles", () => {
    const at = (size: number) =>
      badge(
        <StatusBadge status="needs_approval" count={3} size={size} surface="rail">
          <i />
        </StatusBadge>,
      );
    expect(at(32)).toHaveTextContent("!3");
    expect(at(14)?.textContent).toBe("!");
  });

  it("names the working agents and tints the spinner by the PR", () => {
    const el = badge(
      <StatusBadge status="working" pr={pr} detail="a, b +2" size={14} surface="sidebar">
        <i />
      </StatusBadge>,
    );
    expect(el).toHaveClass("bg2--spinner", "bg2--green");
    expect(el).toHaveAttribute("aria-label", "status: working: a, b +2");
  });
});
