import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import mermaid from "mermaid";
import { StreamingMarkdown, closeUnterminatedFences, withPendingMermaid } from "./StreamingMarkdown";
import { segmentMarkdown } from "@/preview/mdSegments";

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    parse: vi.fn(async () => true),
    render: vi.fn(async () => ({ svg: "<svg data-testid='diagram'></svg>" })),
  },
}));

describe("closeUnterminatedFences", () => {
  it("closes an odd (unterminated) fence and leaves a closed one alone", () => {
    expect(closeUnterminatedFences("```ts\nconst x = 1")).toBe("```ts\nconst x = 1\n```");
    expect(closeUnterminatedFences("```ts\nconst x = 1\n```")).toBe("```ts\nconst x = 1\n```");
    expect(closeUnterminatedFences("no fences here")).toBe("no fences here");
  });

  it("an open block is never taller than its closed form: no empty line, no partial closing fence (M11)", () => {
    const closed = "```mermaid\nA-->B;\n```";
    for (const open of ["```mermaid\nA-->B;\n", "```mermaid\nA-->B;\n`", "```mermaid\nA-->B;\n``"]) {
      expect(closeUnterminatedFences(open)).toBe(closed);
    }
  });
});

describe("StreamingMarkdown (4.T3)", () => {
  it("renders a fenced code block with a copy button and highlighted code", () => {
    const { container } = render(<StreamingMarkdown source={"```ts\nconst x = 1\n```"} />);
    expect(container.querySelector(".workspace-md-code-block")).toBeTruthy();
    expect(screen.getByRole("button", { name: /copy/i })).toBeTruthy();
    // rehype-highlight tags the <code> element with the language class.
    expect(container.querySelector("code.language-ts")).toBeTruthy();
    expect(container.textContent).toContain("const x = 1");
  });

  it("tolerates a partial/unterminated fence mid-stream without swallowing layout", () => {
    // A delta that opened a fence but hasn't closed it yet.
    const { container } = render(<StreamingMarkdown source={"here is code:\n```ts\nconst x = 1"} />);
    // The code content still renders inside a code block (not lost / not raw).
    expect(container.querySelector(".workspace-md-code-block")).toBeTruthy();
    expect(container.textContent).toContain("const x = 1");
    expect(container.textContent).toContain("here is code:");
  });

  it("sanitizes raw HTML and javascript: URLs (untrusted output)", () => {
    const { container } = render(
      <StreamingMarkdown source={'<script>window.__pwn=1</script>\n\n[click](javascript:alert(1))'} />,
    );
    // Raw <script> is not injected into the DOM.
    expect(container.querySelector("script")).toBeNull();
    // The link, if rendered, must not carry a javascript: href.
    const link = container.querySelector("a");
    if (link) {
      expect(link.getAttribute("href") ?? "").not.toMatch(/javascript:/i);
    }
    // The pwn side-effect never ran.
    expect((window as unknown as { __pwn?: number }).__pwn).toBeUndefined();
  });

  it("routes a closed ```mermaid fence to a MermaidView host, prose intact", async () => {
    const { container } = render(
      <StreamingMarkdown source={"Diagram below:\n\n```mermaid\ngraph TD; A-->B\n```"} />,
    );
    // Mermaid host renders; the surrounding prose is not swallowed.
    expect(container.querySelector(".mermaid-view")).toBeTruthy();
    expect(container.textContent).toContain("Diagram below:");
    // The chart is not left as a raw code block.
    await waitFor(() =>
      expect(container.querySelector(".mermaid-view")?.innerHTML).toContain("svg"),
    );
  });

  it("keeps an unterminated mermaid fence as a code block mid-stream (no host)", () => {
    const { container } = render(
      <StreamingMarkdown source={"Diagram below:\n\n```mermaid\ngraph TD; A-->B"} />,
    );
    // Still open → stays in the trailing markdown segment as a synthetic-closed
    // code block; no MermaidView host yet.
    expect(container.querySelector(".mermaid-view")).toBeNull();
    expect(container.querySelector(".workspace-md-code-block")).toBeTruthy();
    expect(container.textContent).toContain("graph TD; A-->B");
  });

  it("resolves a repo image via getFileBlob when context props are passed (2.T1)", async () => {
    const getFileBlob = vi.fn().mockResolvedValue(new Blob(["x"], { type: "image/png" }));
    const api = { getFileBlob } as never;
    const { container } = render(
      <StreamingMarkdown source="![logo](./assets/logo.png)" api={api} worktreeId="wt-1" scope="worktree" />,
    );
    await waitFor(() => expect(container.querySelector("img.markdown-img")).toBeTruthy());
    expect(getFileBlob).toHaveBeenCalledWith("wt-1", "assets/logo.png", "worktree");
  });

  it("does not call getFileBlob without context props (no broken fetch) (2.T1)", () => {
    const getFileBlob = vi.fn();
    const { container } = render(<StreamingMarkdown source="![logo](./assets/logo.png)" />);
    expect(getFileBlob).not.toHaveBeenCalled();
    expect(container.querySelector("img.markdown-img")).toBeNull();
  });
});

