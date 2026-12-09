import { render, screen, waitFor } from "@testing-library/react";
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
  it("uses generic forge text for no_credentials without a provider", () => {
    const msg = prStatusMessage({
      state: "none",
      checkedAt: "2026-01-01T00:00:00.000Z",
      errorKind: "no_credentials",
    });
    expect(msg?.text).toMatch(/gh auth login or glab auth login/);
  });

  it("gitlab no_credentials names glab and host tokens, not gh", () => {
    const msg = prStatusMessage({
      state: "none",
      checkedAt: "2026-01-01T00:00:00.000Z",
      errorKind: "no_credentials",
      provider: "gitlab",
    });
    expect(msg?.text).toContain("glab auth login");
    expect(msg?.text).toContain("VST_GITLAB_HOST_TOKENS");
    expect(msg?.text).not.toContain("gh auth login");
  });

  it("github no_credentials names gh", () => {
    const msg = prStatusMessage({
      state: "none",
      checkedAt: "2026-01-01T00:00:00.000Z",
      errorKind: "no_credentials",
      provider: "github",
    });
    expect(msg?.text).toContain("gh auth login");
  });

  it("uses MR for gitlab transient and PR for github transient", () => {
    const base = {
      state: "none" as const,
      checkedAt: "2026-01-01T00:00:00.000Z",
      errorKind: "transient" as const,
    };
    expect(prStatusMessage({ ...base, provider: "gitlab" })?.text).toMatch(/^MR lookup failed/);
    expect(prStatusMessage({ ...base, provider: "github" })?.text).toMatch(/^PR lookup failed/);
  });
});

describe("VcsPrSlot", () => {
  it.each(["gitlab.com", "forge.example.com"])("renders an MR label for %s", async (host) => {
    const url = `https://${host}/acme/repo/-/merge_requests/7`;
    const api = mockApi({
      number: 7,
      url: url,
      title: "Add widget",
      state: "open",
      merged: false,
      draft: false,
      author: null,
      provider: "gitlab",
    });

    render(
      <VcsPrSlot api={api} worktreeId="wt-1" scope="worktree" prStatus={null} />,
    );

    const link = await screen.findByTitle("Open MR #7 on GitLab");
    expect(link).toHaveAttribute(
      "href",
      url,
    );
    expect(screen.getByText("Add widget")).toBeInTheDocument();
  });

  it("uses the server provider when the URL would guess the other forge", async () => {
    const api = mockApi({
      number: 7,
      url: "https://github.com/acme/repo/pull/7",
      title: "Add widget",
      state: "open",
      merged: false,
      draft: false,
      author: null,
      provider: "gitlab",
    });

    render(
      <VcsPrSlot api={api} worktreeId="wt-1" scope="worktree" prStatus={null} />,
    );

    expect(await screen.findByTitle("Open MR #7 on GitLab")).toBeInTheDocument();
  });
});
describe("VcsPrSlot branch identity", () => {
  it("drops the previous branch's banner when the branch changes", async () => {
    const pr: PrInfo = {
      number: 7,
      url: "https://gitlab.com/acme/repo/-/merge_requests/7",
      title: "Add widget",
      state: "open",
      merged: false,
      draft: false,
      author: null,
      provider: "gitlab",
    };
    const api = {
      getPr: vi.fn().mockResolvedValueOnce(pr).mockResolvedValue(null),
      on: vi.fn(() => () => {}),
    } as unknown as ApiInstance;

    const { rerender } = render(
      <VcsPrSlot api={api} worktreeId="wt-1" branch="feat-a" scope="worktree" prStatus={null} />,
    );
    expect(await screen.findByTitle("Open MR #7 on GitLab")).toBeInTheDocument();

    rerender(
      <VcsPrSlot api={api} worktreeId="wt-1" branch="feat-b" scope="worktree" prStatus={null} />,
    );
    await waitFor(() => {
      expect(screen.queryByTitle("Open MR #7 on GitLab")).not.toBeInTheDocument();
    });
  });
});
