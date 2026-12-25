import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { ApiError, ArtifactReadError } from "@/api/errors";
import type { ApiInstance } from "@/api";
import type { ArtifactRow, WSEvent } from "@/api/types";
import { useOpenFilesChanged } from "@/hooks/usePendingFileOpens";
import { FilePreviewPane } from "./FilePreviewPane";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { makeRow } from "@/components/artifacts/testFixtures";
import { PAGE_FRAME_SANDBOX } from "@/components/browser/PageFrame";
import { HTML_IFRAME_SANDBOX } from "@/components/preview/htmlDocument";
import type { BrowserTargetInfo } from "@/api/types";
import * as lspApi from "@/lib/lspApi";

const { openExternalMock } = vi.hoisted(() => ({ openExternalMock: vi.fn() }));
vi.mock("@/lib/openExternal", () => ({ openExternal: openExternalMock }));

const WT = "wt-1";
const OUT = "/home/u/.claude/plans/plan.md";

function outsideRow(over: Partial<ArtifactRow> = {}): ArtifactRow {
  return makeRow({
    id: "a1",
    scopeId: WT,
    path: OUT,
    displayPath: "~/.claude/plans/plan.md",
    inRepo: false,
    ...over,
  });
}

function seed(rows: ArtifactRow[], status: "ready" | "loading" = "ready") {
  const store = useArtifactsStore.getState();
  if (status === "loading") store.setLoading(WT, "worktree");
  else store.replace(WT, "worktree", { rev: 1, cap: 500, total: rows.length, items: rows });
}

function openTab(path: string) {
  useWorkspaceStore.setState({
    activeWorktreeId: WT,
    activeFilePath: path,
    openFileTabsByWorktree: { [WT]: [path] },
    activeFileTabIdxByWorktree: { [WT]: 0 },
    diffScopeByWorktree: {},
    peekFile: null,
  });
}

/** Spy on every worktree-relative read so a test can assert an artifact path never touches them. */
function spyRepoPipeline(api: ReturnType<typeof createMockApi>) {
  return {
    getFile: vi.spyOn(api, "getFile"),
    getDiff: vi.spyOn(api, "getDiff"),
    getGutter: vi.spyOn(api, "getGutter"),
    getFileBlob: vi.spyOn(api, "getFileBlob"),
    send: vi.spyOn(api, "send"),
  };
}

beforeEach(() => {
  useArtifactsStore.getState().reset();
  useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: true });
});
afterEach(() => vi.restoreAllMocks());


/** The strip's one menu (tools-pane-rework B4): Pin/Unpin lives here, not in the strip. */
function openFileMenu(): void {
  fireEvent.click(screen.getByRole("button", { name: "File menu" }));
}