describe("StreamingMarkdown wide blocks share ScrollRegion", () => {
  it("wraps code blocks and tables in the one ScrollRegion", () => {
    const { container } = render(
      <StreamingMarkdown source={"```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n"} />,
    );
    const code = screen.getByRole("region", { name: /^Code block/ });
    expect(code.closest(".scroll-region")).not.toBeNull();
    expect(code.querySelector("pre")).not.toBeNull();
    const table = screen.getByRole("region", { name: "Table" });
    expect(table.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll(".scroll-region__fade--end").length).toBe(2);
  });
});

describe("StreamingMarkdown renderHtml (4.T2)", () => {
  it("renders a closed html fence as a sandboxed iframe when renderHtml is true", () => {
    const { container } = render(
      <StreamingMarkdown renderHtml source={"Before\n\n```html\n<h1>Hi</h1>\n```"} />,
    );
    const iframe = container.querySelector("iframe");
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute("srcdoc")).toContain("<h1>Hi</h1>");
    expect(container.textContent).toContain("Before");
  });

  it("switches the html fence to a Source tab showing highlighted code and removing the iframe", () => {
    const { container } = render(
      <StreamingMarkdown renderHtml source={"```html\n<h1>Hi</h1>\n```"} />,
    );
    expect(container.querySelector("iframe")).toBeTruthy();
    const sourceTab = container.querySelector('[role="tab"][aria-selected="false"]');
    expect(sourceTab?.textContent).toBe("Source");
    fireEvent.click(sourceTab as Element);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".workspace-md-code-block")).toBeTruthy();
    expect(container.textContent).toContain("<h1>Hi</h1>");
  });

  it("renders only a code block (no iframe) when renderHtml is absent (default false)", () => {
    const { container } = render(<StreamingMarkdown source={"```html\n<h1>Hi</h1>\n```"} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".workspace-md-code-block")).toBeTruthy();
  });

  it("keeps an unclosed html fence as a code block mid-stream even with renderHtml", () => {
    const { container } = render(
      <StreamingMarkdown renderHtml source={"```html\n<h1>Hi</h1>"} />,
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".workspace-md-code-block")).toBeTruthy();
  });
});

