import { ApiError } from "@/api/errors";
import { act, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { GutterResult } from "@/api/types";
import { createMockApi } from "@/api/mock";
import { FilePreviewPane } from "./FilePreviewPane";
import { useWorkspaceStore } from "@/hooks/useStore";
import * as lspApi from "@/lib/lspApi";
import { HTML_FILE_MAX_BYTES } from "@/components/preview/htmlDocument";

/** The scope label ("Compared to HEAD" / "fork base" / "Commit diff") is the counts' tooltip now (tools-pane-rework B4). */
function statsTitle(): string | null {
  return document.querySelector(".file-strip__stats")?.getAttribute("title") ?? null;
}

/** The strip's one menu (tools-pane-rework B4.2). */
function openFileMenu(): void {
  fireEvent.click(screen.getByRole("button", { name: "File menu" }));
}

describe("FilePreviewPane — Phase 9 (diff-stat/scope-toggle in plain mode)", () => {
  const api = createMockApi();

  beforeEach(() => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });
  });

  it("9.T1 — scope 'none' on a modified file computes non-null diffStats from the local-diff fetch", async () => {
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(screen.getByLabelText("Diff line counts")).toBeInTheDocument();
    });
  });

  it("R1F-01 — the File menu is the last child of the preview strip (in flow); no font overlay", async () => {
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(screen.getByLabelText("Diff line counts")).toBeInTheDocument();
    });
    const strip = container.querySelector(".preview-diffinfo")!;
    expect(strip.lastElementChild).toHaveAttribute("aria-label", "File menu");
    expect(container.querySelectorAll(".preview-font-overlay")).toHaveLength(0);
  });

  it("R1F-01 — the error path renders the strip without font controls", async () => {
    const spy = vi.spyOn(api, "getFile").mockRejectedValue(new Error("boom"));
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(screen.getByText("boom")).toBeInTheDocument());
    expect(container.querySelector(".preview-diffinfo")).toBeTruthy();
    expect(container.querySelector(".preview-font-overlay")).toBeNull();
    spy.mockRestore();
  });

  it("a failed watcher refetch keeps the last good content instead of flipping to the raw error", async () => {
    // Regression: every refetch cleared the error and every failure set the browser's raw message, so a
    // run of failing refetches (worktree churn, a flaky link) strobed the pane between file and error.
    useWorkspaceStore.setState({ activeWorktreeId: "wt-1", activeFilePath: "README.md", diffScopeByWorktree: {} });
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument());

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spy = vi.spyOn(api, "getFile").mockRejectedValue(new TypeError("Failed to fetch"));
    act(() => {
      api.__test.emit({ type: "tree:changed", worktreeId: "wt-1", path: "", kind: "added" });
    });
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("keeping last content")));
    expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument();
    spy.mockRestore();
    warn.mockRestore();
  });

  it("a Vibe file has no diff counter: its folder has no git", async () => {
    const spy = vi.spyOn(api, "getFile").mockResolvedValue("one\ntwo\n");
    useWorkspaceStore.setState({ activeVibeContextId: "v1", activeWorktreeId: null, activeFilePath: "packing.txt", diffScopeByWorktree: {} });
    render(<FilePreviewPane api={api} worktreeId="v1" scope="vibe" />);
    await waitFor(() => expect(document.querySelector(".preview-body")).toHaveTextContent("two"));
    expect(screen.queryByLabelText("Diff line counts")).not.toBeInTheDocument();
    spy.mockRestore();
    useWorkspaceStore.setState({ activeVibeContextId: null });
  });

  it("9.T2 — scope 'branch' on a .md file populates fileBody (not null) after the fetch effect resolves", async () => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: { "wt-1": "branch" },
    });
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    // fileBody populated means the diff view has a real fallback (no
    // "Loading…" empty state) once the fetch resolves.
    await waitFor(() => {
      expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    });
    expect(statsTitle()).toBe("Compared to fork base");
  });

  it("never renders the previous file's body under a new path while the new fetch is in flight", async () => {
    // Regression: the old `fileBody` used to stay on screen after `path`
    // changed, so `MarkdownView` resolved the OLD file's relative image srcs
    // against the NEW file's directory (README's `./assets/logo.png` became
    // `docs/assets/logo.png` → 404, blob revoked, image blinked out).
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: {},
    });
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument();
    });

    const getFileSpy = vi.spyOn(api, "getFile").mockImplementation(() => new Promise(() => {}));
    act(() => {
      useWorkspaceStore.setState({ activeFilePath: "docs/GUIDE.md" });
    });
    // Stale README body must be gone immediately — not lingering under docs/.
    expect(screen.queryByRole("heading", { name: "Demo" })).not.toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    getFileSpy.mockRestore();
  });

  it("no longer renders a DiffScopeSelector in the diffInfo strip (toggle moved to FileTreeSidebar's header, single control)", async () => {
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      // diff-stat text is still present...
      expect(screen.getByLabelText("Diff line counts")).toBeInTheDocument();
    });
    // ...but the interactive local/branch chips are gone from this pane.
    expect(screen.queryByRole("button", { name: "local" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "branch" })).not.toBeInTheDocument();
  });

  it("still reacts to scope changes made elsewhere (e.g. FileTreeSidebar's header selector) via the shared diffScopeByWorktree store slice", async () => {
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(statsTitle()).toBe("Compared to HEAD");
    });
    act(() => {
      useWorkspaceStore.getState().setDiffScopeForWorktree("wt-1", "branch");
    });
    await waitFor(() => {
      expect(statsTitle()).toBe("Compared to fork base");
    });
  });

  it("project-scope plain preview fetches the local diff too (for the diff-stat strip), scoped to the project", async () => {
    // `GET /projects/:id/diff/*path?scope=local` exists (same route this
    // feature added for diff mode) — plain preview must use it, same as
    // worktree scope, not skip it. Previously this call was unconditionally
    // skipped for project scope, so diffStats fell back to a synthetic
    // "whole file is new" computation regardless of the file's real status.
    const getDiffSpy = vi.spyOn(api, "getDiff").mockResolvedValue("diff --git a/README.md b/README.md\n");
    useWorkspaceStore.setState({
      activeWorktreeId: "proj-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: {},
    });
    render(<FilePreviewPane api={api} worktreeId="proj-1" scope="project" />);

    await waitFor(() => {
      expect(getDiffSpy).toHaveBeenCalledWith("proj-1", "README.md", "local", undefined, "project", undefined);
    });

    getDiffSpy.mockRestore();
  });

  it("project-scope diff mode (Files header's toggle) actually renders a diff — the fix for the toggle being reachable but silently inert", async () => {
    // Regression guard: FilePreviewPane used to force scope to "none" for
    // any fileScope === "project" REGARDLESS of diffScopeByWorktree, so
    // FileTreeHeader's diff-view toggle turned the store slice to "local"
    // but the pane never noticed — clicking a changed file opened it as a
    // plain, undecorated file. `getDiff`'s project-scope threading already
    // existed (see the other project-scope tests in this file); the bug was
    // purely that `scope` never actually became "local" here.
    //
    // Also covers a second, sibling bug found in manual testing: the
    // "Compared to HEAD" label (asserted below) renders from `scope` alone,
    // regardless of whether the fetch actually succeeds — it does NOT prove
    // `getFile` was called correctly. `getFile(worktreeId, path)` in the
    // scope==="local" branch was missing its `fileScope` arg entirely
    // (unlike `getDiff`, right next to it), defaulting to "worktree" and
    // 404ing against the mock's worktree-only lookup ("Worktree '<id>' not
    // found" in the real daemon) — so this test also asserts the file body
    // actually rendered, which only happens if `getFile` succeeded.
    const getFileSpy = vi.spyOn(api, "getFile");
    const getDiffSpy = vi.spyOn(api, "getDiff").mockResolvedValue("diff --git a/README.md b/README.md\n");
    useWorkspaceStore.setState({
      activeWorktreeId: "proj-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: { "proj-1": "local" },
    });
    render(<FilePreviewPane api={api} worktreeId="proj-1" scope="project" />);

    await waitFor(() => {
      expect(getFileSpy).toHaveBeenCalledWith("proj-1", "README.md", "project");
      expect(getDiffSpy).toHaveBeenCalledWith("proj-1", "README.md", "local", undefined, "project", undefined);
    });
    // No hunks in this diff, so no counts (and no tooltip): the strip itself is the signal.
    await waitFor(() => expect(document.querySelector(".file-strip--file")).toBeTruthy());
    // `Promise.all([getFile, getDiff])` rejects as a whole if EITHER call
    // rejects, which flips the pane into its generic error state (a bare
    // `.empty-state` div showing the thrown message) instead of rendering
    // `.preview-body--code`/DiffView — the mock's getFile 404s
    // ("not found") for an unscoped call against a non-worktree id, exactly
    // like the real daemon's "Worktree '<id>' not found". If getFile were
    // still missing its `fileScope` arg, this assertion (not just the
    // scope-only "Compared to HEAD" label above) is what would catch it.
    await waitFor(() => {
      expect(document.querySelector(".preview-body")).toBeInTheDocument();
    });
    expect(screen.queryByText(/not found/i)).not.toBeInTheDocument();

    getFileSpy.mockRestore();
    getDiffSpy.mockRestore();
  });

  it("project-scope branch-scope getFile also threads fileScope (defensive — unreachable from the UI today, chips are hidden for project scope)", async () => {
    const getFileSpy = vi.spyOn(api, "getFile");
    const getDiffSpy = vi.spyOn(api, "getDiff").mockResolvedValue("diff --git a/README.md b/README.md\n");
    useWorkspaceStore.setState({
      activeWorktreeId: "proj-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: { "proj-1": "branch" },
    });
    render(<FilePreviewPane api={api} worktreeId="proj-1" scope="project" />);

    await waitFor(() => {
      expect(getFileSpy).toHaveBeenCalledWith("proj-1", "README.md", "project");
      expect(getDiffSpy).toHaveBeenCalledWith("proj-1", "README.md", "branch", undefined, "project", undefined, "base");
    });

    getFileSpy.mockRestore();
    getDiffSpy.mockRestore();
  });

  it("controlled mode does not render the interactive scope selector", async () => {
    render(
      <FilePreviewPane
        api={api}
        worktreeId="wt-1"
        controlled={{ path: "src/App.tsx", scope: "commit", commitSha: "abc123" }}
      />,
    );
    await waitFor(() => {
      expect(statsTitle()).toBe("Commit diff");
    });
    expect(screen.queryByRole("button", { name: "branch" })).not.toBeInTheDocument();
  });

  it("3.T6 — project-scope controlled commit mode threads fileScope into the getDiff call", async () => {
    const api = createMockApi();
    const getDiffSpy = vi.spyOn(api, "getDiff").mockResolvedValue("diff --git a/src/App.tsx b/src/App.tsx\n");
    useWorkspaceStore.setState({
      activeWorktreeId: "proj-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });

    render(
      <FilePreviewPane
        api={api}
        worktreeId="proj-1"
        scope="project"
        controlled={{ path: "src/App.tsx", scope: "commit", commitSha: "abc123" }}
      />,
    );
    await waitFor(() => {
      expect(getDiffSpy).toHaveBeenCalledWith("proj-1", "src/App.tsx", "commit", "abc123", "project", undefined);
    });

    getDiffSpy.mockRestore();
  });
});