describe("FilePreviewPane artifact branch (8.T4)", () => {
  it("an outside-repo path with a row fetches getArtifactContent and never uses the repo pipeline or watchers", async () => {
    const api = createMockApi();
    const spies = spyRepoPipeline(api);
    const content = vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# Outside plan\n\nhello" });
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);

    expect(await screen.findByRole("heading", { name: "Outside plan" })).toBeInTheDocument();
    expect(content).toHaveBeenCalledWith("a1");
    expect(spies.getFile).not.toHaveBeenCalled();
    expect(spies.getDiff).not.toHaveBeenCalled();
    expect(spies.getGutter).not.toHaveBeenCalled();
    expect(spies.getFileBlob).not.toHaveBeenCalled();
    const watchSends = spies.send.mock.calls.filter(([m]) => m.type === "file:watch" || m.type === "tree:watch");
    expect(watchSends).toEqual([]);
  });

  it("an outside artifact ignores the diff scope: no gutter poll even while the 2 s poll would tick", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockApi();
      const getGutter = vi.spyOn(api, "getGutter");
      vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "plain" });
      seed([outsideRow()]);
      openTab(OUT);
      useWorkspaceStore.setState({ diffScopeByWorktree: { [WT]: "local" } });
      render(<FilePreviewPane api={api} worktreeId={WT} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(getGutter).not.toHaveBeenCalled();
      expect(screen.queryByText("Compared to HEAD")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed artifacts list shows an error state with Retry that refetches (review 15)", async () => {
    const api = createMockApi();
    const list = vi
      .spyOn(api, "listArtifacts")
      .mockRejectedValueOnce(new Error("daemon down"))
      .mockResolvedValue({ rev: 1, cap: 500, total: 1, items: [outsideRow()] });
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# Back\n" });
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);

    expect(await screen.findByText("Couldn’t load artifacts")).toBeInTheDocument();
    expect(screen.getByText("daemon down")).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Back" })).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("an absolute path with no row (store ready) shows 'No longer an artifact' and Close tab closes it", async () => {
    const api = createMockApi();
    const getContent = vi.spyOn(api, "getArtifactContent");
    seed([]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);

    expect(await screen.findByText("No longer an artifact")).toBeInTheDocument();
    expect(screen.getByText(/dropped from the list/)).toBeInTheDocument();
    expect(getContent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(useWorkspaceStore.getState().openFileTabsByWorktree[WT]).toEqual([]);
  });

  it("while the artifacts store is not ready the tab shows loading, never 'No longer an artifact'", () => {
    const api = createMockApi();
    vi.spyOn(api, "listArtifacts").mockImplementation(() => new Promise(() => {}));
    seed([], "loading");
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("No longer an artifact")).not.toBeInTheDocument();
  });

  it("an outside video artifact streams as an absolute path, in a fullscreen-able tab", () => {
    const path = "/home/u/demo.mp4";
    seed([outsideRow({ path, displayPath: "~/demo.mp4" })]);
    openTab(path);
    const { container } = render(<FilePreviewPane api={createMockApi()} worktreeId={WT} />);
    expect(container.querySelector("video")?.getAttribute("src")).toMatch(/\/files\/%2Fhome%2Fu%2Fdemo\.mp4\?v=\d+$/);
    expect(container.querySelector("video")?.closest("[data-video-fullscreen]")).toBeTruthy();
  });

  it("an artifact:upserted that removes the row flips the open tab to 'No longer an artifact' live", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# T" });
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "T" });
    act(() => useArtifactsStore.getState().applyRemoved({ scopeId: WT, rev: 2, ids: ["a1"], reason: "cap" }));
    expect(await screen.findByText("No longer an artifact")).toBeInTheDocument();
  });

  it("a truncated text artifact shows the warn banner with the full size and a Copy path button", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# Big\n", truncatedTotal: 14_000_000 });
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText("Showing the first 1 MB of 14 MB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy path" })).toBeInTheDocument();
  });

  it.each([
    ["ARTIFACT_UNREADABLE", 403, { detail: "EACCES" }, ["Can’t read this file", "Permission denied (EACCES)."]],
    ["ARTIFACT_BINARY", 415, { size: 3_200_000, mime: "application/zip" }, ["Binary file", "No preview. 3.2 MB · application/zip"]],
    ["ARTIFACT_TOO_LARGE", 422, { size: 20_000_000 }, ["Too large to preview", "20 MB"]],
    ["ARTIFACT_MISSING", 410, {}, ["File not found", "This file was deleted or moved."]],
  ] as const)("%s renders its state panel with Copy path", async (code, status, info, [title, body]) => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockRejectedValue(new ArtifactReadError("x", status, code, { ...info }));
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy path" })).toBeInTheDocument();
  });

  it("a missing HTML artifact shows File not found without the Rendered/Source toggle", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockRejectedValue(new ArtifactReadError("gone", 410, "ARTIFACT_MISSING"));
    const htmlPath = "/tmp/vibe/page.html";
    seed([outsideRow({ path: htmlPath, displayPath: "/tmp/vibe/page.html", state: "missing" })]);
    openTab(htmlPath);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText("File not found")).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /Rendered/ })).toBeNull();
    expect(screen.queryByRole("radio", { name: /Source/ })).toBeNull();
    expect(screen.queryByText("Rendered")).toBeNull();
    expect(screen.queryByText("Source")).toBeNull();
  });

  it("a missing row offers Remove, which removes the artifact and falls through to 'No longer an artifact'", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockRejectedValue(new ArtifactReadError("gone", 410, "ARTIFACT_MISSING"));
    const remove = vi.spyOn(api, "removeArtifact").mockResolvedValue({ ok: true });
    seed([outsideRow({ state: "missing" })]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText("File not found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("a1"));
    expect(await screen.findByText("No longer an artifact")).toBeInTheDocument();
  });

  it("a failed Remove (500) says so and keeps the panel; the row is not hidden", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockRejectedValue(new ArtifactReadError("gone", 410, "ARTIFACT_MISSING"));
    vi.spyOn(api, "removeArtifact").mockRejectedValue(new ApiError("boom", 500));
    seed([outsideRow({ state: "missing" })]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByText("File not found");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Couldn’t remove this artifact")).toBeInTheDocument();
    expect(screen.getByText("File not found")).toBeInTheDocument();
  });

  it("a row flipped to missing by artifact:upserted swaps the panel in without a refetch round-trip", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# Here" });
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "Here" });
    vi.spyOn(api, "getArtifactContent").mockRejectedValue(new ArtifactReadError("gone", 410, "ARTIFACT_MISSING"));
    act(() => {
      useArtifactsStore.getState().applyUpserted({ scopeId: WT, rev: 2, rows: [{ ...outsideRow({ state: "missing" }), created: false }] });
    });
    expect(screen.getByText("File not found")).toBeInTheDocument();
  });

  it("an artifact:upserted with a newer lastWrittenAt refetches the content without a Loading flash", async () => {
    const api = createMockApi();
    let release!: (v: { kind: "text"; body: string }) => void;
    const content = vi
      .spyOn(api, "getArtifactContent")
      .mockResolvedValueOnce({ kind: "text", body: "# Version one" })
      .mockImplementationOnce(() => new Promise((res) => (release = res)));
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "Version one" });

    act(() => {
      useArtifactsStore
        .getState()
        .applyUpserted({ scopeId: WT, rev: 2, rows: [{ ...outsideRow({ lastWrittenAt: "2026-10-27T11:00:00.000Z" }), created: false }] });
    });
    await waitFor(() => expect(content).toHaveBeenCalledTimes(2));
    // The refetch is in flight: the old body stays, no Loading placeholder.
    expect(screen.getByRole("heading", { name: "Version one" })).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    await act(async () => release({ kind: "text", body: "# Version two" }));
    expect(await screen.findByRole("heading", { name: "Version two" })).toBeInTheDocument();
  });

  it("a pin toggle (same lastWrittenAt/size) does not refetch the content", async () => {
    const api = createMockApi();
    const content = vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# Pinned" });
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "Pinned" });
    act(() => {
      useArtifactsStore.getState().applyUpserted({ scopeId: WT, rev: 2, rows: [{ ...outsideRow({ pinned: true }), created: false }] });
    });
    openFileMenu();
    expect(screen.getByRole("menuitem", { name: "Unpin" })).toBeInTheDocument();
    expect(content).toHaveBeenCalledTimes(1);
  });

  it("an LSP external peek with an ABSOLUTE path renders through its token, not 'No longer an artifact'", async () => {
    const api = createMockApi();
    const ext = vi.spyOn(lspApi, "getExternalFile").mockResolvedValue("export const x = 1;\n");
    const getContent = vi.spyOn(api, "getArtifactContent");
    seed([]);
    useWorkspaceStore.setState({
      activeWorktreeId: WT,
      activeFilePath: null,
      diffScopeByWorktree: {},
      peekFile: {
        worktreeId: WT,
        path: "/usr/lib/node_modules/x/index.ts",
        line: 1,
        matchText: null,
        source: "definition",
        external: { token: "tok-1", displayPath: "x/index.ts" },
      },
    });
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(container.querySelector(".workspace-code-viewer")).toBeTruthy());
    expect(ext).toHaveBeenCalledWith(api, "worktree", WT, "tok-1");
    expect(screen.queryByText("No longer an artifact")).not.toBeInTheDocument();
    expect(getContent).not.toHaveBeenCalled();
  });

  it("an in-repo artifact (relative path) keeps the gutter and diff pipeline and shows the strip pin", async () => {
    const api = createMockApi();
    const getGutter = vi.spyOn(api, "getGutter");
    const getArtifactContent = vi.spyOn(api, "getArtifactContent");
    seed([makeRow({ id: "in1", scopeId: WT, path: "/repo/README.md", displayPath: "README.md", inRepo: true })]);
    openTab("README.md");
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "Demo" });
    await waitFor(() => expect(getGutter).toHaveBeenCalled());
    expect(getArtifactContent).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Diff line counts")).toBeInTheDocument();
    openFileMenu();
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeInTheDocument();
    // No outside-repo chip for an in-repo row.
    expect(screen.queryByText("outside repo")).not.toBeInTheDocument();
  });

  it("an image artifact renders through getArtifactContent (blob), not getFileBlob", async () => {
    const api = createMockApi();
    const spies = spyRepoPipeline(api);
    const content = vi
      .spyOn(api, "getArtifactContent")
      .mockResolvedValue({ kind: "image", blob: new Blob(["x"], { type: "image/png" }) });
    seed([outsideRow({ id: "img", path: "/tmp/shots/login.png", displayPath: "/tmp/shots/login.png", kind: "image" })]);
    openTab("/tmp/shots/login.png");
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(container.querySelector("img.preview-image, .zoomable-media img")).toBeTruthy());
    expect(content).toHaveBeenCalledWith("img");
    expect(spies.getFileBlob).not.toHaveBeenCalled();
  });

  it("an image artifact too large for preview shows the Too large panel", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockRejectedValue(new ArtifactReadError("big", 422, "ARTIFACT_TOO_LARGE", { size: 12_000_000 }));
    seed([outsideRow({ id: "img", path: "/tmp/big.png", displayPath: "/tmp/big.png", kind: "image" })]);
    openTab("/tmp/big.png");
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText("Too large to preview")).toBeInTheDocument();
    expect(screen.getByText("12 MB")).toBeInTheDocument();
  });

  it("the strip shows the name and the display directory; no outside-repo chip, writer chip or pin button; Pin works from the File menu", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# P" });
    const pin = vi.spyOn(api, "pinArtifact").mockResolvedValue(outsideRow({ pinned: true }));
    useServerStore.setState({
      sessions: [
        {
          id: "s1",
          worktreeId: WT,
          projectId: "p1",
          modeId: null,
          type: "agent",
          name: "main",
          isMain: true,
          state: "working",
          lifecycleState: "drafting",
          tmuxName: "s1",
          createdAt: "2026-10-27T09:00:00.000Z",
        },
      ],
    });
    seed([outsideRow({ writers: ["s1"] })]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "P" });
    // Name never truncates; the directory is the muted part (display path, not the absolute one).
    expect(screen.getByRole("button", { name: "plan.md" })).toBeInTheDocument();
    expect(screen.getByText("~/.claude/plans")).toBeInTheDocument();
    // The outside-repo chip, the writer chip and the Pin button left the strip (writer moves to Details, pin to the menu).
    expect(screen.queryByText("outside repo")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pin" })).not.toBeInTheDocument();
    // The strip has no Copy path button; Copy path lives in the File menu.
    expect(screen.queryByRole("button", { name: "Copy path" })).not.toBeInTheDocument();
    openFileMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
    await waitFor(() => expect(pin).toHaveBeenCalledWith("a1", true));
  });

  it("R1F-01: the strip is the one file strip, with its menu as the last in-flow child (no font overlay)", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# P" });
    seed([outsideRow()]);
    openTab(OUT);
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "P" });
    const root = container.querySelector(".preview-pane")!;
    expect(root).not.toHaveClass("preview-pane--font-overlay");
    const strip = root.querySelector(".file-strip--artifact")!;
    expect(strip).toHaveClass("preview-diffinfo");
    expect(strip.lastElementChild).toHaveAttribute("aria-label", "File menu");
  });

  it("a PIN_LIMIT failure from the strip pin shows the limit notice", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# P" });
    vi.spyOn(api, "pinArtifact").mockRejectedValue(new ArtifactReadError("limit", 409, "PIN_LIMIT"));
    seed([outsideRow()]);
    openTab(OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "P" });
    openFileMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
    expect(await screen.findByText("50 pinned is the limit")).toBeInTheDocument();
  });

  it("the tab and its preview survive an openFiles:changed echo that carries the absolute path", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "# Persisted" });
    seed([outsideRow()]);
    openTab(OUT);
    let echo: ((ev: WSEvent) => void) | null = null;
    const echoApi = {
      ...api,
      on: (event: string, cb: (ev: WSEvent) => void) => {
        if (event === "openFiles:changed") echo = cb;
        return () => {};
      },
    } as unknown as ApiInstance;
    renderHook(() => useOpenFilesChanged(echoApi));
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await screen.findByRole("heading", { name: "Persisted" });
    // The daemon persists the absolute path verbatim (4.4b), so its echo replaces the local list with it.
    act(() => echo!({ type: "openFiles:changed", worktreeId: WT, paths: ["docs/a.md", OUT] } as WSEvent));
    expect(useWorkspaceStore.getState().openFileTabsByWorktree[WT]).toEqual(["docs/a.md", OUT]);
    expect(screen.getByRole("heading", { name: "Persisted" })).toBeInTheDocument();
  });
});

