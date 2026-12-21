import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { TreeEntry } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { FileTreeSidebar } from "./FileTreeSidebar";

const dir = (path: string): TreeEntry => ({ name: path.split("/").pop()!, path, type: "dir" });
const file = (path: string): TreeEntry => ({ name: path.split("/").pop()!, path, type: "file" });

function nestedApi() {
  const base = createMockApi();
  const children: Record<string, TreeEntry[]> = {
    "": [dir("a"), file("README.md")],
    a: [dir("a/b")],
    "a/b": [dir("a/b/c"), file("a/b/x.ts")],
    "a/b/c": [file("a/b/c/deep.ts")],
  };
  const tree = vi.fn(async (_id: string, p: string) => children[p] ?? []);
  return { api: { ...base, tree } as unknown as typeof base, tree };
}

describe("FileTreeSidebar folder reveal (clickable-file-links 02, Phase 5)", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeFilePath: null,
      peekFile: null,
      showDotFiles: true,
      diffScopeByWorktree: {},
      treeScopeByWorktree: {},
      pendingTreeReveal: null,
    });
  });

  it("5.T1 a request for a/b/c expands all three, fetches their children, flashes the row and clears", async () => {
    const { api, tree } = nestedApi();
    render(<FileTreeSidebar api={api} />);
    await screen.findByText("README.md");
    act(() => useWorkspaceStore.getState().requestTreeReveal("wt-1", "a/b/c"));
    const row = await waitFor(() => {
      const el = document.querySelector('[data-row-path="a/b/c"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(tree.mock.calls.map((c) => c[1])).toEqual(expect.arrayContaining(["a", "a/b", "a/b/c"]));
    await waitFor(() => expect(row.className).toContain("tree-row--flash"));
    expect(row.className).toContain("tree-row--cursor");
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(useWorkspaceStore.getState().pendingTreeReveal).toBeNull();
  });

  it("5.T1 a request for another context is ignored (and left pending)", async () => {
    const { api, tree } = nestedApi();
    render(<FileTreeSidebar api={api} />);
    await screen.findByText("README.md");
    act(() => useWorkspaceStore.getState().requestTreeReveal("wt-OTHER", "a/b"));
    await act(async () => {});
    expect(tree.mock.calls.map((c) => c[1])).toEqual([""]);
    expect(document.querySelector('[data-row-path="a/b"]')).toBeNull();
    expect(useWorkspaceStore.getState().pendingTreeReveal?.contextId).toBe("wt-OTHER");
  });

  it("5.T1 root request just clears", async () => {
    const { api } = nestedApi();
    render(<FileTreeSidebar api={api} />);
    await screen.findByText("README.md");
    act(() => useWorkspaceStore.getState().requestTreeReveal("wt-1", ""));
    await waitFor(() => expect(useWorkspaceStore.getState().pendingTreeReveal).toBeNull());
  });

  it("requestTreeReveal switches the context to the tree with diff scope none", () => {
    useWorkspaceStore.setState({ diffScopeByWorktree: { "wt-1": "local" }, filesLeftPaneMode: { "wt-1": "search" } });
    useWorkspaceStore.getState().requestTreeReveal("wt-1", "a");
    const s = useWorkspaceStore.getState();
    expect(s.diffScopeByWorktree["wt-1"]).toBe("none");
    expect(s.filesLeftPaneMode["wt-1"]).toBe("tree");
    expect(s.fileTreeVisible).toBe(true);
  });
});