describe("FilePreviewPane image files (3.T1 / TODO 2)", () => {
  it("renders a zoomable image for an image file via getFileBlob (not CodeView)", async () => {
    const api = createMockApi();
    const getFileBlobSpy = vi.spyOn(api, "getFileBlob");
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "assets/logo.png",
      diffScopeByWorktree: {},
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".zoomable-media")).toBeTruthy());
    expect(getFileBlobSpy).toHaveBeenCalledWith("wt-1", "assets/logo.png", "worktree");
    expect(container.querySelector(".workspace-code-viewer")).toBeNull();
    getFileBlobSpy.mockRestore();
  });

  it("renders CodeView for a non-image file and never calls getFileBlob", async () => {
    const api = createMockApi();
    const getFileBlobSpy = vi.spyOn(api, "getFileBlob");
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.ts",
      diffScopeByWorktree: {},
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());
    expect(getFileBlobSpy).not.toHaveBeenCalled();
    getFileBlobSpy.mockRestore();
  });
});

describe("FilePreviewPane — 3.T4 (scroll to pendingLineTarget, from search click-through)", () => {
  it("scrolls the matching line into view and highlights it; the target persists (not cleared) once consumed", async () => {
    const api = createMockApi();
    // "src/App.tsx" mock content is 3 lines (see mock.ts fileContents):
    //   1: export function App() {
    //   2:   return <div>hello</div>;
    //   3: }
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      pendingLineTarget: null,
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());

    const scrollSpy = vi.fn();
    // Stub scrollIntoView per-element (the global jsdom polyfill in
    // src/test/setup.ts is a shared no-op, not a spy we can assert on).
    for (const el of container.querySelectorAll(".workspace-code-line")) {
      (el as HTMLElement).scrollIntoView = scrollSpy;
    }

    act(() => {
      useWorkspaceStore.setState({
        pendingLineTarget: { worktreeId: "wt-1", path: "src/App.tsx", line: 2, matchText: null },
      });
    });

    await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: "center" }));

    // The line whose gutter reads "2" is the one that was scrolled to, and it
    // carries the line-highlight class.
    const lines = Array.from(container.querySelectorAll(".workspace-code-line"));
    const line2 = lines.find(
      (el) => el.querySelector(".workspace-code-gutter")?.textContent?.trim() === "2",
    );
    expect(line2?.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    expect(line2).toHaveClass("workspace-code-line--target");

    // Deliberately NOT cleared once consumed (unlike the old `pendingFileLine`
    // self-clearing design) — the target/highlight persists for as long as the
    // user is viewing that exact file, so live-review feedback ("the highlight
    // should show when the file opens") holds true, not just for one frame.
    await waitFor(() =>
      expect(useWorkspaceStore.getState().pendingLineTarget).toMatchObject({
        worktreeId: "wt-1",
        path: "src/App.tsx",
        line: 2,
        matchText: null,
      }),
    );
  });

  it("scrolls a diff-mode (DiffView) render too — regression: DiffView's .diff-line/.diff-gutter markup used to never match the old gutter-text-only lookup", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: { "wt-1": "local" },
      pendingLineTarget: null,
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".diff-line")).toBeTruthy());
    // Confirm this render is really DiffView, not CodeView (else the test
    // wouldn't be exercising the regression at all).
    expect(container.querySelector(".workspace-code-line")).toBeNull();

    const scrollSpy = vi.fn();
    for (const el of container.querySelectorAll(".diff-line")) {
      (el as HTMLElement).scrollIntoView = scrollSpy;
    }

    act(() => {
      useWorkspaceStore.setState({
        pendingLineTarget: { worktreeId: "wt-1", path: "src/App.tsx", line: 2, matchText: null },
      });
    });

    await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: "center" }));
    const target = container.querySelector('[data-line="2"]');
    expect(target?.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  });

  describe("diff scroll map — row-index scale", () => {
    // A hunk starting at line 800 in a 4-row diff: `data-line` (800..802) and
    // the diff row index (1..4) are different scales.
    const farDiff = [
      "diff --git a/src/App.tsx b/src/App.tsx",
      "--- a/src/App.tsx",
      "+++ b/src/App.tsx",
      "@@ -800,2 +800,3 @@",
      " context 800",
      "-old 801",
      "+new 801",
      "+new 802",
    ].join("\n");

    function openFarDiff(layoutMode: "inline" | "side-by-side") {
      const api = createMockApi();
      vi.spyOn(api, "getDiff").mockResolvedValue(farDiff);
      useWorkspaceStore.setState({
        activeWorktreeId: "wt-1",
        activeFilePath: "src/App.tsx",
        diffScopeByWorktree: { "wt-1": "local" },
        diffLayoutMode: layoutMode,
        pendingLineTarget: null,
      });
      return api;
    }

    /** jsdom reports 0 for every scroll box: give the preview body a viewport
     *  so the scroll map activates, and the track a height so a click lands. */
    async function withScrollMetrics<T>(fn: () => Promise<T>): Promise<T> {
      const scrollHeightSpy = vi
        .spyOn(Element.prototype, "scrollHeight", "get")
        .mockImplementation(function (this: Element) {
          return this.classList?.contains("preview-body") ? 2000 : 0;
        });
      const clientHeightSpy = vi
        .spyOn(Element.prototype, "clientHeight", "get")
        .mockImplementation(function (this: Element) {
          if (this.classList?.contains("preview-body")) return 500;
          if (this.classList?.contains("scrollmap-track-container")) return 500;
          return 0;
        });
      try {
        return await fn();
      } finally {
        scrollHeightSpy.mockRestore();
        clientHeightSpy.mockRestore();
        useWorkspaceStore.setState({ diffLayoutMode: "inline" });
      }
    }

    function spyOnRows(container: HTMLElement) {
      const rows = Array.from(container.querySelectorAll<HTMLElement>(".diff-line[data-diff-row]"));
      const rowSpies = new Map<HTMLElement, ReturnType<typeof vi.fn>>();
      for (const row of rows) {
        const spy = vi.fn();
        row.scrollIntoView = spy;
        rowSpies.set(row, spy);
      }
      return { rows, rowSpies };
    }

    it("inline: a mark click jumps to that diff ROW, whose new-file line is 801", async () => {
      const api = openFarDiff("inline");
      await withScrollMetrics(async () => {
        const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
        await waitFor(() => expect(container.querySelectorAll(".diff-line[data-diff-row]")).toHaveLength(4));
        const { rows, rowSpies } = spyOnRows(container);

        await waitFor(() => expect(container.querySelector(".scrollmap-track-container")).toBeTruthy());
        const track = container.querySelector<HTMLElement>(".scrollmap-track-container");
        // y=300 of a 500px track: inside the "added" mark, whose first row is 3.
        fireEvent.pointerDown(track!, { clientY: 300, button: 0, pointerId: 1 });

        const target = container.querySelector<HTMLElement>('.diff-line[data-diff-row="3"]');
        expect(target).toBeTruthy();
        await waitFor(() => expect(rowSpies.get(target!)).toHaveBeenCalledWith({ block: "start" }));
        // Row 3 of the diff carries new-file line 801 — the two scales differ,
        // and the jump must use the row one.
        expect(target!.getAttribute("data-line")).toBe("801");
        for (const row of rows) {
          if (row === target) continue;
          expect(rowSpies.get(row)).not.toHaveBeenCalled();
        }
      });
    });

    it("untracked file (no diff text): the scroll map uses the same all-added hunk the diff view shows", async () => {
      const api = createMockApi();
      vi.spyOn(api, "getDiff").mockResolvedValue("");
      useWorkspaceStore.setState({
        activeWorktreeId: "wt-1",
        activeFilePath: "src/App.tsx",
        diffScopeByWorktree: { "wt-1": "local" },
        diffLayoutMode: "inline",
        pendingLineTarget: null,
      });
      await withScrollMetrics(async () => {
        const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
        await waitFor(() => expect(container.querySelectorAll(".diff-line[data-diff-row]").length).toBeGreaterThan(0));
        const rowCount = container.querySelectorAll(".diff-line[data-diff-row]").length;

        await waitFor(() => expect(container.querySelector(".scrollmap-track-container")).toBeTruthy());
        const marks = container.querySelectorAll<HTMLElement>(".scrollmap-pixel-mark");
        expect(marks).toHaveLength(1);
        expect(marks[0]!.dataset.kind).toBe("added");
        // One mark over every diff row: it spans the whole 500px track.
        expect(marks[0]!.style.top).toBe("0px");
        expect(marks[0]!.style.height).toBe("500px");
        expect(rowCount).toBeGreaterThan(0);
      });
    });

    it("side-by-side: a mark click jumps to the pair row carrying that row index", async () => {
      const api = openFarDiff("side-by-side");
      await withScrollMetrics(async () => {
        const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
        await waitFor(() => expect(container.querySelector(".preview-diff-side-by-side")).toBeTruthy());
        await waitFor(() => expect(container.querySelectorAll(".diff-line[data-diff-row]").length).toBeGreaterThan(0));
        const { rows, rowSpies } = spyOnRows(container);

        const track = container.querySelector<HTMLElement>(".scrollmap-track-container");
        expect(track).toBeTruthy();
        // y=126 of a 500px track: inside the "deleted" mark, whose row is 2.
        fireEvent.pointerDown(track!, { clientY: 126, button: 0, pointerId: 1 });

        const target = container.querySelector<HTMLElement>('.diff-line[data-diff-row="2"]');
        expect(target).toBeTruthy();
        await waitFor(() => expect(rowSpies.get(target!)).toHaveBeenCalledWith({ block: "start" }));
        expect(target!.getAttribute("data-side")).toBe("old");
        for (const row of rows) {
          if (row === target) continue;
          expect(rowSpies.get(row)).not.toHaveBeenCalled();
        }
      });
    });
  });

  it("renders the line-highlight AND matched-text mark end-to-end when pendingLineTarget carries matchText", async () => {
    const api = createMockApi();
    // "src/App.tsx" line 2 is `  return <div>hello</div>;` (mock.ts fileContents).
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      pendingLineTarget: { worktreeId: "wt-1", path: "src/App.tsx", line: 2, matchText: "hello" },
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());

    await waitFor(() => {
      const mark = container.querySelector("mark.workspace-code-match");
      expect(mark).toBeTruthy();
      expect(mark?.textContent).toBe("hello");
    });
    const lines = Array.from(container.querySelectorAll(".workspace-code-line"));
    const line2 = lines.find(
      (el) => el.querySelector(".workspace-code-gutter")?.textContent?.trim() === "2",
    );
    expect(line2).toHaveClass("workspace-code-line--target");
  });

  it("2.T4 — a range in a rendered .md flashes the innermost overlapping [data-sl] blocks", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: {},
      pendingLineTarget: { worktreeId: "wt-1", path: "README.md", line: 3, endLine: 4, matchText: null },
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await vi.waitFor(() => {
      const flashed = container.querySelectorAll("[data-sl].workspace-line-highlight");
      expect(Array.from(flashed).map((e) => e.textContent)).toEqual(["item one", "item two"]);
    });
  });

  it("2.T4 — a line past EOF clamps to the last line instead of staying pending", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      pendingLineTarget: { worktreeId: "wt-1", path: "src/App.tsx", line: 9999, matchText: null },
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());
    await vi.waitFor(() => {
      const rows = container.querySelectorAll(".workspace-code-line");
      expect(rows[rows.length - 1]).toHaveClass("workspace-line-highlight");
    });
  });

  it("does not scroll when pendingLineTarget is null", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      pendingLineTarget: null,
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());

    const scrollSpy = vi.fn();
    for (const el of container.querySelectorAll(".workspace-code-line")) {
      (el as HTMLElement).scrollIntoView = scrollSpy;
    }

    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it("highlights the jumped-to line, removing the highlight after 5s (and never leaves two lines highlighted at once)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockApi();
      useWorkspaceStore.setState({
        activeWorktreeId: "wt-1",
        activeFilePath: "src/App.tsx",
        diffScopeByWorktree: {},
        pendingLineTarget: null,
      });
      const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
      await vi.waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());

      act(() => {
        useWorkspaceStore.setState({
          pendingLineTarget: { worktreeId: "wt-1", path: "src/App.tsx", line: 2, matchText: null },
        });
      });
      await vi.waitFor(() => expect(container.querySelector('[data-line="2"]')).toHaveClass("workspace-line-highlight"));

      const line2 = container.querySelector('[data-line="2"]');
      expect(line2).toHaveClass("workspace-line-highlight");
      expect(container.querySelectorAll(".workspace-line-highlight")).toHaveLength(1);

      // A second jump before the first highlight expires moves the highlight,
      // never leaving two lines lit at once.
      act(() => {
        useWorkspaceStore.setState({
          pendingLineTarget: { worktreeId: "wt-1", path: "src/App.tsx", line: 1, matchText: null },
        });
      });
      await vi.waitFor(() => expect(container.querySelector('[data-line="1"]')).toHaveClass("workspace-line-highlight"));
      expect(container.querySelector('[data-line="1"]')).toHaveClass("workspace-line-highlight");
      expect(container.querySelectorAll(".workspace-line-highlight")).toHaveLength(1);

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(container.querySelectorAll(".workspace-line-highlight")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R1F-08 — range flash survives late getGutter resolution on big.ts lines 10-20 and clears after 5s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockApi();
      const bigBody = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
      vi.spyOn(api, "getFile").mockResolvedValue(bigBody);
      let resolveGutter!: (res: GutterResult) => void;
      vi.spyOn(api, "getGutter").mockImplementation(
        () =>
          new Promise<GutterResult>((r) => {
            resolveGutter = r;
          }),
      );

      useWorkspaceStore.setState({
        activeWorktreeId: "wt-1",
        activeFilePath: "src/big.ts",
        diffScopeByWorktree: {},
        pendingLineTarget: { worktreeId: "wt-1", path: "src/big.ts", line: 10, endLine: 20, matchText: null, seq: 1 },
      });
      const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
      await vi.waitFor(() => {
        for (let n = 10; n <= 20; n++) {
          expect(container.querySelector(`[data-line="${n}"]`)).toHaveClass("workspace-line-highlight");
        }
      });

      // Gutter marks arrive after the jump and mark line 15 as modified.
      await act(async () => {
        resolveGutter({
          added: [],
          modified: [15],
          deleted: [],
        });
      });

      await vi.waitFor(() => {
        expect(container.querySelector('[data-line="15"]')).toHaveClass("workspace-code-line--modified");
      });
      for (let n = 10; n <= 20; n++) {
        expect(container.querySelector(`[data-line="${n}"]`)).toHaveClass("workspace-line-highlight");
      }

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(container.querySelectorAll(".workspace-line-highlight")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("FilePreviewPane — commit view 'View source'", () => {
  it("opens the file as a plain Files tab; hidden for deleted files", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getDiff").mockResolvedValue("");
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      openFileTabsByWorktree: {},
      diffScopeByWorktree: { "wt-1": "local" },
    });
    const { rerender } = render(
      <FilePreviewPane
        api={api}
        worktreeId="wt-1"
        controlled={{ path: "src/App.tsx", scope: "commit", commitSha: "abc123" }}
      />,
    );
    // "View source" is now "Open in Files" in the strip's File menu (tools-pane-rework B4.2).
    openFileMenu();
    const btn = await screen.findByRole("menuitem", { name: "Open in Files" });
    fireEvent.click(btn);
    const st = useWorkspaceStore.getState();
    expect(st.openFileTabsByWorktree["wt-1"]).toEqual(["src/App.tsx"]);
    expect(st.activeFilePath).toBe("src/App.tsx");
    expect(st.diffScopeByWorktree["wt-1"]).toBe("none");

    rerender(
      <FilePreviewPane
        api={api}
        worktreeId="wt-1"
        controlled={{ path: "src/App.tsx", scope: "commit", commitSha: "abc123", deleted: true }}
      />,
    );
    openFileMenu();
    expect(screen.queryByRole("menuitem", { name: "Open in Files" })).toBeNull();
  });
});

