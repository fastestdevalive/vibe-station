import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ToolDiff } from "@/api/types";
import type { ToolCallEntry } from "../toolFormat";
import { createRowUiStore, RowUiStateProvider } from "../rowUiState";
import { FindMarksProvider } from "../find/FindMarksContext";
import { useWorkspaceStore } from "@/hooks/useStore";
import { createMockApi } from "@/api/mock";
import { LinkContextProvider } from "@/components/links/LinkContextReact";
import { FileEditBlock } from "./FileEditBlock";

const dispatchSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/links/linkHandlers", async (orig) => ({
  ...(await orig<typeof import("@/lib/links/linkHandlers")>()),
  dispatchLink: dispatchSpy,
}));

const tool = (o: Partial<ToolCallEntry> = {}): ToolCallEntry => ({ id: "t1", toolName: "Edit", toolKind: "edit", ...o });
const diff = (o: Partial<ToolDiff> = {}): ToolDiff => ({ path: "/app/src/a.ts", oldText: "a\n", newText: "b\n", ...o });
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n") + "\n";

describe("FileEditBlock", () => {
  it("renders name, folder, counts and the diff; the header folds it", () => {
    render(<FileEditBlock tool={tool()} diffs={[diff()]} />);
    expect(document.querySelector(".file-edit__name")?.textContent).toBe("a.ts");
    expect(document.querySelector(".file-edit__counts")?.textContent).toContain("+1");
    expect(document.querySelector(".diff-line")).toBeTruthy();
    fireEvent.click(document.querySelector(".file-edit__header")!);
    expect(document.querySelector(".diff-line")).toBeNull();
  });

  it("Find opens a folded block through the row key", () => {
    const store = createRowUiStore();
    render(
      <RowUiStateProvider store={store}>
        <FileEditBlock tool={tool({ toolKind: "delete" })} diffs={[diff({ newText: "" })]} />
      </RowUiStateProvider>,
    );
    expect(document.querySelector(".diff-line")).toBeNull();
    act(() => store.set("tool:t1", true, false));
    expect(document.querySelector(".diff-line")).toBeTruthy();
  });

  it("a long block shows 14 rows and a Show-more button", () => {
    render(<FileEditBlock tool={tool({ toolName: "Write" })} diffs={[diff({ oldText: "", newText: lines(30) })]} />);
    expect(document.querySelectorAll(".diff-line").length).toBe(14);
    fireEvent.click(screen.getByText("Show 16 more lines"));
    expect(document.querySelectorAll(".diff-line").length).toBe(30);
  });

  it("failed without a diff says the file was not changed", () => {
    render(<FileEditBlock tool={tool({ status: "failed", locations: [{ path: "/app/src/a.ts" }] })} diffs={[]} />);
    expect(screen.getByText("The file was not changed")).toBeTruthy();
    expect(document.querySelector(".file-edit--failed")).toBeTruthy();
  });

  it("binary shows the tag and no lines; delete strikes the name", () => {
    const { unmount } = render(<FileEditBlock tool={tool()} diffs={[diff({ newText: "a\0b" })]} />);
    expect(screen.getByText("Binary file")).toBeTruthy();
    expect(document.querySelector(".diff-line")).toBeNull();
    unmount();
    render(<FileEditBlock tool={tool({ toolKind: "delete" })} diffs={[diff({ newText: "" })]} />);
    expect(document.querySelector(".file-edit__name--struck")).toBeTruthy();
  });

  it("an oversize diff shows its size", () => {
    render(<FileEditBlock tool={tool()} diffs={[diff({ newText: "(diff omitted — 219136 bytes)" })]} />);
    expect(screen.getByText("Diff too large to display, 214 KB")).toBeTruthy();
  });

  it("rename shows old → new", () => {
    render(<FileEditBlock tool={tool({ toolKind: "move", locations: [{ path: "/app/src/old.ts" }] })} diffs={[diff({ path: "/app/src/new.ts" })]} />);
    expect(document.querySelector(".file-edit__name")?.textContent).toBe("old.ts → new.ts");
  });

  it("D1: row numbers start at the location line, not 1", () => {
    render(<FileEditBlock tool={tool({ locations: [{ path: "/app/src/a.ts", line: 7 }] })} diffs={[diff()]} />);
    const rows = Array.from(document.querySelectorAll(".diff-line"));
    expect(rows.map((r) => r.getAttribute("data-old-line") ?? r.getAttribute("data-line"))).not.toContain("1");
    expect(rows.some((r) => r.getAttribute("data-line") === "7")).toBe(true);
  });

  it("D2: Open file dispatches a file target at the first changed line (raw path, session cwd)", () => {
    dispatchSpy.mockClear();
    render(<FileEditBlock tool={tool({ locations: [{ path: "/app/src/a.ts", line: 55 }] })} diffs={[diff()]} worktreeId="w1" cwd="/app" />);
    fireEvent.click(screen.getByLabelText(/Open file/));
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const [target, ctx] = dispatchSpy.mock.calls[0]!;
    expect(target).toEqual({ kind: "file", path: "/app/src/a.ts", line: 55 });
    expect(ctx).toMatchObject({ contextId: "w1", scope: "worktree", cwd: "/app" });
  });

  it("direct agent (no worktree): Open file targets the project's context with project scope", () => {
    dispatchSpy.mockClear();
    const prev = useWorkspaceStore.getState();
    useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: "proj-1" } as never);
    render(<FileEditBlock tool={tool({ locations: [{ path: "/app/src/a.ts", line: 55 }] })} diffs={[diff()]} />);
    fireEvent.click(screen.getByLabelText(/Open file/));
    const [target, ctx] = dispatchSpy.mock.calls[0]!;
    expect(target).toEqual({ kind: "file", path: "/app/src/a.ts", line: 55 });
    expect(ctx).toMatchObject({ contextId: "proj-1", scope: "project" });
    useWorkspaceStore.setState({
      activeWorktreeId: prev.activeWorktreeId,
      activeDirectContextId: prev.activeDirectContextId,
    } as never);
  });

  it("Vibe chat: Open file keeps the chat's vibe scope although it passes the Vibe id as worktreeId", () => {
    dispatchSpy.mockClear();
    render(
      <LinkContextProvider value={{ api: createMockApi(), contextId: "v1", scope: "vibe" }}>
        <FileEditBlock tool={tool()} diffs={[diff()]} worktreeId="v1" />
      </LinkContextProvider>,
    );
    fireEvent.click(screen.getByLabelText(/Open file/));
    expect(dispatchSpy.mock.calls[0]![1]).toMatchObject({ contextId: "v1", scope: "vibe" });
  });

  it("D3: Find text only inside a folded diff unfolds the block", () => {
    const store = createRowUiStore();
    render(
      <RowUiStateProvider store={store}>
        <FindMarksProvider terms={["zebra"]} scope="all">
          <FileEditBlock tool={tool({ toolKind: "delete" })} diffs={[diff({ oldText: "a zebra\n", newText: "" })]} />
        </FindMarksProvider>
      </RowUiStateProvider>,
    );
    expect(document.querySelector(".diff-line")).toBeTruthy();
    expect(store.get("tool:t1")).toBe(true);
  });

  it("D4: a failed edit shows no +/- counts", () => {
    render(<FileEditBlock tool={tool({ status: "failed" })} diffs={[diff()]} />);
    expect(document.querySelector(".file-edit__counts")).toBeNull();
  });

  it("no raw @@ line inside the body; a muted unchanged-lines row sits between places", () => {
    const base = { oldText: "a\nb\n", newText: "a\nc\n" };
    render(
      <FileEditBlock
        tool={tool()}
        diffs={[diff({ ...base, oldStart: 10, newStart: 10 }), diff({ ...base, oldStart: 50, newStart: 50 })]}
      />,
    );
    expect(document.body.textContent).not.toContain("@@");
    expect(document.querySelector(".preview-diff-hunk-header")).toBeNull();
    const gaps = document.querySelectorAll(".file-edit__gap");
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.textContent).toBe("38 unchanged lines");
  });

  it("one scroller per block, however many hunks", () => {
    const base = { oldText: "a\nb\n", newText: "a\nc\n" };
    render(
      <FileEditBlock
        tool={tool()}
        diffs={[diff({ ...base, oldStart: 10, newStart: 10 }), diff({ ...base, oldStart: 50, newStart: 50 })]}
      />,
    );
    expect(screen.getAllByRole("region", { name: /^Diff of / })).toHaveLength(1);
    expect(document.querySelectorAll(".preview-diff-root").length).toBe(2);
  });

  it("an uncertain cut reads only the ellipsis; touching places have no row", () => {
    const base = { oldText: "a\n", newText: "b\n" };
    const { unmount } = render(<FileEditBlock tool={tool()} diffs={[diff(base), diff(base)]} />);
    expect(document.querySelector(".file-edit__gap")?.textContent).toBe("⋯");
    unmount();
    render(
      <FileEditBlock tool={tool()} diffs={[diff({ ...base, oldStart: 5, newStart: 5 }), diff({ ...base, oldStart: 6, newStart: 6 })]} />,
    );
    expect(document.querySelector(".file-edit__gap")).toBeNull();
  });

  it("title bar: row chevron, verb, icon, name, then counts at the right", () => {
    render(<FileEditBlock tool={tool({ toolName: "Write" })} diffs={[diff({ oldText: undefined, newText: "x\n" })]} />);
    const header = document.querySelector(".file-edit__header")!;
    const kids = Array.from(header.children).map((e) => e.className.split(" ")[0]);
    expect(kids.slice(0, 4)).toEqual(["chat-tool-entry__caret", "file-edit__verb", "file-edit__icon", "file-edit__name"]);
    expect(kids[kids.length - 1]).toBe("file-edit__counts");
    expect(header.querySelector(".file-edit__verb")?.textContent).toBe("Created");
    expect(header.children[0]?.textContent).toBe("▾");
  });

  it("the line-number columns size to the largest line number", () => {
    render(<FileEditBlock tool={tool()} diffs={[diff({ oldText: "a\n", newText: "b\n", oldStart: 1200, newStart: 1200 })]} />);
    const body = document.querySelector<HTMLElement>(".file-edit__body")!;
    expect(body.style.getPropertyValue("--file-edit-digits")).toBe("4");
  });

  it("the gutter counts the start a tool location supplies, not a blind 1", () => {
    render(
      <FileEditBlock
        tool={tool({ locations: [{ path: "/app/src/a.ts", line: 1500 }] })}
        diffs={[diff({ oldText: "a\nb\n", newText: "c\nd\n" })]}
      />,
    );
    const body = document.querySelector<HTMLElement>(".file-edit__body")!;
    expect(body.style.getPropertyValue("--file-edit-digits")).toBe("4");
  });

  it("lines 90-99 keep a two-digit gutter (last line, not one past it)", () => {
    render(<FileEditBlock tool={tool()} diffs={[diff({ oldText: "x\n".repeat(10), newText: "y\n".repeat(10), oldStart: 90, newStart: 90 })]} />);
    const body = document.querySelector<HTMLElement>(".file-edit__body")!;
    expect(body.style.getPropertyValue("--file-edit-digits")).toBe("2");
  });

  it("Open file is left out for a deleted file and the whole row is the fold button", () => {
    render(<FileEditBlock tool={tool({ toolKind: "delete" })} diffs={[diff({ newText: "" })]} worktreeId="w1" />);
    expect(screen.queryByLabelText(/Open file/)).toBeNull();
    expect(screen.getByText("Deleted")).toBeTruthy();
  });

  it("failed shows plain 'Failed'", () => {
    render(<FileEditBlock tool={tool({ status: "failed" })} diffs={[diff()]} />);
    expect(screen.getByText("Failed")).toBeTruthy();
  });
});