describe("HTML artifacts (8.T5)", () => {
  const HTML_OUT = "/tmp/mockups/rail.html";
  const htmlRow = () => outsideRow({ id: "h1", path: HTML_OUT, displayPath: HTML_OUT });
  const target = (over: Partial<BrowserTargetInfo> = {}): BrowserTargetInfo => ({
    targetId: "t1",
    kind: "report",
    scopeKind: "worktree",
    scopeId: WT,
    port: 17422,
    token: "tok",
    url: "http://127.0.0.1:17422/tok/rail.html",
    pathPrefix: "/tok",
    blockedAssets: 0,
    blockedOutside: 0,
    allowProject: false,
    ...over,
  });

  beforeEach(() => {
    openExternalMock.mockClear();
    try {
      window.localStorage.removeItem("vibestation:html-preview-mode");
    } catch {
      /* ignore */
    }
  });

  it("renders the live PageFrame on the listener origin with PAGE_FRAME_SANDBOX", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "<h1>Hi</h1>" });
    const create = vi.spyOn(api, "createBrowserTarget").mockResolvedValue(target());
    seed([htmlRow()]);
    openTab(HTML_OUT);
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    const frames = container.querySelectorAll("iframe");
    expect(frames).toHaveLength(1);
    expect(frames[0]!.getAttribute("sandbox")).toBe(PAGE_FRAME_SANDBOX);
    expect(frames[0]!.getAttribute("allow")).toBeNull();
    expect(frames[0]!.getAttribute("src")).toBe("http://127.0.0.1:17422/tok/rail.html");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "report", scopeKind: "worktree", scopeId: WT, path: HTML_OUT, pathKind: "artifact" }),
    );
    expect(screen.getByRole("group", { name: "HTML view mode" })).toBeInTheDocument();
  });

  it("R1F-01: Rendered mode hides the font overlay and omits the reserve class", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "<h1>Hi</h1>" });
    seed([htmlRow()]);
    openTab(HTML_OUT);
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    expect(container.querySelector(".preview-pane")).not.toHaveClass("preview-pane--font-overlay");
  });

  it("an over-cap body renders live in PageFrame (the 1 MiB source cap no longer forces Source)", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: `<p>${"x".repeat(1024 * 1024 + 10)}</p>` });
    seed([htmlRow()]);
    openTab(HTML_OUT);
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    expect(container.querySelector("iframe")!.getAttribute("sandbox")).toBe(PAGE_FRAME_SANDBOX);
    expect(container.querySelector(".workspace-code-viewer")).toBeNull();
    expect(screen.getByRole("button", { name: "Rendered" })).toHaveAttribute("aria-pressed", "true");
  });

  it("a truncated HTML artifact renders live in PageFrame without the truncation banner", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "<h1>cut", truncatedTotal: 2 * 1024 * 1024 });
    seed([htmlRow()]);
    openTab(HTML_OUT);
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    expect(container.querySelector("iframe")!.getAttribute("sandbox")).toBe(PAGE_FRAME_SANDBOX);
    expect(screen.queryByText(/Showing the first 1 MB of/)).toBeNull();
  });

  it("falls back to HtmlView ('Scripts are off here') when the listener target is unreachable", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "<h1>Fallback</h1>" });
    vi.spyOn(api, "createBrowserTarget").mockRejectedValue(new ApiError("listener down", 503));
    seed([htmlRow()]);
    openTab(HTML_OUT);
    const { container } = render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    const frame = container.querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe(HTML_IFRAME_SANDBOX);
    expect(screen.getByText(/Scripts are off here/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Switch to source to comment" })).toBeInTheDocument();
  });

  it("'Open in system browser' opens the listener URL", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "<h1>Hi</h1>" });
    vi.spyOn(api, "createBrowserTarget").mockResolvedValue(target());
    seed([htmlRow()]);
    openTab(HTML_OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    const btn = await screen.findByRole("button", { name: "Open in system browser" });
    fireEvent.click(btn);
    expect(openExternalMock).toHaveBeenCalledWith("http://127.0.0.1:17422/tok/rail.html");
  });

  it("shows the blocked-files strip and 'Add to artifact' sends the listener's blockedAssetPaths (never scraped from HTML)", async () => {
    const api = createMockApi();
    let t = target({
      blockedAssets: 2,
      blockedAssetPaths: ["/tmp/mockups/style.css", "/tmp/mockups/assets/logo.png"],
    });
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({
      kind: "text",
      body: '<link rel="stylesheet" href="decoy.css"><img src="decoy.png">',
    });
    vi.spyOn(api, "createBrowserTarget").mockResolvedValue(t);
    vi.spyOn(api, "getBrowserTarget").mockImplementation(async () => t);
    const add = vi.spyOn(api, "addBrowserTargetAssets").mockImplementation(async () => {
      t = { ...t, blockedAssets: 0, blockedAssetPaths: [] };
      return { added: 2, skippedDenied: 0 };
    });
    seed([htmlRow()]);
    openTab(HTML_OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText(/2 files blocked/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add to artifact" }));
    await waitFor(() =>
      expect(add).toHaveBeenCalledWith("t1", { paths: ["/tmp/mockups/style.css", "/tmp/mockups/assets/logo.png"] }),
    );
    await waitFor(() => expect(screen.queryByText(/2 files blocked/)).toBeNull());
  });

  it("omits 'Add to artifact' when the listener recorded no blocked asset paths", async () => {
    const api = createMockApi();
    const t = target({ blockedAssets: 2 });
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({
      kind: "text",
      body: '<link rel="stylesheet" href="style.css">',
    });
    vi.spyOn(api, "createBrowserTarget").mockResolvedValue(t);
    vi.spyOn(api, "getBrowserTarget").mockResolvedValue(t);
    const add = vi.spyOn(api, "addBrowserTargetAssets").mockResolvedValue({ added: 0, skippedDenied: 0 });
    seed([htmlRow()]);
    openTab(HTML_OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText(/2 files blocked/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add to artifact" })).toBeNull();
    expect(add).not.toHaveBeenCalled();
  });

  it("shows 'Allow project files' for an in-repo report, widens the grant and clears the blocked strip (R2F-02)", async () => {
    const api = createMockApi();
    let t = target({ url: "http://127.0.0.1:17422/tok/report.html", blockedAssets: 3 });
    vi.spyOn(api, "getFile").mockResolvedValue("<h1>Repo report</h1>");
    vi.spyOn(api, "createBrowserTarget").mockResolvedValue(t);
    vi.spyOn(api, "getBrowserTarget").mockImplementation(async () => t);
    const allow = vi.spyOn(api, "allowBrowserProject").mockImplementation(async () => {
      t = { ...t, allowProject: true, blockedAssets: 0, blockedAssetPaths: [] };
      return { allowed: true };
    });
    seed([]);
    openTab("report.html");
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    expect(await screen.findByText(/3 files blocked/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Allow project files" }));
    await waitFor(() => expect(allow).toHaveBeenCalledWith("t1"));
    await waitFor(() => expect(screen.queryByText(/3 files blocked/)).toBeNull());
  });

  it("reloads once when the content stamp changes, not on other changes", async () => {
    const api = createMockApi();
    let t = target({ contentStamp: "a" });
    vi.spyOn(api, "getArtifactContent").mockResolvedValue({ kind: "text", body: "<h1>Hi</h1>" });
    vi.spyOn(api, "createBrowserTarget").mockResolvedValue(t);
    const info = vi.spyOn(api, "getBrowserTarget").mockImplementation(async () => t);
    seed([htmlRow()]);
    openTab(HTML_OUT);
    render(<FilePreviewPane api={api} worktreeId={WT} />);
    await waitFor(() => expect(info).toHaveBeenCalled());
    const frame = () => document.querySelector("iframe[data-page-frame]");
    const loaded = await waitFor(() => {
      expect(frame()).not.toBeNull();
      return frame();
    });

    const touch = (size: number) => act(() => seed([{ ...htmlRow(), size }]));
    const seen = info.mock.calls.length;
    touch(11);
    await waitFor(() => expect(info.mock.calls.length).toBe(seen + 1));
    expect(frame()).toBe(loaded);

    t = { ...t, contentStamp: "b" };
    touch(12);
    await waitFor(() => expect(frame()).not.toBe(loaded));
    const reloaded = frame();
    touch(13);
    await waitFor(() => expect(info.mock.calls.length).toBeGreaterThanOrEqual(seen + 3));
    expect(frame()).toBe(reloaded);
  });

});