describe("FilePreviewPane — 5.T3 (git gutter marks on modified files)", () => {
  it("shows gutter marks when getGutter returns added/modified data", async () => {
    const api = createMockApi();
    const gutterResult: GutterResult = {
      added: [2, 3],
      deleted: [],
      modified: [1],
    };
    const getGutterSpy = vi.spyOn(api, "getGutter").mockResolvedValue(gutterResult);

    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

    await waitFor(() => {
      const addedLines = container.querySelectorAll(".workspace-code-line--added");
      expect(addedLines.length).toBeGreaterThan(0);
    });

    const modifiedLines = container.querySelectorAll(".workspace-code-line--modified");
    expect(modifiedLines.length).toBeGreaterThan(0);

    getGutterSpy.mockRestore();
  });

  it("asks for branch-relative gutter marks when the tree scope is Branch", async () => {
    const api = createMockApi();
    const getGutterSpy = vi
      .spyOn(api, "getGutter")
      .mockResolvedValue({ added: [], deleted: [], modified: [] });
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      treeScopeByWorktree: { "wt-1": "branch" },
    });
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(getGutterSpy).toHaveBeenCalled());
    expect(getGutterSpy.mock.calls[0]![4]).toBe("branch");
    useWorkspaceStore.setState({ treeScopeByWorktree: {} });
    getGutterSpy.mockRestore();
  });

  it("shows no gutter marks when getGutter returns empty data", async () => {
    const api = createMockApi();
    const gutterResult: GutterResult = {
      added: [],
      deleted: [],
      modified: [],
    };
    const getGutterSpy = vi.spyOn(api, "getGutter").mockResolvedValue(gutterResult);

    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());

    const markedLines = container.querySelectorAll(".workspace-code-line--added, .workspace-code-line--modified, .workspace-code-line--deleted");
    expect(markedLines.length).toBe(0);

    getGutterSpy.mockRestore();
  });

  it("Bug 7: polls gutter marks so terminal git add/commit is picked up, and follows changed marks", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockApi();
      const getGutterSpy = vi
        .spyOn(api, "getGutter")
        .mockResolvedValueOnce({ added: [2], deleted: [], modified: [] })
        .mockResolvedValue({ added: [], deleted: [], modified: [] });

      useWorkspaceStore.setState({
        activeWorktreeId: "wt-1",
        activeFilePath: "src/App.tsx",
        diffScopeByWorktree: {},
      });
      const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

      await vi.waitFor(() => expect(getGutterSpy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(container.querySelectorAll(".workspace-code-line--added").length).toBe(1));

      // No WS event at all — advance past the 2s poll (simulates `git commit`
      // in a terminal).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      await vi.waitFor(() => expect(getGutterSpy.mock.calls.length).toBeGreaterThanOrEqual(2));
      await vi.waitFor(() => expect(container.querySelectorAll(".workspace-code-line--added").length).toBe(0));

      getGutterSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("L7: stops polling gutter marks after a 404 (file not in this context)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockApi();
      const getGutterSpy = vi
        .spyOn(api, "getGutter")
        .mockRejectedValue(new ApiError("not found", 404));

      useWorkspaceStore.setState({
        activeWorktreeId: "wt-1",
        activeFilePath: "src/App.tsx",
        diffScopeByWorktree: {},
      });
      render(<FilePreviewPane api={api} worktreeId="wt-1" />);
      await vi.waitFor(() => expect(getGutterSpy).toHaveBeenCalled());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      const settled = getGutterSpy.mock.calls.length;
      // Without the stop, the 2s poll would add ~5 more calls here.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000);
      });
      expect(getGutterSpy.mock.calls.length).toBe(settled);
      getGutterSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Bug 7: CodeView picker state survives the gutter poll's re-render (equal lspFileRef)", async () => {
    const api = createMockApi();
    vi.spyOn(lspApi, "getDefinition").mockResolvedValue({
      locations: [
        { external: false, path: "/src/alpha.ts", line: 10, character: 0, preview: "fn alpha()", confidence: "lsp" },
        { external: false, path: "/src/beta.ts", line: 20, character: 0, preview: "fn beta()", confidence: "lsp" },
      ],
    });

    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

    const content = (await vi.waitFor(() => {
      const el = container.querySelector(".workspace-code-content");
      if (!el) throw new Error("code content not rendered yet");
      return el;
    }))!;

    // Open the definition picker.
    fireEvent.mouseDown(content, { clientX: 50, clientY: 50, ctrlKey: true });
    fireEvent.mouseUp(content, { clientX: 50, clientY: 50, ctrlKey: true });
    fireEvent.click(content, { clientX: 50, clientY: 50, ctrlKey: true });
    expect(await screen.findByRole("dialog", { name: "Go to definition" })).toBeInTheDocument();

    // Simulate the 2s gutter poll's re-render (preview font bump re-renders
    // the pane): the memoized lspFileRef keeps CodeView's file-switch effect
    // from re-running, so the picker stays open.
    await act(async () => {
      useWorkspaceStore.getState().bumpPreviewFont(0.1);
    });

    expect(screen.getByRole("dialog", { name: "Go to definition" })).toBeInTheDocument();
    expect(screen.getByText("/src/alpha.ts:11")).toBeInTheDocument();
    expect(screen.getByText("/src/beta.ts:21")).toBeInTheDocument();
  });

  it("Bug 8: deleted line mark does not overwrite added/modified mark on the same line", async () => {
    const api = createMockApi();
    const gutterResult: GutterResult = {
      added: [],
      deleted: [1],
      modified: [1],
    };
    const getGutterSpy = vi.spyOn(api, "getGutter").mockResolvedValue(gutterResult);

    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });

    const { container } = render(<FilePreviewPane worktreeId="wt-1" api={api} />);

    await waitFor(() => {
      const line1 = container.querySelector(".workspace-code-line");
      expect(line1).toHaveClass("workspace-code-line--modified");
      expect(line1).toHaveClass("workspace-code-line--deleted");
    });

    getGutterSpy.mockRestore();
  });

  it("Bug 9: deletion before line 1 (sentinel 0) renders deleted-top variant on line 1", async () => {
    const api = createMockApi();
    const gutterResult: GutterResult = {
      added: [],
      deleted: [0],
      modified: [],
    };
    const getGutterSpy = vi.spyOn(api, "getGutter").mockResolvedValue(gutterResult);

    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });

    const { container } = render(<FilePreviewPane worktreeId="wt-1" api={api} />);

    await waitFor(() => {
      const line1 = container.querySelector(".workspace-code-line");
      expect(line1).toHaveClass("workspace-code-line--deleted-top");
      expect(line1).not.toHaveClass("workspace-code-line--deleted");
    });

    getGutterSpy.mockRestore();
  });
});

