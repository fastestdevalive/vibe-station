import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetCompactToolBlocksForTests } from "@/hooks/useCompactToolBlocks";

let mockCompactToolBlocks = false;
vi.mock("@/hooks/useCompactToolBlocks", () => ({
  useCompactToolBlocks: () => [mockCompactToolBlocks, vi.fn()],
  __resetCompactToolBlocksForTests: () => {
    mockCompactToolBlocks = false;
  },
}));

beforeEach(() => {
  mockCompactToolBlocks = false;
  __resetCompactToolBlocksForTests();
});
import { ToolRunSummary, toolRunSummaryPropsEqual } from "./ToolRunSummary";
import { summarizeToolInput, type ToolCallEntry } from "./toolFormat";
import type { ToolDiff } from "@/api/types";
import { FindMarksProvider } from "./find/FindMarksContext";
import { RowUiStateProvider } from "./rowUiState";
import { LinkContextProvider } from "@/components/links/LinkContextReact";
import type { LinkContext } from "@/lib/links/types";
import type { ApiInstance } from "@/api";

function tool(overrides: Partial<ToolCallEntry> = {}): ToolCallEntry {
  return { id: "t1", toolName: "Bash", ...overrides };
}

describe("ToolRunSummary status-aware spinner/checkmark (Decision 4b, 3.T3)", () => {
  it("renders the spinner for a status:in_progress tool ONLY when live", () => {
    const { rerender } = render(
      <ToolRunSummary tools={[tool({ status: "in_progress" })]} live />,
    );
    expect(document.querySelector(".chat-spinner")).toBeTruthy();

    rerender(<ToolRunSummary tools={[tool({ status: "in_progress" })]} live={false} />);
    expect(document.querySelector(".chat-spinner")).toBeNull();
  });

  it("renders the checkmark, not the spinner, for a status:completed tool", () => {
    render(<ToolRunSummary tools={[tool({ status: "completed" })]} live />);
    expect(document.querySelector(".chat-spinner")).toBeNull();
    expect(document.querySelector(".chat-tool-entry__done")).toBeTruthy();
  });
});

describe("ToolRunSummary shows an agy CommandLine inline", () => {
  it("renders the command in the header for an execute tool keyed by CommandLine", () => {
    render(
      <ToolRunSummary
        tools={[tool({ toolName: "echo hi", toolKind: "execute", toolInput: { CommandLine: "echo hi" }, status: "completed" })]}
        live={false}
      />,
    );
    const header = document.querySelector(".chat-tool-entry__header") as HTMLElement;
    expect(header.textContent).toContain("Ran");
    const code = header.querySelector("code");
    expect(code?.textContent).toBe("echo hi");
  });

  it("summarizeToolInput reads CommandLine", () => {
    expect(summarizeToolInput({ CommandLine: "ls -la" })).toBe("ls -la");
  });
});

