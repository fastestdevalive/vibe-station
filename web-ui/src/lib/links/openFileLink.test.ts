import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ApiError } from "../../api/errors";
import type { ApiInstance } from "@/api";
import type { ResolveLinkResult } from "../../api/types";
import { DEFAULT_WORKTREE_LAYOUT, useWorkspaceStore } from "../../hooks/useStore";
import { installContentBridge } from "../../hooks/contentBridge";
import { fileTab } from "../baseLayout";
import { registerContentOpener } from "../openContent";
import { setToolsBase } from "../toolsPaneView";
import { setLinkNavigator } from "./linkNavigator";
import { subscribeLinkNotice } from "./linkNotice";
import { openFileLink } from "./openFileLink";
import type { LinkContext } from "./types";

const found = (rel: string, kind: "file" | "dir" = "file"): ResolveLinkResult => ({ status: "ok", rel, kind, size: 10, binary: false });
const store = () => useWorkspaceStore.getState();

describe("openFileLink", () => {
  let notices: string[] = [];
  let unsubNotice: () => void;
  const resolveLink = vi.fn();
  const navigate = vi.fn();
  const api = { resolveLink, openFileDurable: vi.fn().mockResolvedValue({ paths: [] }) } as unknown as ApiInstance;
  /** A chat in worktree w1 (the active one), session s1. */
  const ctx: LinkContext = { api, contextId: "w1", scope: "worktree", sessionId: "s1" };
  /** The route and store state a navigation ends in. */
  const activate = (worktreeId: string, route: string) => {
    window.history.pushState({}, "", route);
    useWorkspaceStore.setState({ activeWorktreeId: worktreeId });
  };

  beforeEach(() => {
    notices = [];
    unsubNotice = subscribeLinkNotice((msg) => notices.push(msg));
    navigate.mockReset();
    setLinkNavigator(navigate);
    resolveLink.mockReset().mockResolvedValue(found("src/main.rs"));
    useWorkspaceStore.setState({
      activeWorktreeId: "w1",
      activeDirectContextId: null,
      activeSessionId: "s1",
      activeFilePath: null,
      openFileTabsByWorktree: {},
      activeFileTabIdxByWorktree: {},
      lastFileByWorktree: {},
      pendingLineTarget: null,
      pendingTreeReveal: null,
      layoutByWorktree: {},
    });
    window.history.pushState({}, "", "/worktree/w1/s1");
  });

  afterEach(() => {
    unsubNotice();
    setLinkNavigator(null);
    setToolsBase(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("active context: opens the tab, reveals the tools pane on Files, no navigation; reopening keeps one tab", async () => {
    useWorkspaceStore.setState({
      layoutByWorktree: { w1: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelVisible: false, toolPanelTab: "vcs" } },
    });
    await openFileLink({ kind: "file", path: "main.rs" }, ctx);
    await openFileLink({ kind: "file", path: "main.rs" }, ctx);
    expect(navigate).not.toHaveBeenCalled();
    expect(store().activeFilePath).toBe("src/main.rs");
    expect(store().openFileTabsByWorktree["w1"]).toEqual(["src/main.rs"]);
    expect(store().activeFileTabIdxByWorktree["w1"]).toBe(0);
    expect(store().layoutByWorktree["w1"]).toMatchObject({ toolPanelVisible: true, toolPanelTab: "files" });
  });

  it("a line and range end flow to pendingLineTarget", async () => {
    await openFileLink({ kind: "file", path: "main.rs", line: 10, endLine: 20 }, ctx);
    expect(store().pendingLineTarget).toMatchObject({ path: "src/main.rs", line: 10, endLine: 20 });
  });

  it("an artifact opens under its absolute path, range kept, pane revealed", async () => {
    resolveLink.mockResolvedValueOnce({ status: "artifact", path: "/tmp/report.md", size: 12 });
    await openFileLink({ kind: "file", path: "/tmp/report.md", line: 3, endLine: 9 }, ctx);
    expect(store().openFileTabsByWorktree["w1"]).toEqual(["/tmp/report.md"]);
    expect(store().activeFilePath).toBe("/tmp/report.md");
    expect(store().pendingLineTarget).toMatchObject({ path: "/tmp/report.md", line: 3, endLine: 9 });
    expect(store().layoutByWorktree["w1"]?.toolPanelVisible).toBe(true);
  });

  it("not_found and outside show a notice and write nothing", async () => {
    resolveLink.mockResolvedValueOnce({ status: "not_found" });
    await openFileLink({ kind: "file", path: "missing.rs" }, ctx);
    resolveLink.mockResolvedValueOnce({ status: "outside" });
    await openFileLink({ kind: "file", path: "../../etc/passwd" }, ctx);
    expect(notices).toEqual(["File not found", "Outside this worktree and not a registered artifact"]);
    expect(store().activeFilePath).toBeNull();
    expect(store().openFileTabsByWorktree["w1"]).toBeUndefined();
  });

  it("a folder reveals in the tree (no tab, no notice)", async () => {
    resolveLink.mockResolvedValueOnce(found("src", "dir"));
    await openFileLink({ kind: "file", path: "src" }, ctx);
    expect(notices).toEqual([]);
    expect(store().layoutByWorktree["w1"]?.toolPanelTab).toBe("files");
    expect(store().pendingTreeReveal).toMatchObject({ contextId: "w1", path: "src" });
    expect(store().openFileTabsByWorktree["w1"]).toBeUndefined();
  });

  it("a folder in a NON-active worktree reveals in THAT worktree with diff scope none", async () => {
    useWorkspaceStore.setState({ diffScopeByWorktree: { w2: "local", w1: "local" } });
    resolveLink.mockResolvedValueOnce(found("docs", "dir"));
    const p = openFileLink({ kind: "file", path: "docs/" }, { ...ctx, contextId: "w2", sessionId: "s9" });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
    activate("w2", "/worktree/w2/s9");
    await p;
    expect(store().pendingTreeReveal).toMatchObject({ contextId: "w2", path: "docs" });
    expect(store().diffScopeByWorktree).toMatchObject({ w2: "none", w1: "local" });
    expect(store().layoutByWorktree["w2"]).toMatchObject({ toolPanelVisible: true, toolPanelTab: "files" });
  });

  it("ApiError 404 -> 'no longer exists', no navigation; any other failure -> 'Could not open file'", async () => {
    resolveLink.mockRejectedValueOnce(new ApiError("Not found", 404));
    await openFileLink({ kind: "file", path: "foo.rs" }, ctx);
    resolveLink.mockRejectedValueOnce(new ApiError("Bad request", 400));
    await openFileLink({ kind: "file", path: "foo.rs" }, ctx);
    expect(notices).toEqual(["This worktree no longer exists", "Could not open file"]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("no file context -> notice, no API call", async () => {
    await openFileLink({ kind: "file", path: "main.rs" }, { ...ctx, contextId: null });
    expect(notices).toEqual(["Can't open files here"]);
    expect(resolveLink).not.toHaveBeenCalled();
  });

  it("non-active worktree: navigates to its session route; the store write happens only AFTER activation", async () => {
    resolveLink.mockResolvedValueOnce(found("b.rs"));
    const promise = openFileLink({ kind: "file", path: "b.rs", worktreeId: "B" }, ctx);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith("/worktree/B/s1"));
    expect(store().activeFilePath).toBeNull();
    activate("B", "/worktree/B/s1");
    await promise;
    expect(store().activeFilePath).toBe("b.rs");
    expect(store().layoutByWorktree["B"]?.toolPanelTab).toBe("files");
  });

  it("direct session: resolves with project scope, navigates to /project/P/s1, active via activeDirectContextId", async () => {
    window.history.pushState({}, "", "/other");
    useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: null });
    const promise = openFileLink({ kind: "file", path: "main.rs" }, { ...ctx, contextId: "P", scope: "project" });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith("/project/P/s1"));
    expect(resolveLink).toHaveBeenCalledWith("P", { path: "main.rs" }, "project");
    window.history.pushState({}, "", "/project/P/s1");
    useWorkspaceStore.setState({ activeDirectContextId: "P", activeWorktreeId: null });
    await promise;
    expect(store().activeFilePath).toBe("src/main.rs");
  });

  /** A background open: the tab exists in `id`, but nothing visible changed and the pane was not revealed. */
  const expectBackgroundTab = (id: string, tab: string) => {
    expect(store().openFileTabsByWorktree[id]).toEqual([tab]);
    expect(store().layoutByWorktree[id]).toBeUndefined();
  };

  it("activation timeout (3 s): background tab + notice, nothing visible changes", async () => {
    vi.useFakeTimers();
    resolveLink.mockResolvedValueOnce(found("b.rs"));
    const promise = openFileLink({ kind: "file", path: "b.rs", worktreeId: "B" }, ctx);
    await vi.advanceTimersByTimeAsync(3001);
    await promise;
    expect(notices).toEqual(["Opened in B's files"]);
    expect(store().activeFilePath).toBeNull();
    expectBackgroundTab("B", "b.rs");
  });

  it("a newer open supersedes an older one: the older becomes a silent background tab", async () => {
    vi.useFakeTimers();
    resolveLink.mockResolvedValueOnce(found("b.rs")).mockResolvedValueOnce(found("c.rs"));
    const p1 = openFileLink({ kind: "file", path: "b.rs", worktreeId: "B" }, ctx);
    const p2 = openFileLink({ kind: "file", path: "c.rs", worktreeId: "C" }, ctx);
    await vi.advanceTimersByTimeAsync(1);
    expect(navigate).toHaveBeenLastCalledWith("/worktree/C/s1");
    activate("C", "/worktree/C/s1");
    await vi.advanceTimersByTimeAsync(3001);
    await Promise.all([p1, p2]);
    expectBackgroundTab("B", "b.rs");
    expect(notices).toEqual([]);
    expect(store().activeFilePath).toBe("c.rs");
  });

  it.each([
    ["a saved workspace view (/workspaces/:id)", "/workspaces/w1", true],
    ["no navigator", "/other", false],
  ])("%s: background tab + notice, no navigation, no reveal", async (_name, route, withNavigator) => {
    window.history.pushState({}, "", route);
    if (!withNavigator) setLinkNavigator(null);
    await openFileLink({ kind: "file", path: "main.rs" }, ctx);
    expect(navigate).not.toHaveBeenCalled();
    expect(notices).toEqual(["Opened in w1's files"]);
    expect(store().activeFilePath).toBeNull();
    expectBackgroundTab("w1", "src/main.rs");
  });

  describe("in a desktop split layout (isSplitContent)", () => {
    let opened: { tab: unknown; pin: boolean }[];
    let unregisterOpener: () => void;

    beforeEach(() => {
      opened = [];
      setToolsBase({ kind: "worktree", id: "w1", dir: "" });
      unregisterOpener = registerContentOpener({
        openContent: (tab, opts) => opened.push({ tab, pin: opts.pin }),
        focusedContentTab: () => null,
      });
      useWorkspaceStore.setState({
        layoutByWorktree: { w1: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelVisible: false } },
      });
    });

    afterEach(() => {
      unregisterOpener();
    });

    it("opens a file tab directly via openContent without revealing the right side panel or double-opening", async () => {
      const unsubBridge = installContentBridge();
      useWorkspaceStore.setState({ diffScopeByWorktree: { w1: "local" } });
      try {
        await openFileLink({ kind: "file", path: "main.rs", line: 12, endLine: 15 }, ctx);
      } finally {
        unsubBridge();
      }
      expect(opened).toEqual([{ tab: fileTab({ kind: "worktree", id: "w1" }, "src/main.rs"), pin: true }]);
      expect(store().pendingLineTarget).toMatchObject({ path: "src/main.rs", line: 12, endLine: 15 });
      expect(store().layoutByWorktree["w1"]?.toolPanelVisible).toBe(false);
    });

    it("opens a folder link by navigating to its folder base without opening the right side panel", async () => {
      resolveLink.mockResolvedValueOnce(found("src/api", "dir"));
      await openFileLink({ kind: "file", path: "src/api/" }, ctx);
      expect(navigate).toHaveBeenCalledWith("/worktree/w1?dir=src%2Fapi");
      expect(store().layoutByWorktree["w1"]?.toolPanelVisible).toBe(false);
    });
  });
});