describe("FilePreviewPane — 5.T4 (markdown raw-view toggle)", () => {
  it("rendered markdown view shows no gutter marks", async () => {
    const api = createMockApi();
    const gutterResult: GutterResult = {
      added: [1, 2],
      deleted: [],
      modified: [],
    };
    const getGutterSpy = vi.spyOn(api, "getGutter").mockResolvedValue(gutterResult);

    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: {},
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument();
    });

    // Rendered markdown view should never show gutter marks (MarkdownView != CodeView)
    const markedLines = container.querySelectorAll(".workspace-code-line--added, .workspace-code-line--modified");
    expect(markedLines.length).toBe(0);

    getGutterSpy.mockRestore();
  });

  it("markdown files have no source/rendered toggle — plain mode is always rendered", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: {},
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: /View source|View rendered markdown/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Source")).not.toBeInTheDocument();
    expect(screen.queryByText("Formatted")).not.toBeInTheDocument();
    expect(container.querySelector(".preview-body")?.className).not.toContain("preview-body--code");
  });

  it("markdown file with git diff enabled shows the diff, not the rendered preview, and no toggle", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: { "wt-1": "branch" },
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

    await waitFor(() => {
      expect(statsTitle()).toBe("Compared to fork base");
    });

    expect(screen.queryByRole("heading", { name: "Demo" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /View source|View rendered markdown/ })).not.toBeInTheDocument();
    expect(container.querySelector(".preview-body")?.className).toContain("preview-body--code");
  });
});

