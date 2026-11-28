import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { PrInfo } from "@/api/types";
import { VcsPrSlot, prStatusMessage } from "./VcsPrSlot";

function mockApi(pr: PrInfo | null): ApiInstance {
  return {
    getPr: vi.fn().mockResolvedValue(pr),
    on: vi.fn(() => () => {}),
  } as unknown as ApiInstance;
}

describe("prStatusMessage", () => {
  it("mentions glab for no_credentials", () => {
    const msg = prStatusMessage({
      state: "none",
      checkedAt: "2026-01-01T00:00:00.000Z",
      errorKind: "no_credentials",
    });
    expect(msg?.text).toMatch(/glab auth login/);
  });
});

describe("VcsPrSlot", () => {
  it("renders MR label for gitlab URLs", async () => {
    const api = mockApi({
      number: 7,
      url: "https://gitlab.com/acme/repo/-/merge_requests/7",
      title: "Add widget",
      state: "open",
      merged: false,
      draft: false,
    });

    render(
      <VcsPrSlot api={api} worktreeId="wt-1" scope="worktree" prStatus={null} />,
    );

    const link = await screen.findByTitle("Open MR #7 on GitLab");
    expect(link).toHaveAttribute(
      "href",
      "https://gitlab.com/acme/repo/-/merge_requests/7",
    );
    expect(screen.getByText("Add widget")).toBeInTheDocument();
  });
});