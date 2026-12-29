import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useServerStore } from "../../hooks/useServerStore";
import { DEFAULT_WORKTREE_LAYOUT, useWorkspaceStore } from "../../hooks/useStore";
import { commitTab } from "../baseLayout";
import { registerContentOpener } from "../openContent";
import { setToolsBase } from "../toolsPaneView";
import { setLinkNavigator } from "./linkNavigator";
import { openEntityLink } from "./openEntityLink";
import type { LinkContext } from "./types";

const session = (o: Record<string, unknown>) =>
  ({ id: "x", type: "agent", worktreeId: null, projectId: "p1", state: "idle", ...o }) as never;

const ctx: LinkContext = { api: null, contextId: "w1", scope: "worktree", sessionId: "s-origin" };

describe("openEntityLink", () => {
  let navigate: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    navigate = vi.fn();
    setLinkNavigator(navigate as unknown as (p: string) => void);
    window.history.pushState({}, "", "/worktree/w1/s-origin");
    useServerStore.setState({
      worktrees: [{ id: "w2" }, { id: "w1" }] as never,
      sessions: [
        session({ id: "s-origin", worktreeId: "w1" }),
        session({ id: "s-same", worktreeId: "w1" }),
        session({ id: "s-other", worktreeId: "w2" }),
      ],
    });
    useWorkspaceStore.setState({
      activeWorktreeId: "w1",
      layoutByWorktree: { w1: { ...DEFAULT_WORKTREE_LAYOUT } },
      workspaceDocs: {},
      pendingTileFocus: null,
    });
  });
  afterEach(() => {
    setLinkNavigator(null);
    setToolsBase(null);
    window.history.pushState({}, "", "/");
  });

  it("6.T2 same-context session switches the active session without navigating", () => {
    openEntityLink({ kind: "session", id: "s-same" }, ctx);
    expect(useWorkspaceStore.getState().activeSessionId).toBe("s-same");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("6.T2 a session of another worktree navigates to routeForSession", () => {
    openEntityLink({ kind: "session", id: "s-other" }, ctx);
    expect(navigate).toHaveBeenCalledWith("/worktree/w2/s-other");
  });

  it("a worktree id navigates to /worktree/<id>", () => {
    openEntityLink({ kind: "worktree", id: "w2" }, ctx);
    expect(navigate).toHaveBeenCalledWith("/worktree/w2");
  });

  it("a project id navigates to /project/<id>, and nowhere once the project is gone", () => {
    useServerStore.setState({ projects: [{ id: "my app" }] as never });
    openEntityLink({ kind: "project", id: "my app" }, ctx);
    expect(navigate).toHaveBeenCalledWith("/project/my%20app");
    navigate.mockClear();
    openEntityLink({ kind: "project", id: "gone" }, ctx);
    expect(navigate).not.toHaveBeenCalled();
  });

  describe("inside a saved workspace", () => {
    beforeEach(() => {
      window.history.pushState({}, "", "/workspaces/d1");
      useWorkspaceStore.setState({
        workspaceDocs: {
          d1: {
            id: "d1",
            name: "D",
            contextKey: "w1",
            mode: "free",
            tree: null,
            freeRects: {},
            tiles: [
              { id: "t-tools", kind: "tools", worktreeId: "w2" },
              { id: "t-agent", kind: "agent", sessionId: "s-other", worktreeId: "w2" },
            ],
          },
        } as never,
      });
    });

    it("6.T2 a session with a tile in the doc requests tile focus and does not navigate", () => {
      openEntityLink({ kind: "session", id: "s-other" }, ctx);
      expect(useWorkspaceStore.getState().pendingTileFocus).toMatchObject({ docId: "d1", tileId: "t-agent" });
      expect(navigate).not.toHaveBeenCalled();
    });

    it("6.T2 a worktree with tiles in the doc focuses its agent tile first", () => {
      openEntityLink({ kind: "worktree", id: "w2" }, ctx);
      expect(useWorkspaceStore.getState().pendingTileFocus).toMatchObject({ docId: "d1", tileId: "t-agent" });
      expect(navigate).not.toHaveBeenCalled();
    });

    it("6.T2 no tile for the session -> navigate(routeForSession)", () => {
      openEntityLink({ kind: "session", id: "s-same" }, ctx);
      expect(useWorkspaceStore.getState().pendingTileFocus).toBeNull();
      expect(navigate).toHaveBeenCalledWith("/worktree/w1/s-same");
    });
  });

  it("commit link in desktop split layout opens commitTab via openContent without revealing the right side panel", () => {
    const opened: { tab: unknown; pin: boolean }[] = [];
    setToolsBase({ kind: "worktree", id: "w1", dir: "" });
    const unregister = registerContentOpener({
      openContent: (tab, opts) => opened.push({ tab, pin: opts.pin }),
      focusedContentTab: () => null,
    });
    useWorkspaceStore.setState({
      layoutByWorktree: { w1: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelVisible: false } },
    });
    try {
      openEntityLink({ kind: "commit", sha: "abc1234" }, ctx);
    } finally {
      unregister();
    }
    expect(opened).toEqual([{ tab: commitTab({ kind: "worktree", id: "w1" }, "abc1234"), pin: true }]);
    expect(useWorkspaceStore.getState().layoutByWorktree["w1"]?.toolPanelVisible).toBe(false);
  });
});