// File-watch leak fix, Phase 4 — catch-up refetch on a genuine WS reconnect.
// While a file is open and the user doesn't navigate away, the only thing
// that refreshes it is a `file:changed` push — lost across a socket drop
// until the client replays the watch. `ws:open` (emitted by client.ts only
// AFTER that replay is sent) triggers one extra fetch to catch up on
// whatever changed during the disconnected window.
describe("FilePreviewPane — file-watch leak fix Phase 4 (ws:open catch-up refetch)", () => {
  it("does not refetch on the FIRST ws:open (mount already fetched fresh) but does on the SECOND (a real reconnect)", async () => {
    const api = createMockApi();
    const getFileSpy = vi.spyOn(api, "getFile").mockResolvedValue("content");
    const onSpy = vi.spyOn(api, "on");
    // A cold load: the socket is not up yet, so the first ws:open is the initial connect.
    api.mockSetConnectionState("connecting");
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
    });

    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(getFileSpy).toHaveBeenCalledTimes(1));

    const handlers = onSpy.mock.calls.filter(([type]) => type === "ws:open").map(([, h]) => h);
    expect(handlers.length, "FilePreviewPane must subscribe to ws:open").toBeGreaterThan(0);
    const handler = (ev: { type: "ws:open" }) => handlers.forEach((h) => h(ev));

    // First ws:open — the initial connect. Already covered by the mount
    // fetch above; must NOT trigger a redundant extra fetch.
    act(() => {
      handler({ type: "ws:open" });
    });
    await Promise.resolve();
    expect(getFileSpy).toHaveBeenCalledTimes(1);

    // Second ws:open — an actual reconnect. Must trigger a fresh catch-up
    // fetch, since content may have changed during the disconnected window.
    act(() => {
      handler({ type: "ws:open" });
    });
    await waitFor(() => expect(getFileSpy).toHaveBeenCalledTimes(2));
  });
});

