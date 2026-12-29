import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createMockApi } from "@/api/mock";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { QuickOpen } from "./QuickOpen";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { registerCommand } from "@/lib/commands";
import { commandItems } from "./quickOpenItems";

async function setup(
  api: ApiInstance,
  props: { worktreeId?: string | null; scope?: FileScope } = {},
) {
  const onClose = vi.fn();
  render(
    <QuickOpen
      api={api}
      worktreeId={props.worktreeId ?? "wt-1"}
      open
      onClose={onClose}
      scope={props.scope}
    />,
  );
  return { onClose };
}

function input() {
  return screen.getByRole("searchbox") as HTMLInputElement;
}

/** A file row by its name (the match is underlined, so the text is split across elements). */
const findRow = (name: string) =>
  screen.findByText((_, el) => el?.className === "quick-open-file-name" && el.textContent === name);

describe("QuickOpen", () => {
  beforeEach(() => {
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    useWorkspaceStore.setState({
      activeFilePath: null,
      openFileTabsByWorktree: {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("5.T1: typing a plain query calls fileSearch and renders returned files", async () => {
    const api = createMockApi();
    const fileSearch = vi
      .spyOn(api, "fileSearch")
      .mockResolvedValue({ files: ["src/main.ts", "src/helper.ts"], truncated: false });

    await setup(api);

    fireEvent.change(input(), { target: { value: "main" } });

    await waitFor(() => {
      expect(fileSearch).toHaveBeenCalledWith("wt-1", "main", 50, expect.any(AbortSignal), "worktree");
    });
    expect(await findRow("main.ts")).toBeInTheDocument();
    expect(screen.getByText("helper.ts")).toBeInTheDocument();
  });

  it("5.T2: typing :43 shows the Go to line chip, fetches no search, and Enter jumps in the active file", async () => {
    const api = createMockApi();
    const fileSearch = vi.spyOn(api, "fileSearch").mockResolvedValue({ files: [], truncated: false });
    vi.spyOn(api, "getFile").mockResolvedValue("x\n".repeat(100));
    const setActiveFilePathAtLine = vi.spyOn(
      useWorkspaceStore.getState(),
      "setActiveFilePathAtLine",
    );
    useWorkspaceStore.setState({
      activeFilePath: "src/editor.ts",
      openFileTabsByWorktree: { "wt-1": ["src/editor.ts"] },
    });

    const { onClose } = await setup(api);

    fireEvent.change(input(), { target: { value: ":43" } });

    expect(fileSearch).not.toHaveBeenCalled();
    expect(screen.getByText("Go to line")).toBeInTheDocument();
    expect(screen.getByText("editor.ts")).toBeInTheDocument();
    expect(await screen.findByText("line 43")).toBeInTheDocument();

    fireEvent.keyDown(input(), { key: "Enter" });

    expect(setActiveFilePathAtLine).toHaveBeenCalledWith("wt-1", "src/editor.ts", 43);
    expect(onClose).toHaveBeenCalled();
  });

  it("5.T2b: bare ':' lists every open file; digits list the active file first, then only files long enough", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getFile").mockImplementation(async (_wt, path) =>
      path === "src/long.ts" ? "x\n".repeat(200) : "x\n".repeat(10),
    );
    const setActiveFilePathAtLine = vi.spyOn(
      useWorkspaceStore.getState(),
      "setActiveFilePathAtLine",
    );
    useWorkspaceStore.setState({
      activeFilePath: "src/short.ts",
      openFileTabsByWorktree: { "wt-1": ["src/long.ts", "src/short.ts", "src/tiny.ts"] },
    });

    const { onClose } = await setup(api);

    fireEvent.change(input(), { target: { value: ":" } });
    expect(screen.getAllByText("Go to line").length).toBeGreaterThan(0);
    expect(screen.getByText("long.ts")).toBeInTheDocument();
    expect(screen.getByText("short.ts")).toBeInTheDocument();
    expect(screen.getByText("tiny.ts")).toBeInTheDocument();

    fireEvent.change(input(), { target: { value: ":150" } });
    await waitFor(() => expect(screen.getByText("line 150 of 201")).toBeInTheDocument());
    // active file first (even though it only has ~11 lines), tiny.ts excluded
    const names = Array.from(document.querySelectorAll(".quick-open-file-name")).map((n) => n.textContent);
    expect(names).toEqual(["short.ts", "long.ts"]);
    expect(screen.getByText(/only 11 lines/)).toBeInTheDocument();

    // Enter targets the top row: the active file, clamped to its length
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(setActiveFilePathAtLine).toHaveBeenCalledWith("wt-1", "src/short.ts", 11);
    expect(onClose).toHaveBeenCalled();
  });

  it("5.T3: line mode with no open files explains why and Enter is a no-op", async () => {
    const api = createMockApi();
    const setActiveFilePathAtLine = vi.spyOn(
      useWorkspaceStore.getState(),
      "setActiveFilePathAtLine",
    );

    const { onClose } = await setup(api);

    fireEvent.change(input(), { target: { value: ":42" } });

    expect(screen.getByText(/No open files/)).toBeInTheDocument();

    fireEvent.keyDown(input(), { key: "Enter" });

    expect(setActiveFilePathAtLine).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("5.T4: > lists only commands, triggers no file search, and Enter runs the first", async () => {
    const api = createMockApi();
    const fileSearch = vi.spyOn(api, "fileSearch").mockResolvedValue({ files: [], truncated: false });
    const run = vi.fn();
    const off = registerCommand("splitRight", { run });

    const { onClose } = await setup(api);

    fireEvent.change(input(), { target: { value: ">split" } });

    expect(fileSearch).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    off();
  });

  it("a Vibe has no 'Search in files' command", () => {
    const off = registerCommand("searchInFiles", { run: vi.fn() });
    const keys = () => commandItems().map((i) => i.key);
    expect(keys()).toContain("cmd:searchInFiles");
    useWorkspaceStore.setState({ activeVibeContextId: "v1" });
    expect(keys()).not.toContain("cmd:searchInFiles");
    useWorkspaceStore.setState({ activeVibeContextId: null });
    off();
  });

  it("5.T4b: default mode shows hints for line jump and commands; clicking a hint enters that mode", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: [], truncated: false });

    await setup(api);

    const hints = screen.getByTestId("quick-open-hints");
    expect(hints).toHaveTextContent("go to line in an open file");
    expect(hints).toHaveTextContent("commands");

    fireEvent.click(screen.getByText(/go to line in an open file/));
    expect(input().value).toBe(":");
    expect(screen.getAllByText("Go to line").length).toBeGreaterThan(0);
  });

  it("5.T7: with no query, git-changed files come first ordered by most recent mtime; deleted are skipped", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({
      files: ["src/old.ts", "src/edited-old.ts", "src/gone.ts", "src/fresh.ts"],
      truncated: false,
    });
    vi.spyOn(api, "listChangedPaths").mockResolvedValue([
      { path: "src/edited-old.ts", status: "M", mtimeMs: 1000 },
      { path: "src/fresh.ts", status: "?", mtimeMs: 3000 },
      { path: "src/gone.ts", status: "D" },
      { path: "src/added.ts", status: "A", mtimeMs: 2000 },
    ]);

    await setup(api);

    await screen.findByText("fresh.ts");
    await waitFor(() => {
      const names = Array.from(document.querySelectorAll(".quick-open-file-name")).map((n) => n.textContent);
      expect(names).toEqual(["fresh.ts", "added.ts", "edited-old.ts", "old.ts", "gone.ts"]);
    });
    expect(screen.getByText("new")).toBeInTheDocument();
    expect(screen.getByText("added")).toBeInTheDocument();
    expect(screen.getByText("modified")).toBeInTheDocument();
  });

  it("5.T7b: typing a query drops the changed-first ordering", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: ["src/a.ts", "src/b.ts"], truncated: false });
    vi.spyOn(api, "listChangedPaths").mockResolvedValue([{ path: "src/b.ts", status: "M", mtimeMs: 5 }]);

    await setup(api);
    await screen.findByText("modified");

    fireEvent.change(input(), { target: { value: "ts" } });
    await waitFor(() => {
      const names = Array.from(document.querySelectorAll(".quick-open-file-name")).map((n) => n.textContent);
      expect(names).toEqual(["a.ts", "b.ts"]);
    });
    expect(screen.queryByText("modified")).not.toBeInTheDocument();
  });

  it("2.T12: under project scope, changed files come first in the list", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: [], truncated: false });
    vi.spyOn(api, "fileList").mockResolvedValue({ files: [], truncated: false, source: "node" });
    vi.spyOn(api, "listChangedPaths").mockResolvedValue([
      { path: "src/fresh.ts", status: "?", mtimeMs: 3000 },
      { path: "src/edited.ts", status: "M", mtimeMs: 1000 },
    ]);

    await setup(api, { worktreeId: "proj-1", scope: "project" });

    await screen.findByText("fresh.ts");
    await waitFor(() => {
      const names = Array.from(document.querySelectorAll(".quick-open-file-name")).map((n) => n.textContent);
      expect(names).toEqual(["fresh.ts", "edited.ts"]);
    });
    expect(screen.getByText("new")).toBeInTheDocument();
    expect(screen.getByText("modified")).toBeInTheDocument();
  });

  it("5.T5: selecting a file from worktree-scope results opens it via openFileTabNew", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: ["src/App.tsx"], truncated: false });
    const openFileTabNew = vi.spyOn(useWorkspaceStore.getState(), "openFileTabNew");
    const setActiveFileTabIdx = vi.spyOn(useWorkspaceStore.getState(), "setActiveFileTabIdx");
    const setToolPanelTab = vi.spyOn(useWorkspaceStore.getState(), "setToolPanelTab");

    const { onClose } = await setup(api);

    fireEvent.change(input(), { target: { value: "app" } });

    const item = await findRow("App.tsx");
    fireEvent.click(item);

    expect(openFileTabNew).toHaveBeenCalledWith("wt-1", "src/App.tsx");
    expect(setActiveFileTabIdx).not.toHaveBeenCalled();
    expect(setToolPanelTab).toHaveBeenCalledWith("files");
    expect(onClose).toHaveBeenCalled();
  });

  it("5.T5b: selecting an already-open file activates the existing tab via setActiveFileTabIdx", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: ["src/App.tsx"], truncated: false });
    useWorkspaceStore.setState({
      openFileTabsByWorktree: { "wt-1": ["src/App.tsx"] },
    });
    const openFileTabNew = vi.spyOn(useWorkspaceStore.getState(), "openFileTabNew");
    const setActiveFileTabIdx = vi.spyOn(useWorkspaceStore.getState(), "setActiveFileTabIdx");

    await setup(api);

    fireEvent.change(input(), { target: { value: "app" } });

    const item = await findRow("App.tsx");
    fireEvent.click(item);

    expect(setActiveFileTabIdx).toHaveBeenCalledWith("wt-1", 0);
    expect(openFileTabNew).not.toHaveBeenCalled();
  });

  it("5.T6: project-scope Quick Open queries fileSearch with project scope, never fileList", async () => {
    const api = createMockApi();
    const fileSearch = vi.spyOn(api, "fileSearch").mockResolvedValue({
      files: ["src/main.rs", "src/main_test.rs", "src/other/zz.rs"],
      truncated: false,
    });
    const fileList = vi.spyOn(api, "fileList");

    await setup(api, { worktreeId: "proj-1", scope: "project" });

    await waitFor(() => {
      expect(fileSearch).toHaveBeenCalledWith("proj-1", "", 50, expect.any(AbortSignal), "project");
    });
    expect(fileList).not.toHaveBeenCalled();
    expect(await screen.findByText("main.rs")).toBeInTheDocument();
  });

  // Regression: the daemon's file-search index only stays fresh (and only
  // survives — FileSearchIndex::evict) while some tree:watch is held for the
  // worktree. FileTreeSidebar/FilePreviewPane hold one, but only while the
  // Files tool-panel tab is active — Quick Open is reachable regardless of
  // which tab is showing, so it must hold its own watch while open.
  it("5.T7: holds its own tree:watch while open, and releases it on close (worktree scope only)", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: [], truncated: false });
    const send = vi.spyOn(api, "send");
    const onClose = vi.fn();

    const { rerender } = render(
      <QuickOpen api={api} worktreeId="wt-1" open onClose={onClose} />,
    );
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({ type: "tree:watch", worktreeId: "wt-1" }),
    );

    rerender(<QuickOpen api={api} worktreeId="wt-1" open={false} onClose={onClose} />);
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({ type: "tree:unwatch", worktreeId: "wt-1" }),
    );
  });

  it("5.T7b: project scope sends tree:watch with scope=project", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileList").mockResolvedValue({ files: [], truncated: false, source: "node" });
    const send = vi.spyOn(api, "send");

    const { rerender } = render(
      <QuickOpen api={api} worktreeId="proj-1" open onClose={vi.fn()} scope="project" />,
    );
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: "tree:watch",
        worktreeId: "proj-1",
        scope: "project",
      }),
    );

    rerender(
      <QuickOpen api={api} worktreeId="proj-1" open={false} onClose={vi.fn()} scope="project" />,
    );
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: "tree:unwatch",
        worktreeId: "proj-1",
        scope: "project",
      }),
    );
  });


  it("says indexing is taking longer than usual after 30s, never 'No files found'", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: [], truncated: false, indexing: true });
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    await setup(api);
    fireEvent.change(input(), { target: { value: "main" } });
    expect(await screen.findByText("Indexing files…")).toBeInTheDocument();
    skew = 31_000; // the next poll sees >30s of indexing
    expect(
      await screen.findByText("Indexing files… (taking longer than usual)", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("No files found")).toBeNull();
    vi.restoreAllMocks();
  });

  it("shows 'Indexing files…' instead of 'No files found' while the daemon indexes", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: [], truncated: false, indexing: true });
    await setup(api);
    fireEvent.change(input(), { target: { value: "main" } });
    expect(await screen.findByText("Indexing files…")).toBeInTheDocument();
    expect(screen.queryByText("No files found")).toBeNull();
    vi.restoreAllMocks();
  });

  it("omits Recent agents on empty query, omits Agents on plain query, and lists Agents on @ query", async () => {
    const api = createMockApi();
    vi.spyOn(api, "fileSearch").mockResolvedValue({ files: ["src/main.ts"], truncated: false });
    useServerStore.setState({
      sessions: [
        {
          id: "s-1",
          type: "agent",
          mode: "claude",
          name: "helper-agent",
          state: "idle",
          worktreeId: "wt-1",
          projectId: "proj-1",
          createdAt: "2026-01-01T00:00:00Z",
        } as never,
      ],
    });

    await setup(api);

    // (a) empty query omits "Recent agents"
    expect(screen.queryByRole("group", { name: "Recent agents" })).toBeNull();
    expect(screen.queryByText("helper-agent")).toBeNull();

    // (b) plain query omits "Agents"
    fireEvent.change(input(), { target: { value: "helper" } });
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();
    expect(screen.queryByText("helper-agent")).toBeNull();

    // (c) "@" query lists "Agents"
    fireEvent.change(input(), { target: { value: "@helper" } });
    expect(screen.getByRole("group", { name: "Agents" })).toBeInTheDocument();
    expect(screen.getByText((_, el) => el?.className === "quick-open-file-name" && el.textContent === "helper-agent")).toBeInTheDocument();
  });

  it("hints what to type, not 'Nothing matches', on an empty query with no place on screen", () => {
    render(<QuickOpen api={createMockApi()} worktreeId={null} open onClose={vi.fn()} />);

    expect(screen.getByText("Type to find places and commands. For agents, type @.")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing matches/)).toBeNull();

    fireEvent.change(input(), { target: { value: "zzz-no-such-thing" } });
    expect(screen.getByText(/Nothing matches/)).toBeInTheDocument();
  });
});