describe("streaming blocks (M11): same DOM as a whole render, so the end of a stream does not move anything", () => {
  const docs = [
    "# Title\n\nFirst paragraph with **bold** and `code`.\n\nSecond paragraph\nwraps here.\n\n- a\n- b\n\n  continued\n\nAfter the list.\n\n1. one\n2. two\n\n3. three\n\nText.\n\n> quote\n\nMore text.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nEnd.",
    "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter code\n\n***\n\nLast",
    "Para\n\n    indented code\n\nPara two\n\nTail being wri",
  ];
  for (const doc of docs) {
    it(`identical HTML: ${JSON.stringify(doc.slice(0, 24))}`, () => {
      const whole = render(<StreamingMarkdown source={doc} />).container.innerHTML;
      const blocks = render(<StreamingMarkdown source={doc} streaming />).container.innerHTML;
      // react-markdown puts "\n" text nodes between top-level blocks; separately rendered blocks have none. Those
      // whitespace nodes between block elements do not render.
      const norm = (h: string) => h.replace(/>\n</g, "><");
      expect(norm(blocks)).toBe(norm(whole));
    });
  }

  it("an unterminated fence in the tail still renders as a closed code block while streaming", () => {
    const { container } = render(<StreamingMarkdown source={"Intro\n\n```ts\nconst x = 1"} streaming />);
    expect(container.querySelector("code.language-ts")?.textContent).toContain("const x = 1");
    expect(container.textContent).toContain("Intro");
  });
});

describe("turn end (M11): the streamed message keeps its DOM nodes", () => {
  it("streaming -> not streaming reuses every block element (no remount on the turn-end frame)", () => {
    const doc = "First paragraph.\n\nSecond paragraph.\n\n- a\n- b\n\nLast one";
    const { container, rerender } = render(<StreamingMarkdown source={doc} streaming />);
    const before = Array.from(container.querySelectorAll(".workspace-markdown-preview > *"));
    rerender(<StreamingMarkdown source={doc} streaming={false} />);
    const after = Array.from(container.querySelectorAll(".workspace-markdown-preview > *"));
    expect(after.length).toBe(before.length);
    after.forEach((el, i) => expect(el).toBe(before[i]));
  });
});

describe("mermaid fence close (M11 never backwards): the code block stays until the diagram has rendered", () => {
  it("withPendingMermaid appends an unsettled fence to the prose before it, or makes it a placeholder", () => {
    const src = "Para\n\n```mermaid\ngraph TD; A-->B\n```\n";
    const segs = segmentMarkdown(src);
    const shown = withPendingMermaid(segs, new Set());
    expect(shown[0]).toMatchObject({ type: "markdown", content: "Para\n\n```mermaid\ngraph TD; A-->B\n```" });
    expect(shown[1]).toMatchObject({ type: "mermaid", pending: true });
    expect(shown[1]?.placeholder).toBeUndefined();
    expect(withPendingMermaid(segs, new Set([segs[1]!.content]))).toEqual(segs);
    const first = withPendingMermaid(segmentMarkdown("```mermaid\nx\n```"), new Set());
    expect(first[0]).toMatchObject({ type: "mermaid", pending: true, placeholder: "```mermaid\nx\n```" });
  });

  it("closing the fence keeps the code block (and its node) until the SVG is in, then swaps in one commit", async () => {
    let resolve!: (v: { svg: string }) => void;
    vi.mocked(mermaid.render).mockImplementationOnce(() => new Promise((r) => (resolve = r as typeof resolve)) as never);
    const open = "Para\n\n```mermaid\ngraph TD; A-->B\n";
    const { container, rerender } = render(<StreamingMarkdown source={open} streaming />);
    const code = container.querySelector("code.language-mermaid");
    expect(code).toBeTruthy();
    rerender(<StreamingMarkdown source={open + "```"} streaming />);
    // Still the same code block in flow; the diagram is mounted hidden beside it.
    expect(container.querySelector("code.language-mermaid")).toBe(code);
    expect(container.querySelector(".chat-mermaid--pending .mermaid-view")).toBeTruthy();
    const host = container.querySelector(".mermaid-view");
    resolve({ svg: "<svg data-testid='diagram'></svg>" });
    await waitFor(() => expect(container.querySelector("code.language-mermaid")).toBeNull());
    expect(container.querySelector(".chat-mermaid--pending")).toBeNull();
    // Same host element: the SVG rendered while hidden is the one shown.
    expect(container.querySelector(".mermaid-view")).toBe(host);
    expect(host?.innerHTML).toContain("svg");
  });
});
