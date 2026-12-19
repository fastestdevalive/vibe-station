import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useRefStore } from "@/lib/links/refStore";
import { MarkdownLink } from "./MarkdownLink";

const api = { getFileBlob: async () => new Blob() } as never;
const ctx = { api, contextId: "wt1", scope: "worktree" as const, cwd: "/repo" };
const noApi = { api: null, contextId: null, scope: "worktree" as const };

const kindOf = (c: HTMLElement) => c.querySelector("a")?.getAttribute("data-chip-kind");

beforeEach(() => {
  useRefStore.setState({ commits: {}, forges: {} });
  useServerStore.setState({ sessions: [], worktrees: [] });
  useWorkspaceStore.setState({ sessionStates: {} });
});

describe("LinkChip via MarkdownLink", () => {
  it("file: lined icon for text files, plain for others, text kept verbatim, hover title has range", () => {
    const { container } = render(<MarkdownLink href="vst://open?path=src%2Fa.ts&line=31&end=48" ctx={ctx}>a.ts:31-48</MarkdownLink>);
    const a = container.querySelector("a")!;
    expect(a.className).toContain("link-chip");
    expect(a.className).toContain("md-path-link");
    expect(kindOf(container)).toBe("file");
    expect(a.title).toBe("src/a.ts:31-48");
    expect(a.textContent).toBe("a.ts:31-48");
    expect(a.querySelector(".link-chip__range")?.textContent).toBe(":31-48");
    expect(a.querySelector(".link-chip__icon")?.getAttribute("aria-hidden")).toBe("true");
    const png = render(<MarkdownLink href="vst://open?path=img%2Fa.png" ctx={ctx}>a.png</MarkdownLink>);
    expect(png.container.querySelector("svg.lucide-file")).toBeTruthy();
    expect(container.querySelector("svg.lucide-file-text")).toBeTruthy();
  });
  it("folder: trailing slash", () => {
    const { container } = render(<MarkdownLink href="vst://open?path=src%2Flayout%2F" ctx={ctx}>src/layout/</MarkdownLink>);
    expect(kindOf(container)).toBe("folder");
  });
  it("artifact: absolute path outside cwd", () => {
    const { container } = render(<MarkdownLink href="/tmp/out/report.md" ctx={ctx}>report</MarkdownLink>);
    expect(kindOf(container)).toBe("artifact");
  });
  it("agent's own text wins as the label", () => {
    const { container } = render(<MarkdownLink href="vst://open?path=src%2Fa.ts" ctx={ctx}>the sidebar</MarkdownLink>);
    expect(container.querySelector("a")!.textContent).toBe("the sidebar");
  });
  it("code span link becomes the same chip, code kept inside", () => {
    const { container } = render(<MarkdownLink href="vst://open?path=src%2Fa.ts" ctx={ctx}><code>src/a.ts</code></MarkdownLink>);
    const a = container.querySelector("a")!;
    expect(a.querySelector("code")?.textContent).toBe("src/a.ts");
  });
  it("file link without api stays plain disabled text", () => {
    const { container } = render(<MarkdownLink href="vst://open?path=src%2Fa.ts" ctx={noApi}>a.ts</MarkdownLink>);
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector(".md-link-disabled")).toBeTruthy();
  });
  it("blocked scheme stays plain text", () => {
    const { container } = render(<MarkdownLink href="javascript:alert(1)" ctx={ctx}>x</MarkdownLink>);
    expect(container.querySelector("a")).toBeNull();
  });
  it("web page: globe + ↗ marker, aria-hidden, url title", () => {
    const { container } = render(<MarkdownLink href="https://example.com/docs" ctx={ctx}>example.com/docs</MarkdownLink>);
    expect(kindOf(container)).toBe("web");
    expect(container.querySelector(".link-chip__ext")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector("a")!.title).toContain("example.com/docs");
  });
  it("non-file chips never mute a trailing :digits as a line range", () => {
    const { container } = render(<MarkdownLink href="http://localhost:3000" ctx={ctx}>localhost:3000</MarkdownLink>);
    expect(kindOf(container)).toBe("web");
    expect(container.querySelector(".link-chip__range")).toBeNull();
    expect(container.querySelector("a")!.textContent).toContain("localhost:3000");
  });
  it("email and phone", () => {
    expect(kindOf(render(<MarkdownLink href="mailto:a@b.co" ctx={ctx}>a@b.co</MarkdownLink>).container)).toBe("email");
    expect(kindOf(render(<MarkdownLink href="tel:+15551234" ctx={ctx}>call</MarkdownLink>).container)).toBe("phone");
  });
  it("#anchor links are not chips", () => {
    const { container } = render(<MarkdownLink href="#sec" ctx={ctx}>sec</MarkdownLink>);
    expect(container.querySelector("a")!.className).toBe("");
  });
  it("unconfirmed commit / session / worktree / PR ids are plain text", () => {
    for (const href of ["vst://commit?sha=abc1234", "vst://session?id=vs-a-0123abcd", "vst://worktree?id=vs-12", "vst://ref?n=12"]) {
      const { container } = render(<MarkdownLink href={href} ctx={ctx}>x</MarkdownLink>);
      expect(container.querySelector("a")).toBeNull();
    }
  });
  it("confirmed commit: commit chip", () => {
    const sha = "abc1234abc1234abc1234abc1234abc1234abc12";
    useRefStore.setState({ commits: { "worktree:wt1:abc1234": { full: sha, at: Date.now() } }, forges: {} });
    const { container } = render(<MarkdownLink href="vst://commit?sha=abc1234" ctx={{ ...ctx, api: null }}>abc1234</MarkdownLink>);
    expect(kindOf(container)).toBe("commit");
    expect(container.querySelector("a")!.className).toContain("md-entity-link");
  });
  it("PR / issue ref with a known forge: pr chip with ↗", () => {
    useRefStore.setState({ commits: {}, forges: { "worktree:wt1": { forge: { provider: "github", webUrl: "https://github.com/o/r" }, at: Date.now() } } as never });
    const { container } = render(<MarkdownLink href="vst://ref?n=12" ctx={{ ...ctx, api: null }}>#12</MarkdownLink>);
    expect(kindOf(container)).toBe("pr");
    expect(container.querySelector(".link-chip__ext")).toBeTruthy();
  });
  it("known worktree: branch chip, title carries the descriptive name", () => {
    useServerStore.setState({ worktrees: [{ id: "vs-12", name: "Big refactor", branch: "feat/x" }] as never });
    const { container } = render(<MarkdownLink href="vst://worktree?id=vs-12" ctx={ctx}>w1</MarkdownLink>);
    expect(kindOf(container)).toBe("worktree");
    expect(container.querySelector("a")!.title).toContain("Big refactor");
    expect(container.querySelector("a")!.textContent).toBe("w1");
  });
  it("known session: status dot from sessionStates before session.state, no tint", () => {
    useServerStore.setState({ sessions: [{ id: "vs-a-0123abcd", name: "Fixer", state: "idle", lifecycleState: "done" }] as never });
    const { container } = render(<MarkdownLink href="vst://session?id=vs-a-0123abcd" ctx={ctx}>Fixer</MarkdownLink>);
    expect(kindOf(container)).toBe("session");
    expect(container.querySelector("a")!.getAttribute("data-chip-hue")).toBe("none");
    expect(container.querySelector(".link-chip__icon [aria-label], .link-chip__icon [class*='status']")).toBeTruthy();
    expect(container.querySelector(".link-chip__icon")!.innerHTML).not.toContain("status: working");
    act(() => useWorkspaceStore.setState({ sessionStates: { "vs-a-0123abcd": "working" } }));
    expect(container.querySelector(".link-chip__icon")!.innerHTML).toContain("status: working");
  });
});
