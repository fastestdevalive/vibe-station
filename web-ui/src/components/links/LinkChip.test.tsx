import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useRefStore } from "@/lib/links/refStore";
import type { LinkContext } from "@/lib/links/types";
import { LinkContextProvider } from "./LinkContextReact";
import { MarkdownLink } from "./MarkdownLink";
import { MentionLink } from "./MentionLink";

const api = { getFileBlob: async () => new Blob() } as never;
const ctx = { api, contextId: "wt1", scope: "worktree" as const, cwd: "/repo" };
const noApi = { api: null, contextId: null, scope: "worktree" as const };

const kindOf = (c: HTMLElement) => c.querySelector("a")?.getAttribute("data-chip-kind");

beforeEach(() => {
  useRefStore.setState({ commits: {}, forges: {} });
  useServerStore.setState({ sessions: [], worktrees: [], projects: [] });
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
    for (const href of ["vst://commit?sha=abc1234", "vst://session?id=vs-a-0123abcd", "vst://worktree?id=vs-12", "vst://project?id=web", "vst://ref?n=12"]) {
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
  it("known session: harness icon with a status badge from sessionStates before session.state, no tint", () => {
    useServerStore.setState({ sessions: [{ id: "vs-a-0123abcd", name: "Fixer", type: "agent", state: "idle", lifecycleState: "done" }] as never });
    const { container } = render(<MarkdownLink href="vst://session?id=vs-a-0123abcd" ctx={ctx}>Fixer</MarkdownLink>);
    expect(kindOf(container)).toBe("session");
    expect(container.querySelector("a")!.getAttribute("data-chip-hue")).toBe("none");
    expect(container.querySelector(".link-chip__icon .mode-icon")).toBeTruthy();
    expect(container.querySelector(".link-chip__icon")!.innerHTML).not.toContain("status: working");
    act(() => useWorkspaceStore.setState({ sessionStates: { "vs-a-0123abcd": "working" } }));
    expect(container.querySelector(".link-chip__icon")!.innerHTML).toContain("status: working");
  });
  it("a bare id reads as the current name in chat prose; written link text and other places keep theirs", () => {
    useServerStore.setState({
      sessions: [{ id: "vs-a-0123abcd", name: "Fixer", type: "agent", modeIcon: "claude", state: "idle" }, { id: "vs-a-99999999", isMain: true, type: "agent", worktreeId: "vs-12", state: "idle" }],
      worktrees: [{ id: "vs-12", name: null, branch: "feat/x" }],
      projects: [{ id: "web", name: "Web App" }],
    } as never);
    const chat = { ...ctx, entityNames: true };
    const text = (href: string, children: ReactNode, c: LinkContext = chat) =>
      render(<MarkdownLink href={href} ctx={c}>{children}</MarkdownLink>).container.querySelector("a .link-chip__label")!.textContent;
    expect(text("vst://session?id=vs-a-0123abcd", <code>vs-a-0123abcd</code>)).toBe("Fixer");
    expect(text("vst://worktree?id=vs-12", ["vs-", <mark key="m">12</mark>])).toBe("feat/x");
    expect(text("vst://project?id=web", "web")).toBe("Web App");
    expect(text("vst://session?id=vs-a-99999999", "vs-a-99999999")).toBe("feat/x / main");
    expect(text("vst://session?id=vs-a-0123abcd", "the reviewer")).toBe("the reviewer");
    expect(text("vst://session?id=vs-a-0123abcd", "vs-a-0123abcd", ctx)).toBe("vs-a-0123abcd");
  });
});

describe("MentionLink", () => {
  const mention = { kind: "agent", id: "vs-a-0123abcd", label: "Old name" } as const;
  const show = () => render(<LinkContextProvider value={ctx}><MentionLink mention={mention} /></LinkContextProvider>).container;

  it("links to the target under its current name", () => {
    useServerStore.setState({ sessions: [{ id: "vs-a-0123abcd", name: "Fixer", type: "agent", modeIcon: "claude", state: "idle" }] as never });
    const a = show().querySelector("a")!;
    expect(a.querySelector(".link-chip__label")!.textContent).toBe("Fixer");
    expect(a.getAttribute("href")).toBe("vst://session?id=vs-a-0123abcd");
  });
  it("says the worktree of an agent called Main", () => {
    useServerStore.setState({
      sessions: [{ id: "vs-a-0123abcd", name: "Main", type: "agent", worktreeId: "wt1", modeIcon: "claude", state: "idle" }] as never,
      worktrees: [{ id: "wt1", branch: "feat/x" }] as never,
    });
    expect(show().querySelector(".link-chip__label")!.textContent).toBe("feat/x / Main");
  });
  it("a target that is gone keeps the name as sent, with no link", () => {
    const c = show();
    expect(c.querySelector("a")).toBeNull();
    expect(c.textContent).toBe("Old name");
  });
  it("a file opens from the checkout root, not the chat's folder", async () => {
    const resolveLink = vi.fn(async () => ({ status: "not_found" }));
    const c = { ...ctx, api: { resolveLink } as never, cwd: "/repo/web-ui" };
    const file = { kind: "file", id: "README.md", label: "README.md" } as const;
    const { container } = render(<LinkContextProvider value={c}><MentionLink mention={file} /></LinkContextProvider>);
    fireEvent.click(container.querySelector("a")!);
    await waitFor(() => expect(resolveLink).toHaveBeenCalled());
    expect(resolveLink.mock.calls[0]).toEqual(["wt1", { path: "README.md" }, "worktree"]);
  });
  it("a file opens where files can open, else stays plain", () => {
    const file = { kind: "file", id: "src/my a.ts", label: "my a.ts" } as const;
    const at = (c: LinkContext) => render(<LinkContextProvider value={c}><MentionLink mention={file} /></LinkContextProvider>).container.querySelector("a");
    expect(at(ctx)?.getAttribute("href")).toBe("vst://open?path=src%2Fmy+a.ts");
    expect(at(noApi)).toBeNull();
  });
});