describe("FilePreviewPane — Phase 2 peekFile (B3 precedence + B2 consumed-tracking)", () => {
  it("renders peekFile's path when set and worktreeId matches, even though activeFilePath points elsewhere", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      peekFile: { worktreeId: "wt-1", path: "README.md", line: 1, matchText: null, source: "search" },
    });
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    // Peek (README.md) wins over activeFilePath (src/App.tsx) when context-matched.
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument();
    });
  });

  it("falls back to activeFilePath when peekFile is null", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      peekFile: null,
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());
  });

  it("falls back to activeFilePath when peekFile.worktreeId doesn't match this pane's worktreeId (B3)", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      // Peek is for a DIFFERENT worktree — must not leak into this pane.
      peekFile: { worktreeId: "wt-2", path: "README.md", line: 1, matchText: null, source: "search" },
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    // Shows App.tsx (activeFilePath), NOT README.md (mismatched peek).
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());
    expect(screen.queryByRole("heading", { name: "Demo" })).not.toBeInTheDocument();
  });

  it("controlled mode ignores peekFile entirely (peek never leaks into the VCS commit view)", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      peekFile: { worktreeId: "wt-1", path: "README.md", line: 1, matchText: null, source: "search" },
    });
    render(
      <FilePreviewPane
        api={api}
        worktreeId="wt-1"
        controlled={{ path: "src/App.tsx", scope: "commit", commitSha: "abc123" }}
      />,
    );
    await waitFor(() => expect(statsTitle()).toBe("Commit diff"));
  });

  it("a peek-sourced scroll-to-line does not re-fire on an unrelated re-render once consumed (B2)", async () => {
    // Regression coverage note: this used to toggle the markdown raw/formatted
    // view (since removed from the component entirely) to force a re-render
    // without changing the peek's `path#line` key. Re-setting `peekFile` to
    // the exact same value is a more direct trigger for the same scenario —
    // "some unrelated state change causes a re-render; the already-consumed
    // key must not re-fire the scroll".
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      diffScopeByWorktree: {},
      peekFile: { worktreeId: "wt-1", path: "README.md", line: 1, matchText: null, source: "search" },
      pendingLineTarget: null,
    });
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument());

    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      // Markdown's rendered view has no `.workspace-code-line` elements, so the
      // initial peek scroll can't have fired yet — nothing to assert there.
      expect(scrollSpy).not.toHaveBeenCalled();

      // Re-set peekFile to the SAME value — a re-render with an unchanged key.
      // Must not (re-)fire a scroll, since there's still no matching line
      // element on screen (rendered Markdown never grows one for this key).
      act(() => {
        useWorkspaceStore.setState({
          peekFile: { worktreeId: "wt-1", path: "README.md", line: 1, matchText: null, source: "search" },
        });
      });
      await Promise.resolve();
      expect(scrollSpy).not.toHaveBeenCalled();
    } finally {
      scrollSpy.mockRestore();
    }
  });

  it("B-1 — crossing to a new file at the SAME line number re-arms the scroll", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      peekFile: { worktreeId: "wt-1", path: "src/App.tsx", line: 1, matchText: null, source: "search" },
      pendingLineTarget: null,
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());

    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      // Move the peek to a DIFFERENT file at the SAME line number (1). The line
      // VALUE doesn't change (still 1), but the path does — this must re-arm the
      // scroll (B-1); previously the path-capture effect only keyed on the line
      // value, so it never re-ran and the stale-path guard silently dropped the
      // scroll in the new file.
      act(() => {
        useWorkspaceStore.setState({
          peekFile: { worktreeId: "wt-1", path: "src/main.tsx", line: 1, matchText: null, source: "search" },
        });
      });

      // main.tsx (single line, gutter "1") must actually be scrolled to.
      await waitFor(() => {
        const lines = Array.from(container.querySelectorAll(".workspace-code-line"));
        const mainLine = lines.find(
          (el) => el.querySelector(".workspace-code-gutter")?.textContent?.trim() === "1",
        );
        expect(mainLine?.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
      });
    } finally {
      scrollSpy.mockRestore();
    }
  });

  it("B-2 — arrowing back UP to an already-visited line re-scrolls to it", async () => {
    const api = createMockApi();
    // A file with enough lines (1..40) so the multi-line peek scenario works.
    const body = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const getFileSpy = vi.spyOn(api, "getFile").mockResolvedValue(body);

    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/Big.ts",
      diffScopeByWorktree: {},
      peekFile: null,
      pendingLineTarget: null,
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());

    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const goto = (line: number) => {
        act(() => {
          useWorkspaceStore.setState({ peekFile: { worktreeId: "wt-1", path: "src/Big.ts", line, matchText: null, source: "search" } });
        });
      };

      // Arrow down through three matches: line 10, then 20, then 35.
      goto(10);
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1));
      goto(20);
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(2));
      goto(35);
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(3));

      // Arrow back UP to line 10 — already visited (still in the last-scrolled
      // history), but the request key changed away and back, so it MUST
      // re-scroll (B-2). The old accumulating Set never forgot `path#10`, so it
      // stayed parked at line 35.
      scrollSpy.mockClear();
      goto(10);
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1));

      const lines = Array.from(container.querySelectorAll(".workspace-code-line"));
      const line10 = lines.find(
        (el) => el.querySelector(".workspace-code-gutter")?.textContent?.trim() === "10",
      );
      expect(line10?.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    } finally {
      scrollSpy.mockRestore();
      getFileSpy.mockRestore();
    }
  });
});

