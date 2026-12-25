import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ApiError } from "@/api/errors";
import { MarkdownLink } from "./MarkdownLink";

const ctx = { api: { getFileBlob: async () => new Blob() } as never, contextId: "wt1", scope: "worktree" as const, cwd: "/repo" };

describe("MarkdownLink video", () => {
  it("renders a player instead of a chip for a video file link", () => {
    const { container } = render(<MarkdownLink href="/repo/out/demo.mp4" ctx={ctx}>demo</MarkdownLink>);
    const v = container.querySelector("video");
    expect(v?.getAttribute("src")).toMatch(/\/worktrees\/wt1\/files\/out\/demo\.mp4\?v=\d+$/);
    expect(container.querySelector("a:not(.video-player__ghost)")).toBeNull();
  });
  it("a video link outside the session cwd that is not a registered artifact shows the placeholder", async () => {
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    const denied = { createMediaTicket: async () => Promise.reject(new ApiError("denied", 403)) } as never;
    render(<MarkdownLink href="/somewhere/else/demo.mp4" ctx={{ ...ctx, api: denied }}>demo</MarkdownLink>);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(await screen.findByText("Not shown — run `vst artifact add <path>`")).toBeTruthy();
    delete (window as unknown as Record<string, unknown>).__VST_TOKEN__;
  });
  it("keeps the agent's link text as the player caption", () => {
    const { container } = render(<MarkdownLink href="/repo/out/demo.mp4" ctx={ctx}>the demo run</MarkdownLink>);
    expect(container.querySelector(".video-player__name")?.textContent).toBe("the demo run");
  });
  it("asks for an outside file as absolute and a file under the cwd as root-relative", () => {
    const src = (href: string) => render(<MarkdownLink href={href} ctx={ctx}>v</MarkdownLink>).container.querySelector("video")?.getAttribute("src");
    expect(src("/elsewhere/a.mp4")).toMatch(/\/files\/%2Felsewhere%2Fa\.mp4\?v=\d+$/);
    expect(src("/repo/a.mp4")).toMatch(/\/files\/a\.mp4\?v=\d+$/);
  });
  it("keeps non-video file links as links", () => {
    render(<MarkdownLink href="/repo/out/demo.txt" ctx={ctx}>demo</MarkdownLink>);
    expect(screen.getByRole("link")).toBeTruthy();
  });
});
