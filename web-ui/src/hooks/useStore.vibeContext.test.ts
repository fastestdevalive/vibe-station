import { beforeEach, describe, expect, it } from "vitest";
import { checkoutOf } from "@/hooks/contentBridge";
import { contextKey, useWorkspaceStore } from "@/hooks/useStore";
import { useVibesStore } from "@/store/vibesStore";

describe("a Vibe as the tools-pane context", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt1",
      activeDirectContextId: null,
      activeVibeContextId: null,
      activeFilePath: "src/a.ts",
      openFileTabsByWorktree: { v1: ["notes.md"] },
      activeFileTabIdxByWorktree: { v1: 0 },
    });
  });

  it("takes over from the previous place and restores its own file", () => {
    useWorkspaceStore.getState().setActiveVibeContext("v1");
    const s = useWorkspaceStore.getState();
    expect(contextKey(s)).toBe("v1");
    expect(s.activeWorktreeId).toBeNull();
    expect(s.activeFilePath).toBe("notes.md");
  });

  it("keeps a pending line jump when bound again", () => {
    useWorkspaceStore.getState().setActiveVibeContext("v1");
    useWorkspaceStore.setState({ pendingLineTarget: { worktreeId: "v1", path: "notes.md", line: 9, seq: 1 } as never });
    useWorkspaceStore.getState().setActiveVibeContext("v1");
    expect(useWorkspaceStore.getState().pendingLineTarget).not.toBeNull();
  });

  it("is still a Vibe when it is not on screen", () => {
    useVibesStore.setState({ vibes: [{ id: "v1" } as never] });
    expect(checkoutOf("v1").kind).toBe("vibe");
    useVibesStore.setState({ vibes: [] });
  });

  it("is left behind by the next worktree", () => {
    useWorkspaceStore.getState().setActiveVibeContext("v1");
    useWorkspaceStore.getState().setActiveWorktree("p1", "wt2");
    expect(contextKey(useWorkspaceStore.getState())).toBe("wt2");
  });
});