describe("FilePreviewPane — 2.9 (back/forward buttons and keyboard shortcuts)", () => {
  const api = createMockApi();

  beforeEach(() => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "src/App.tsx",
      diffScopeByWorktree: {},
      peekFile: null,
      backStack: {},
      forwardStack: {},
    });
  });

  it("renders back and forward buttons disabled when stacks are empty", async () => {
    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
    });
  });

  it("enables back button when backStack has entries and triggers navigateBack on click", async () => {
    const navigateBackSpy = vi.fn();
    useWorkspaceStore.setState({
      backStack: {
        "wt-1": [
          {
            kind: "committed",
            worktreeId: "wt-1",
            path: "README.md",
            line: null,
          },
        ],
      },
      navigateBack: navigateBackSpy,
    });

    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    const backBtn = await screen.findByRole("button", { name: "Back" });
    expect(backBtn).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();

    backBtn.click();
    expect(navigateBackSpy).toHaveBeenCalledWith("wt-1");
  });

  it("enables forward button when forwardStack has entries and triggers navigateForward on click", async () => {
    const navigateForwardSpy = vi.fn();
    useWorkspaceStore.setState({
      forwardStack: {
        "wt-1": [
          {
            kind: "committed",
            worktreeId: "wt-1",
            path: "README.md",
            line: null,
          },
        ],
      },
      navigateForward: navigateForwardSpy,
    });

    render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    const fwdBtn = await screen.findByRole("button", { name: "Forward" });
    expect(fwdBtn).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();

    fwdBtn.click();
    expect(navigateForwardSpy).toHaveBeenCalledWith("wt-1");
  });

  it("keyboard shortcuts Alt+Shift+ArrowLeft and Alt+Shift+ArrowRight trigger back and forward navigation", async () => {
    const navigateBackSpy = vi.fn();
    const navigateForwardSpy = vi.fn();
    useWorkspaceStore.setState({
      backStack: {
        "wt-1": [
          {
            kind: "committed",
            worktreeId: "wt-1",
            path: "README.md",
            line: null,
          },
        ],
      },
      forwardStack: {
        "wt-1": [
          {
            kind: "committed",
            worktreeId: "wt-1",
            path: "src/App.tsx",
            line: null,
          },
        ],
      },
      navigateBack: navigateBackSpy,
      navigateForward: navigateForwardSpy,
    });

    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    const pane = container.querySelector(".preview-pane") as HTMLElement;
    expect(pane).toBeTruthy();

    // Alt+Shift+ArrowLeft triggers navigateBack
    act(() => {
      fireEvent.keyDown(pane, {
        key: "ArrowLeft",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(navigateBackSpy).toHaveBeenCalledWith("wt-1");

    // Alt+Shift+ArrowRight triggers navigateForward
    act(() => {
      fireEvent.keyDown(pane, {
        key: "ArrowRight",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(navigateForwardSpy).toHaveBeenCalledWith("wt-1");
  });

  it("Revision 3 item 2 — preview-diffinfo never reserves rail padding (rail is a window column on the right)", async () => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "README.md",
      fileTreeVisible: false,
    });
    const { container, rerender } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo" })).toBeInTheDocument();
    });

    const diffInfo = container.querySelector(".preview-diffinfo") as HTMLElement;
    expect(diffInfo.style.paddingLeft).toBe("");

    // Open side panel
    act(() => {
      useWorkspaceStore.setState({ fileTreeVisible: true });
    });
    rerender(<FilePreviewPane api={api} worktreeId="wt-1" />);
    expect(diffInfo.style.paddingLeft).toBe("");
  });
});


describe("FilePreviewPane — HTML rendering (Rendered / Source toggle)", () => {
  const api = createMockApi();

  beforeEach(() => {
    window.localStorage.removeItem("vibestation:html-preview-mode");
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: "page.html",
      diffScopeByWorktree: {},
      pendingLineTarget: null,
      peekFile: null,
    });
  });

  it("3.T1 — an .html file renders in the live PageFrame by default, no font buttons", async () => {
    const getFileSpy = vi.spyOn(api, "getFile").mockResolvedValue("<h1>Hi</h1>");
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      const iframe = container.querySelector('iframe[title="page.html"]') as HTMLIFrameElement | null;
      expect(iframe).toBeTruthy();
      expect(iframe!.getAttribute("src")).toMatch(/\/page\.html$/);
    });
    expect(container.querySelector(".preview-font-overlay")).toBeNull();
    getFileSpy.mockRestore();
  });

  it("3.T2 — clicking Source shows the code view, persists 'source', font buttons return; Rendered restores the iframe", async () => {
    const getFileSpy = vi.spyOn(api, "getFile").mockResolvedValue("<h1>Hi</h1>");
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(container.querySelector('iframe[title="page.html"]')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    await waitFor(() => {
      expect(container.querySelector('iframe[title="page.html"]')).toBeNull();
    });
    expect(container.querySelector(".workspace-code-viewer")).toBeTruthy();
    expect(window.localStorage.getItem("vibestation:html-preview-mode")).toBe("source");
    expect(screen.getByRole("button", { name: "File menu" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Rendered" }));
    await waitFor(() => {
      expect(container.querySelector('iframe[title="page.html"]')).toBeTruthy();
    });
    getFileSpy.mockRestore();
  });

  it("3.T3 — a line-jump (pendingLineTarget) on an .html file defaults to Source; clicking Rendered shows the iframe", async () => {
    const getFileSpy = vi.spyOn(api, "getFile").mockResolvedValue("<h1>Hi</h1>");
    useWorkspaceStore.setState({
      pendingLineTarget: { worktreeId: "wt-1", path: "page.html", line: 1, matchText: null },
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(container.querySelector(".workspace-code-viewer")).toBeTruthy();
    });
    expect(container.querySelector('iframe[title="page.html"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "Rendered" }));
    await waitFor(() => {
      expect(container.querySelector('iframe[title="page.html"]')).toBeTruthy();
    });
    getFileSpy.mockRestore();
  });

  it("3.T4 — diff scope on an .html file renders DiffView, no iframe and no toggle", async () => {
    const getFileSpy = vi.spyOn(api, "getFile").mockResolvedValue("<h1>Hi</h1>");
    useWorkspaceStore.setState({ diffScopeByWorktree: { "wt-1": "branch" } });
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(container.querySelector(".diff-line")).toBeTruthy();
    });
    expect(container.querySelector('iframe[title="page.html"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Rendered" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Source" })).not.toBeInTheDocument();
    getFileSpy.mockRestore();
  });

  it("3.T5 — an oversize body still renders live in PageFrame (the 1 MiB source cap does not apply)", async () => {
    const body = "<p>x</p>\n".repeat(Math.ceil(HTML_FILE_MAX_BYTES / 9) + 1);
    const getFileSpy = vi.spyOn(api, "getFile").mockResolvedValue(body);
    const { container } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);
    await waitFor(() => {
      expect(container.querySelector('iframe[title="page.html"]')).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "Rendered" })).toHaveAttribute("aria-pressed", "true");
    getFileSpy.mockRestore();
  });

  describe("R2F-18 — Marks / minimap icon toggle in the preview strip", () => {
    it("the toggle appears for a scrollable code file and not for a diff scope", async () => {
      const scrollHeightSpy = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
        return this.classList?.contains("preview-body") ? 2000 : 0;
      });
      const clientHeightSpy = vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
        return this.classList?.contains("preview-body") ? 500 : 0;
      });
      // The scroll map sizes itself by the scroller's border-box width.
      const realRect = Element.prototype.getBoundingClientRect;
      const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (!this.classList?.contains("preview-body")) return realRect.call(this);
        return { x: 0, y: 0, top: 0, left: 0, bottom: 500, right: 600, width: 600, height: 500, toJSON: () => ({}) } as DOMRect;
      });

      class FakeWorker {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        postMessage() {}
        terminate() {}
      }
      vi.stubGlobal("Worker", FakeWorker);

      try {
        useWorkspaceStore.setState({
          activeWorktreeId: "wt-1",
          activeFilePath: "src/App.tsx",
          diffScopeByWorktree: {},
        });
        const { unmount } = render(<FilePreviewPane api={api} worktreeId="wt-1" />);

        // For a scrollable code file: the scroll-map group is in the File menu (tools-pane-rework B4.2).
        openFileMenu();
        await waitFor(() => {
          expect(screen.getByRole("group", { name: "Scroll map" })).toBeInTheDocument();
        });

        unmount();

        // For diff scope: toggle does not appear
        useWorkspaceStore.setState({
          activeWorktreeId: "wt-1",
          activeFilePath: "src/App.tsx",
          diffScopeByWorktree: { "wt-1": "branch" },
        });
        render(<FilePreviewPane api={api} worktreeId="wt-1" />);

        await waitFor(() => {
          expect(document.querySelector(".file-strip--file, .file-strip--commit")).toBeTruthy();
        });
        openFileMenu();
        expect(screen.queryByRole("group", { name: "Scroll map" })).not.toBeInTheDocument();
      } finally {
        scrollHeightSpy.mockRestore();
        clientHeightSpy.mockRestore();
        rectSpy.mockRestore();
        vi.stubGlobal("Worker", undefined);
      }
    });
  });
});