describe("ToolRunSummary shows a file name for a location-only tool call", () => {
  it("falls back to `locations` for the inline summary when toolInput carries nothing usable", () => {
    const tools = [
      tool({
        toolName: "Edit",
        toolInput: {},
        toolKind: "edit",
        locations: [{ path: "/app/README.md" }],
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    // An edit with a known path is an edit block: bold name, folder beside it.
    expect(document.querySelector(".file-edit__name")?.textContent).toBe("README.md");
    expect(document.querySelector(".file-edit__dir")?.textContent).toBe("/app/");
  });

  it("does not expand into a useless empty {} body when toolInput is {} and locations cover it", () => {
    const tools = [
      tool({ toolName: "Edit", toolInput: {}, locations: [{ path: "/app/README.md" }] }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    const header = document.querySelector(".chat-tool-entry__header") as HTMLElement;
    expect(header.hasAttribute("disabled")).toBe(true);
  });
});

describe("ToolRunSummary — bright basename in header, dir in body (ui-file-ellipsized)", () => {
  it("shows the basename in the header and the directory as the body's first line", () => {
    const tools = [
      tool({
        toolName: "Write",
        toolInput: { file_path: "/app/src/hello.ts", content: "x" },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    // Write is an edit block: the header shows the basename, the folder beside
    // it, and the full path as the tooltip.
    expect(document.querySelector(".file-edit__name")?.textContent).toBe("hello.ts");
    expect(document.querySelector(".file-edit__dir")?.textContent).toBe("/app/src/");
    expect(document.querySelector(".file-edit__header")?.getAttribute("title")).toBe("/app/src/hello.ts");
  });

  it("a root-level file shows only the basename (no directory line)", () => {
    const tools = [
      tool({
        toolName: "Read",
        toolKind: "read",
        toolInput: { file_path: "/README.md" },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(document.querySelector(".chat-tool-entry__inline--path")?.textContent).toBe("README.md");
    // No directory line — no body was rendered for a read with no body.
    expect(document.querySelector(".chat-tool-entry__dir")).toBeNull();
  });

  it("a read with a result expands to reveal the directory above the content", () => {
    const tools = [
      tool({
        toolName: "Read",
        toolKind: "read",
        toolInput: { file_path: "/app/src/components/very/long/directory/structure/MyLongFileName.tsx" },
        result: { content: "file contents" },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(document.querySelector(".chat-tool-entry__inline--path")?.textContent).toBe("MyLongFileName.tsx");
    // Read rows start collapsed — expand to reveal the dir line.
    fireEvent.click(document.querySelector(".chat-tool-entry__header") as HTMLElement);
    expect(document.querySelector(".chat-tool-entry__dir")?.textContent).toBe(
      "/app/src/components/very/long/directory/structure/MyLongFileName.tsx",
    );
  });

  it("does NOT split a bash command into basename/dir", () => {
    const tools = [
      tool({
        toolName: "Bash",
        toolInput: { command: "npm run build --workspace web-ui" },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(document.querySelector(".chat-tool-entry__inline--path")).toBeNull();
    expect(document.querySelector(".chat-tool-entry__dir")).toBeNull();
    expect(screen.getByText("npm run build --workspace web-ui")).toBeTruthy();
  });
});

describe("ToolRunSummary — bounded header (Decision 11, Phase 5)", () => {
  function execTool(id: string, command: string): ToolCallEntry {
    // Mirrors an ACP session: toolName IS the full command string, toolKind
    // is the reliable signal.
    return { id, toolName: command, toolKind: "execute" };
  }
  function readTool(id: string, path: string): ToolCallEntry {
    return { id, toolName: `Read ${path}`, toolKind: "read" };
  }

  it("5.T1 — 12 execute + 4 read calls with distinct command-string toolNames produce 'Ran 12 shell commands, read 4 files'", () => {
    const tools = [
      ...Array.from({ length: 12 }, (_, i) => execTool(`e${i}`, `some unique command number ${i} --flag=${i}`)),
      ...Array.from({ length: 4 }, (_, i) => readTool(`r${i}`, `/path/to/file-${i}.ts`)),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(screen.getByText("Read 4 files, ran 12 shell commands")).toBeTruthy();
  });

  it("5.T2 — header length is unchanged between a 20-call and a 200-call run of the same kinds", () => {
    const make = (n: number) =>
      Array.from({ length: n }, (_, i) => execTool(`e${i}`, `command ${i}`));
    const { unmount } = render(<ToolRunSummary tools={make(20)} live={false} />);
    const short = screen.getByText(/^Ran \d+ shell commands$/).textContent;
    unmount();
    render(<ToolRunSummary tools={make(200)} live={false} />);
    const long = screen.getByText(/^Ran \d+ shell commands$/).textContent;
    expect(short).toBe("Ran 20 shell commands");
    expect(long).toBe("Ran 200 shell commands");
  });

  it("5.T3 — six distinct kinds render 4 clauses plus '+2 more'", () => {
    const tools = [
      readTool("t1", "/a.ts"),
      { id: "t2", toolName: "Write" } as ToolCallEntry,
      { id: "t3", toolName: "Edit", toolKind: "edit" } as ToolCallEntry,
      execTool("t4", "ls -la"),
      { id: "t5", toolName: "Grep", toolKind: "search" } as ToolCallEntry,
      { id: "t6", toolName: "Task", toolKind: "think" } as ToolCallEntry,
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    const text = screen.getByText(/\+\d+ more/).textContent ?? "";
    // 4 clauses (comma-separated) then a literal "+N more" tail.
    const clauseCount = text.split(", ").length - 1; // last segment is "+N more"
    expect(clauseCount).toBe(4);
    expect(text).toMatch(/\+2 more$/);
  });

  it("5.T4 — a Task call reads 'delegated to 1 subagent', not 'thought 1 time'", () => {
    const tools = [{ id: "t1", toolName: "Task", toolKind: "think" } as ToolCallEntry];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(screen.getByText("Delegated to 1 subagent")).toBeTruthy();
    expect(screen.queryByText(/thought/i)).toBeNull();
  });

  it("5.T5 — a tool with no toolKind and a 200-char toolName yields a clause ≤ 40 chars", () => {
    const longName = "x".repeat(200);
    const tools = [{ id: "t1", toolName: longName } as ToolCallEntry];
    render(<ToolRunSummary tools={tools} live={false} />);
    const el = document.querySelector(".chat-tool-run__text") as HTMLElement;
    expect(el.textContent!.length).toBeLessThanOrEqual(40);
  });

  it("5.T6 — native (non-ACP) runs with real tool names summarize exactly as before", () => {
    const tools = [
      { id: "t1", toolName: "Read" } as ToolCallEntry,
      { id: "t2", toolName: "Bash" } as ToolCallEntry,
      { id: "t3", toolName: "Grep" } as ToolCallEntry,
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(screen.getByText("Read 1 file, ran 1 shell command, searched 1 time")).toBeTruthy();
  });
});

describe("ToolRunSummary structured diffs (Decision 3/4, 4.T2)", () => {
  it("renders DiffView via the structured diffs path, not the looksLikeUnifiedDiff heuristic", () => {
    const tools = [
      tool({
        status: "completed",
        diffs: [{ path: "/a.ts", oldText: "a\nb", newText: "a\nc" }],
        result: { content: "not a unified diff at all" },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    // A lone tool run starts expanded (see ToolRunSummary), but the per-tool
    // entry row itself starts collapsed — open it to reveal the diff body.
    const entryHeader = document.querySelector(".chat-tool-entry__header") as HTMLElement;
    fireEvent.click(entryHeader);
    expect(document.querySelector(".diff-line")).toBeTruthy();
    // The heuristic text-diff path (a plain <pre> of resultText) is skipped
    // once structured diffs are present.
    expect(screen.queryByText("not a unified diff at all")).toBeTruthy();
  });

  it("several diffs share ONE scroller with one label (one tab stop)", () => {
    const tools = [
      tool({
        status: "completed",
        diffs: [
          { path: "/a.ts", oldText: "a", newText: "b" },
          { path: "/c.ts", oldText: "x", newText: "y" },
        ],
        result: { content: "r" },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    fireEvent.click(document.querySelector(".chat-tool-entry__header") as HTMLElement);
    const regions = screen.getAllByRole("region", { name: /^Diff of / });
    expect(regions).toHaveLength(1);
    expect(regions[0]!.getAttribute("aria-label")).toBe("Diff of /a.ts and 1 more");
    expect(regions[0]!.querySelectorAll(".diff-line").length).toBeGreaterThan(1);
  });

  it("suppresses raw toolInput JSON when structured diffs are present (ACP Edit path)", () => {
    // ACP sends both rawInput ({file_path, old_string, new_string}) AND content diffs.
    // Only the diff view should show — the JSON is redundant and was leaking through.
    const editInput = { file_path: "/app/foo.ts", old_string: "const x = 1", new_string: "const x = 2" };
    const tools = [
      tool({
        toolName: "Edit",
        toolInput: editInput,
        status: "completed",
        diffs: [{ path: "/app/foo.ts", oldText: "const x = 1", newText: "const x = 2" }],
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    // Edit tool rows start expanded (isBash=false, isReadOnly=false), so no click needed.
    expect(document.querySelector(".diff-line")).toBeTruthy();
    // Raw JSON of the tool input must NOT appear alongside the diff.
    expect(screen.queryByText(/old_string/)).toBeNull();
    expect(screen.queryByText(/new_string/)).toBeNull();
  });

  it("shows raw toolInput JSON when there are no diffs (non-edit tools)", () => {
    // For tools that have input but produce no diff, the pretty-printed JSON is the only body.
    const tools = [
      tool({
        toolName: "Bash",
        toolInput: { command: "echo hello" },
        status: "completed",
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    const entryHeader = document.querySelector(".chat-tool-entry__header") as HTMLElement;
    fireEvent.click(entryHeader);
    // The input JSON body block must be visible.
    expect(document.querySelector(".chat-tool-entry__pre")).toBeTruthy();
    // Tool output scrolls inside a focusable named region (edge fade), never wraps the column.
    const region = screen.getByRole("region", { name: "Tool input" });
    expect(region.hasAttribute("tabindex")).toBe(true);
    expect(region.querySelector(".chat-tool-entry__pre")).toBeTruthy();
  });

  it("shows raw toolInput JSON for Bash even when result looks like a unified diff", () => {
    // `git diff` output passes looksLikeUnifiedDiff — the input JSON must still show,
    // because the command itself is not redundant with the diff text in the result.
    const diffOutput = "diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts\n@@ -1 +1 @@\n-old\n+new";
    const tools = [
      tool({
        toolName: "Bash",
        toolInput: { command: "git diff HEAD" },
        status: "completed",
        result: { content: diffOutput },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    const entryHeader = document.querySelector(".chat-tool-entry__header") as HTMLElement;
    fireEvent.click(entryHeader);
    // The input JSON body block must still be present (not suppressed by the diff result).
    expect(document.querySelector(".chat-tool-entry__pre code")).toBeTruthy();
  });

  it("renders write file blocks via DiffView (entirely green added lines) and suppresses raw JSON", () => {
    const writeInput = { file_path: "/app/src/hello.ts", content: "console.log('hello');\nconsole.log('world');" };
    const tools = [
      tool({
        toolName: "Write",
        toolInput: writeInput,
        status: "completed",
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    // Write tool rows start expanded.
    // Diffs should render with all lines marked as added.
    const addedLines = document.querySelectorAll(".diff-line--added");
    expect(addedLines.length).toBe(2);
    // Raw JSON must NOT appear.
    expect(screen.queryByText(/"file_path"/)).toBeNull();
    expect(document.querySelector(".chat-tool-entry__pre")).toBeNull();
  });

  it("renders write_to_file (TargetFile/CodeContent) via DiffView and suppresses raw JSON", () => {
    const writeInput = { TargetFile: "/app/src/foo.txt", CodeContent: "line 1\nline 2\nline 3" };
    const tools = [
      tool({
        toolName: "write_to_file",
        toolInput: writeInput,
        status: "completed",
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    const addedLines = document.querySelectorAll(".diff-line--added");
    expect(addedLines.length).toBe(3);
    expect(screen.queryByText(/"TargetFile"/)).toBeNull();
  });

  it("buckets write tools into 'wrote N files' in summary header even when toolKind is edit", () => {
    const tools = [
      tool({
        id: "t1",
        toolName: "Write",
        toolKind: "edit",
        toolInput: { file_path: "/a.ts", content: "export const a = 1;" },
      }),
      tool({
        id: "t2",
        toolName: "writeFile",
        toolKind: "edit",
        toolInput: { path: "/b.ts", content: "export const b = 2;" },
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    // Write tools are edit blocks, rows of the run under its summary line.
    expect(document.querySelector(".chat-tool-run")?.textContent).toMatch(/2 files/);
    expect(document.querySelectorAll(".chat-tool-run__body > .file-edit").length).toBe(2);
  });

  it("reconstructs diffs for Edit tool calls from toolInput when diffs is absent and suppresses raw JSON", () => {
    const editInput = { file_path: "/app/bar.ts", old_string: "const a = 1;", new_string: "const a = 2;" };
    const tools = [
      tool({
        toolName: "Edit",
        toolInput: editInput,
        status: "completed",
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(document.querySelector(".diff-line")).toBeTruthy();
    expect(screen.queryByText(/old_string/)).toBeNull();
  });
});

describe("ToolRunSummary — server-trimmed edit diffs (whole-file-edit-diffs)", () => {
  /** 7-line hunk body, newline-terminated (countLines === 7). */
  const sevenLines = (tag: string) =>
    Array.from({ length: 7 }, (_, i) => `${tag} ${i + 1}`).join("\n") + "\n";

  const hunk = (overrides: Partial<ToolDiff> = {}): ToolDiff => ({
    path: "/a.ts",
    oldText: sevenLines("old"),
    newText: sevenLines("new"),
    oldStart: 10,
    newStart: 10,
    ...overrides,
  });

  const renderDiffs = (diffs: ToolDiff[]) =>
    render(
      <ToolRunSummary
        tools={[tool({ toolName: "Edit", toolKind: "edit", status: "completed", diffs })]}
        live={false}
      />,
    );

  it("numbers each hunk from its own starts and separates it with a non-clickable hidden-lines row", () => {
    renderDiffs([hunk(), hunk({ oldStart: 20, newStart: 20 })]);
    // 28 rows is a long block: it shows 14 until expanded.
    fireEvent.click(screen.getByText("Show 14 more lines"));

    // Both hunks render (2 hunks × 14 rows) and the row sits between them.
    expect(document.querySelectorAll(".preview-diff-hunk").length).toBe(2);
    expect(screen.getByText("3 unchanged lines").tagName).toBe("DIV");
    expect(document.querySelector(".file-edit__gap button")).toBeNull();

    // Gutters continue from the real file lines, not from 1.
    const gutters = [...document.querySelectorAll(".preview-diff-hunk")].map(
      (h) => h.querySelector(".diff-gutter")!.textContent,
    );
    expect(gutters).toEqual(["10", "20"]);
  });

  it("renders no hidden-lines row for a single hunk", () => {
    renderDiffs([hunk()]);
    expect(document.querySelector(".file-edit__gap")).toBeNull();
  });

  it("renders no hidden-lines row between hunks of different files", () => {
    renderDiffs([hunk(), hunk({ path: "/b.ts", oldStart: 20, newStart: 20 })]);
    expect(document.querySelector(".file-edit__gap")).toBeNull();
  });

  it("renders a bare ellipsis row when the old and new gaps disagree (different file versions)", () => {
    // A cross-version pair has no single honest "lines hidden" count.
    // The row says only "⋯" (board 3): the size is not certain.
    renderDiffs([hunk(), hunk({ oldStart: 20, newStart: 19 })]);
    fireEvent.click(screen.getByText("Show 14 more lines"));
    expect(document.querySelector(".file-edit__gap")?.textContent).toBe("⋯");
  });

  it("renders a bare ellipsis row when either side lacks starts (untrimmed diff)", () => {
    const untrimmed = hunk({ oldStart: undefined, newStart: undefined });
    renderDiffs([hunk(), { ...untrimmed, path: "/a.ts" }]);
    fireEvent.click(screen.getByText("Show 14 more lines"));
    expect(document.querySelector(".file-edit__gap")?.textContent).toBe("⋯");
  });

  it("renders no hidden-lines row when the previous hunk was replaced by the size cap", () => {
    // The cap swaps the body for `(diff omitted — N bytes)` (and may drop
    // `oldText`). A 1-line old side + 1-line marker makes both computed gaps
    // agree, which used to render a bogus "9 lines hidden".
    const capped = hunk({
      oldText: "one line\n",
      newText: "(diff omitted — 24006 bytes)",
      oldStart: 10,
      newStart: 10,
    });
    renderDiffs([capped, hunk({ oldStart: 20, newStart: 20 })]);
    expect(document.querySelector(".file-edit__gap")).toBeNull();
  });

  it("counts an EOF hunk with no trailing newline exactly", () => {
    // 7 lines, the last one unterminated => still 7 lines => 3 hidden.
    const noTrailingNewline = sevenLines("eof").slice(0, -1);
    renderDiffs([
      hunk({ oldText: noTrailingNewline, newText: noTrailingNewline }),
      hunk({ oldStart: 20, newStart: 20 }),
    ]);
    expect(screen.getByText("3 unchanged lines")).toBeTruthy();
  });
});

describe("toolRunSummaryPropsEqual (rich-chat-perf Phase 1, 1.T1)", () => {
  it("returns true for regrouped-but-identical tools", () => {
    const a = { tools: [tool({ id: "t1", toolName: "Bash", status: "completed" })], live: false, cwd: "/app" };
    // Regrouping reorders nothing but the array identity; field values unchanged.
    const b = { tools: [tool({ id: "t1", toolName: "Bash", status: "completed" })], live: false, cwd: "/app" };
    expect(toolRunSummaryPropsEqual(a, b)).toBe(true);
  });

  it("returns false when `status` changes", () => {
    const a = { tools: [tool({ id: "t1", status: "in_progress" })], live: true };
    const b = { tools: [tool({ id: "t1", status: "completed" })], live: true };
    expect(toolRunSummaryPropsEqual(a, b)).toBe(false);
  });

  it("returns false when `toolKind` changes", () => {
    const a = { tools: [tool({ id: "t1", toolKind: "read" })], live: false };
    const b = { tools: [tool({ id: "t1", toolKind: "edit" })], live: false };
    expect(toolRunSummaryPropsEqual(a, b)).toBe(false);
  });

  it("returns false when `result.content` changes", () => {
    const a = { tools: [tool({ id: "t1", result: { content: "old" } })], live: false };
    const b = { tools: [tool({ id: "t1", result: { content: "new" } })], live: false };
    expect(toolRunSummaryPropsEqual(a, b)).toBe(false);
  });

  it("returns false when a nested child's result arrives", () => {
    const childA: ToolCallEntry = { id: "c1", toolName: "Task" };
    const childB: ToolCallEntry = { id: "c1", toolName: "Task", result: { content: "done" } };
    const a = { tools: [tool({ id: "t1", toolName: "Task", children: [childA] })], live: false };
    const b = { tools: [tool({ id: "t1", toolName: "Task", children: [childB] })], live: false };
    expect(toolRunSummaryPropsEqual(a, b)).toBe(false);
  });
});

describe("ToolRunSummary — compact tool blocks", () => {
  it("collapses edit diff rows by default when compact is on", () => {
    mockCompactToolBlocks = true;
    const tools = [
      tool({
        toolName: "Edit",
        toolInput: { file_path: "/app/foo.ts", old_string: "a", new_string: "b" },
        status: "completed",
        diffs: [{ path: "/app/foo.ts", oldText: "a", newText: "b" }],
      }),
    ];
    render(<ToolRunSummary tools={tools} live={false} />);
    expect(document.querySelector(".diff-line")).toBeNull();
    const entryHeader = document.querySelector(".file-edit__header") as HTMLElement;
    fireEvent.click(entryHeader);
    expect(document.querySelector(".diff-line")).toBeTruthy();
  });
});

describe("ToolRunSummary — MCP tool rows start collapsed", () => {
  it("does not auto-expand the raw input JSON of an `other`-kind (e.g. Playwright) tool", () => {
    const tools = [
      { id: "m1", toolName: "mcp__playwright__browser_navigate", toolKind: "other", toolInput: { url: "https://example.com" } } as ToolCallEntry,
    ];
    render(<ToolRunSummary tools={tools} />);
    expect(screen.queryByText(/"url"/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /browser_navigate/ }));
    expect(screen.getByText(/"url"/)).toBeTruthy();
  });
});

describe("ToolRunSummary — find marks", () => {
  it("tool output marks only in scope 'all'", () => {
    const entry: ToolCallEntry = {
      id: "t1",
      toolName: "fetch",
      toolKind: "fetch",
      toolInput: { url: "https://example.com" },
      result: { content: "target-file.txt\nother.txt" },
    };

    // scope = messages -> no marks on tool output
    const { rerender, container } = render(
      <RowUiStateProvider>
        <FindMarksProvider terms={["target"]} scope="messages">
          <ToolRunSummary tools={[entry]} live={false} />
        </FindMarksProvider>
      </RowUiStateProvider>,
    );
    // Expand the tool row so output renders
    const header = container.querySelector(".chat-tool-entry__header");
    if (header) fireEvent.click(header);

    let marks = container.querySelectorAll("mark.find-hit");
    expect(marks.length).toBe(0);

    // scope = all -> marks appear on tool output
    rerender(
      <RowUiStateProvider>
        <FindMarksProvider terms={["target"]} scope="all">
          <ToolRunSummary tools={[entry]} live={false} />
        </FindMarksProvider>
      </RowUiStateProvider>,
    );
    marks = container.querySelectorAll("mark.find-hit");
    expect(marks.length).toBeGreaterThanOrEqual(1);
    expect(marks[0]?.textContent).toBe("target");
  });
});

describe("ToolRunSummary — edit blocks are rows of the run", () => {
  const tools = [
    tool({ id: "r1", toolName: "Read", toolKind: "read", toolInput: { file_path: "/a.ts" } }),
    tool({ id: "e1", toolName: "Edit", toolKind: "edit", diffs: [{ path: "/a.ts", oldText: "a\n", newText: "b\n" }] }),
    tool({ id: "b1", toolName: "Bash", toolKind: "execute", toolInput: { command: "ls" } }),
  ];

  it("one run, one summary; the edit block sits in the body in tool order", () => {
    render(<ToolRunSummary tools={tools} live={false} rowKey="k" />);
    expect(document.querySelectorAll(".chat-tool-run").length).toBe(1);
    const body = document.querySelector(".chat-tool-run__body")!;
    expect([...body.children].map((c) => c.className.split(" ")[0])).toEqual(["chat-tool-entry", "file-edit", "chat-tool-entry"]);
  });

  it("the block's bar is the row: chevron first, verb, no right chevron", () => {
    render(<ToolRunSummary tools={tools} live={false} rowKey="k" />);
    const header = document.querySelector(".file-edit__header")!;
    expect(header.children[0]?.classList.contains("chat-tool-entry__caret")).toBe(true);
    expect(header.querySelector(".file-edit__verb")?.textContent).toBe("Edited");
    expect(document.querySelector(".file-edit__chevron")).toBeNull();
  });

  it("folding the run hides the edit block", () => {
    render(<ToolRunSummary tools={tools} live={false} rowKey="k" />);
    fireEvent.click(document.querySelector(".chat-tool-run > button")!);
    expect(document.querySelector(".file-edit")).toBeNull();
  });
});
describe("ToolRunSummary links", () => {
  const resolveLink = vi.fn();
  const linkCtx: LinkContext = { api: { resolveLink } as unknown as ApiInstance, contextId: "wt1", scope: "worktree", cwd: "/work/repo" };
  /** Render one tool row inside a chat link context and expand it. */
  function renderRow(entry: ToolCallEntry, opts: { ctx?: boolean; expand?: boolean } = {}) {
    const ui = <ToolRunSummary tools={[entry]} cwd="/work/repo" />;
    render(opts.ctx === false ? ui : <LinkContextProvider value={linkCtx}>{ui}</LinkContextProvider>);
    if (opts.expand !== false) fireEvent.click(document.querySelector(".chat-tool-entry__header") as HTMLElement);
  }
  const readTool = (extra: Partial<ToolCallEntry> = {}) =>
    tool({ toolName: "Read", toolKind: "read", toolInput: { file_path: "/work/repo/src/a.rs" }, status: "completed", ...extra });
  const outputTool = (toolName: string, toolKind: ToolCallEntry["toolKind"], content: string) =>
    tool({ toolName, toolKind, toolInput: { command: "x" }, result: { content }, status: "completed" });

  beforeEach(() => {
    resolveLink.mockReset();
    resolveLink.mockResolvedValue({ status: "not_found" });
  });

  it("without a file context a file link in output is plain text; an external URL still opens a new tab", () => {
    renderRow(outputTool("Bash", undefined, "[link to file](src/a.ts) and [external](https://example.com)"), { ctx: false });
    const file = screen.getByText("link to file");
    expect(file.tagName).toBe("SPAN");
    expect(file.className).toContain("md-link-disabled");
    const external = screen.getByText("external").closest("a")!;
    expect(external.tagName).toBe("A");
    expect(external.getAttribute("target")).toBe("_blank");
  });

  it("Read row: the file name is a chip beside the fold toggle (never inside it); clicking it opens the RAW path with the cwd", async () => {
    renderRow(readTool({ locations: [{ path: "/work/repo/src/a.rs", line: 40 }] }), { expand: false });
    const chip = document.querySelector(".chat-tool-entry__header-row a.link-chip") as HTMLElement;
    expect(chip.textContent).toBe("a.rs");
    // No link nested in the button; the toggle keeps the file name in its accessible name.
    expect(document.querySelector("button a")).toBeNull();
    expect(chip.closest("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Read a.rs" })).toBeTruthy();
    expect(screen.queryByLabelText(/Open file/)).toBeNull();
    fireEvent.click(document.querySelector(".chat-tool-entry__header") as HTMLElement); // fold toggle: not an open
    expect(resolveLink).not.toHaveBeenCalled();
    fireEvent.click(chip);
    await vi.waitFor(() => expect(resolveLink).toHaveBeenCalledTimes(1));
    expect(resolveLink).toHaveBeenCalledWith("wt1", { path: "/work/repo/src/a.rs", cwd: "/work/repo" }, "worktree");
  });

  it("a read titled with its whole path shows the short verb, not the path twice", () => {
    renderRow(readTool({ toolName: "Read /work/repo/src/a.rs" }), { expand: false });
    expect(document.querySelector(".chat-tool-entry__name")?.textContent).toBe("Read");
    expect(screen.getByRole("button", { name: "Read a.rs" })).toBeTruthy();
  });

  it("the short verb also applies when the path comes with a line, and keeps a titled range", () => {
    renderRow(readTool({ toolName: "Read src/a.rs (10 - 50)", toolInput: {}, locations: [{ path: "/work/repo/src/a.rs", line: 10 }] }), { expand: false });
    expect(document.querySelector(".chat-tool-entry__name")?.textContent).toBe("Read (10 - 50)");
  });

  it("only real commands use the code font; a fetch URL is chat text", () => {
    render(
      <ToolRunSummary
        tools={[
          tool({ toolName: "Bash", toolKind: "execute", toolInput: { command: "ls -la" } }),
          tool({ toolName: "WebFetch", toolKind: "fetch", toolInput: { description: "fetch example page" } }),
        ]}
      />,
    );
    expect(screen.getByText("ls -la").className).toContain("chat-tool-entry__inline--code");
    expect(screen.getByText("fetch example page").className).not.toContain("--code");
  });

  it("subagent children: the count is in the right-hand trail", () => {
    render(
      <ToolRunSummary
        tools={[tool({ toolName: "Task", toolInput: { prompt: "go" }, children: [tool({ id: "c1", toolName: "Read", toolKind: "read", toolInput: { file_path: "/a/b.ts" } })] })]}
      />,
    );
    expect(document.querySelector(".chat-tool-entry__trail .chat-tool-entry__child-count")?.textContent).toBe("1 step");
  });

  it("Read row: the expanded folder line is a path link", () => {
    renderRow(readTool({ result: { content: "fn main() {}" } }));
    expect(document.querySelector(".chat-tool-entry__dir a.md-path-link")?.textContent).toBe("src/a.rs");
  });

  it.each([
    ["Bash output (markdown)", "Bash", "execute", ".chat-tool-entry__md a"],
    ["plain tool output (<pre>)", "Grep", "search", "pre a"],
  ] as const)("%s: `src/a.rs:12:use x` (grep -n) links the path to line 12", (_name, toolName, toolKind, selector) => {
    renderRow(outputTool(toolName, toolKind, "src/a.rs:12:use x"));
    const a = document.querySelector(selector) as HTMLAnchorElement;
    expect(a.getAttribute("href")).toContain("line=12");
    expect(a.textContent).toBe("src/a.rs:12");
  });
});
