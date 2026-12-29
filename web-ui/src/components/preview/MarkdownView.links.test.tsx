import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, fireEvent, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MarkdownView } from "./MarkdownView";
import type { ApiInstance } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { resetRefStore } from "@/lib/links/refStore";

describe("MarkdownView links", () => {
  const resolveLink = vi.fn();
  const resolveRefs = vi.fn();
  const api = { resolveLink, resolveRefs } as unknown as ApiInstance;

  type Props = Partial<ComponentProps<typeof MarkdownView>>;
  /** Render markdown with no file context (file links are inert). */
  const plain = (source: string, props: Props = {}) => render(<MarkdownView source={source} {...props} />).container;
  /** Render markdown as a chat in worktree `wt1`. */
  const md = (source: string, props: Props = {}) => plain(source, { api, worktreeId: "wt1", ...props });
  const hrefs = (c: HTMLElement) => Array.from(c.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  const click = (el: Element, init: MouseEventInit = {}, type = "click") => {
    const ev = new MouseEvent(type, { cancelable: true, bubbles: true, ...init });
    el.dispatchEvent(ev);
    return ev;
  };

  beforeEach(() => {
    resolveLink.mockReset().mockResolvedValue({ status: "ok", rel: "src/main.rs", kind: "file", size: 10, binary: false });
    resolveRefs.mockReset().mockResolvedValue({ commits: {}, forge: null });
    resetRefStore();
    useServerStore.setState({ worktrees: [], sessions: [] });
  });
  afterEach(() => vi.restoreAllMocks());

  it("an https link opens a new tab on a plain click; ctrl-click and mailto stay native", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const link = plain("[x](https://e.com)").querySelector("a")!;
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");

    expect(click(link).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://e.com/", "_blank", "noopener,noreferrer");

    open.mockClear();
    expect(click(link, { ctrlKey: true }).defaultPrevented).toBe(false);
    const mail = plain("[m](mailto:a@b.c)").querySelector("a")!;
    expect(mail.getAttribute("target")).toBeNull();
    expect(click(mail).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["[x](javascript:alert(1))", "[x](java&#9;script:alert(1))"])("%s renders no <a> and no href", (source) => {
    const c = plain(source);
    expect(c.querySelector("a")).toBeNull();
    expect(c.innerHTML).not.toContain("href=");
  });

  it("image src: javascript: is stripped, data:image survives on the chat path", () => {
    const srcs: Array<string | undefined> = [];
    const renderImage = ({ src }: { src?: string }) => {
      srcs.push(src);
      return null;
    };
    plain("![a](javascript:alert(1))", { renderImage });
    plain("![b](data:image/png;base64,AAAA)", { renderImage });
    expect(srcs[0] ?? "").toBe("");
    expect(srcs[1]).toBe("data:image/png;base64,AAAA");
  });

  it("a markdown file link resolves the path against the session cwd; `<a b.md>` paths keep their spaces", () => {
    const cwd = "/work/cwd";
    const link = md("[plan](.vibekit/a/plan.md:12)", { cwd }).querySelector("a")!;
    expect(link.getAttribute("href")).toBe("vst://open?path=.vibekit%2Fa%2Fplan.md&line=12");
    expect(link.getAttribute("title")).toBe(".vibekit/a/plan.md:12");
    fireEvent.click(link);
    expect(resolveLink).toHaveBeenCalledWith("wt1", { path: ".vibekit/a/plan.md", cwd }, "worktree");

    fireEvent.click(md("[p](<docs/My Plan.md>)", { cwd }).querySelector("a")!);
    expect(resolveLink).toHaveBeenCalledWith("wt1", { path: "docs/My Plan.md", cwd }, "worktree");
  });

  it("in a previewed file, a relative link resolves against that file's folder", () => {
    fireEvent.click(md("[x](guide.md)", { filePath: "docs/README.md" }).querySelector("a")!);
    expect(resolveLink).toHaveBeenCalledWith("wt1", { path: "guide.md", cwd: "docs" }, "worktree");
  });

  it("auto-links paths in text and inline code, never in fenced code or look-alikes", () => {
    const code = md("`src/a.rs:10`").querySelector("a")!;
    expect(code.querySelector("code")).toBeTruthy();
    expect(md("`src/__init__.py`").querySelector("a")).toBeTruthy();
    const range = md("see `src/a.rs:10-20` now").querySelector("a")!;
    expect(range.getAttribute("href")).toContain("line=10&end=20");
    expect(range.getAttribute("title")).toBe("src/a.rs:10-20");

    const punct = md("see plan.md.");
    expect(punct.querySelector("a")?.textContent).toBe("plan.md");
    expect(punct.textContent).toBe("see plan.md.");

    expect(md("```\nsrc/a.rs:10\n```").querySelector("a")).toBeNull();
    expect(md("and/or 1/2 1/2.5 example.com/x.html docs/My Plan.md").querySelector("a")).toBeNull();
    // Folders: inline code allows one segment, bare text needs two.
    expect(hrefs(md("a `docs/` b src/lib/ c docs/ d"))).toEqual(["vst://open?path=docs%2F", "vst://open?path=src%2Flib%2F"]);
    // Dev servers, and remark-gfm's own www autolink.
    expect(hrefs(md("localhost:3000"))).toEqual(["http://localhost:3000/"]);
    expect(hrefs(md("www.example.com"))).toEqual(["http://www.example.com/"]);
  });

  it("a file link without a file context is plain text; middle-click opens in-app", () => {
    const c = plain("[x](a.md)");
    expect(c.querySelector("a")).toBeNull();
    expect(c.querySelector("span.md-link-disabled")?.textContent).toBe("x");

    expect(click(md("[x](a.md)").querySelector("a")!, { button: 1 }, "auxclick").defaultPrevented).toBe(true);
    expect(resolveLink).toHaveBeenCalled();
  });

  it("a footnote link scrolls in place and leaves location.hash alone", () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const hashBefore = window.location.hash;
    fireEvent.click(plain("Here is a footnote[^1].\n\n[^1]: Footnote content.\n").querySelector("a[href*='user-content-fn-1']")!);
    expect(scroll).toHaveBeenCalled();
    expect(window.location.hash).toBe(hashBefore);
  });

  it("outside-repo files never auto-link paths", () => {
    expect(md("See src/main.rs", { external: true }).querySelector("a")).toBeNull();
  });

  it("linkified text keeps source positions, so the streaming fade still wraps it", () => {
    const source = "See src/main.rs now";
    const c = md(source, { blocks: [source], fresh: [{ from: 0, to: source.length, at: 0 }] });
    expect(Array.from(c.querySelectorAll(".vs-fresh")).map((e) => e.textContent).join("")).toBe(source);
    expect(c.querySelector("a .vs-fresh")?.textContent).toBe("src/main.rs");
  });

  it("inline code renders a <code> without a stray node attribute", () => {
    expect(md("`README.md`").querySelector("code")!.hasAttribute("node")).toBe(false);
  });

  it("a worktree / session id is a link only once the server store knows it; `utf-8` stays text", () => {
    const c = md("go to vs-243 or vs-999, encoding utf-8, agent `vs-243-a-0123abcd`.");
    expect(c.querySelector("a")).toBeNull();
    expect(c.textContent).toContain("vs-243 or vs-999, encoding utf-8");

    act(() => useServerStore.setState({ worktrees: [{ id: "vs-243" }] as never, sessions: [{ id: "vs-243-a-0123abcd" }] as never }));
    expect(Array.from(c.querySelectorAll("a")).map((a) => [a.querySelector(".link-chip__label")?.textContent, a.getAttribute("href")])).toEqual([
      ["vs-243", "vst://worktree?id=vs-243"],
      ["vs-243-a-0123abcd", "vst://session?id=vs-243-a-0123abcd"],
    ]);
  });

  it("a commit sha becomes a link only after the daemon confirms it, in one batched request", async () => {
    const full = "0123abcdef0123abcdef0123abcdef0123abcdef";
    resolveRefs.mockResolvedValue({ commits: { "0123abc": full }, forge: null });
    const c = md("fixed in 0123abc and `abcdef1` ok");
    expect(c.querySelector("a")).toBeNull();
    await waitFor(() => expect(c.querySelectorAll("a")).toHaveLength(1));
    expect(resolveRefs).toHaveBeenCalledTimes(1);
    expect(resolveRefs.mock.calls[0]?.[1].shas.sort()).toEqual(["0123abc", "abcdef1"]);
    expect(c.querySelector("a")?.textContent).toBe("0123abc");
    expect(hrefs(c)).toEqual([`vst://commit?sha=${full}`]);
  });

  it("`PR #123` links to the forge issue page; a lone `#7` is not a candidate", async () => {
    resolveRefs.mockResolvedValue({ commits: {}, forge: { provider: "github", webUrl: "https://github.com/acme/demo" } });
    const c = md("see PR #123 and #7");
    await waitFor(() => expect(hrefs(c)).toEqual(["https://github.com/acme/demo/issues/123"]));
    expect(c.querySelector("a")?.getAttribute("target")).toBe("_blank");
    expect(c.textContent).toContain("and #7");
  });

  it("a repo with no forge gives plain text for `#123`", async () => {
    resolveRefs.mockResolvedValue({ commits: {}, forge: null });
    const c = md("see #123");
    await waitFor(() => expect(resolveRefs).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(c.querySelector("a")).toBeNull();
  });

  it("a non-https forge URL gives plain text", async () => {
    resolveRefs.mockResolvedValue({ commits: {}, forge: { provider: "github", webUrl: "http://github.com/a/b" } });
    const c = md("see #123");
    await waitFor(() => expect(resolveRefs).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(c.querySelector("a")).toBeNull();
  });
});
