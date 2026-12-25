import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { BrowserOpen, Space } from "@/api/types";
import { DEFAULT_WORKTREE_LAYOUT, useWorkspaceStore } from "@/hooks/useStore";
import { openerKey, usePageOpenerStore } from "@/components/browser/comments/pageCommentStore";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useBrowserOpens } from "./useBrowserOpens";

const open = (scopeId: string): BrowserOpen => ({
  openId: `o-${scopeId}`,
  scopeKind: "worktree",
  scopeId,
  kind: "dev",
  url: "http://localhost:3000/app",
  targetId: "t-1",
});

describe("useBrowserOpens", () => {
  it("ignores another scope, and takes and opens its own once", async () => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      browserByContext: {},
      layoutByWorktree: { "wt-1": { ...DEFAULT_WORKTREE_LAYOUT, toolPanelVisible: false, toolPanelTab: "files" } },
    });
    const api = createMockApi();
    let pending: BrowserOpen[] = [];
    const take = vi.spyOn(api, "takeBrowserOpens").mockImplementation(async () => ({ opens: pending }));
    renderHook(() => useBrowserOpens(api, "wt-1", null));
    expect(take).toHaveBeenCalledTimes(1);

    act(() => api.__test.emit({ type: "browser:open", ...open("wt-2") }));
    expect(take).toHaveBeenCalledTimes(1);

    pending = [{ ...open("wt-1"), openedBy: "s-agent" }];
    act(() => api.__test.emit({ type: "browser:open", ...open("wt-1") }));
    act(() => api.__test.emit({ type: "browser:open", ...open("wt-1") }));
    await waitFor(() => expect(useWorkspaceStore.getState().browserByContext["wt-1"]).toBeDefined());

    // Comments still reach the opener after the page redirects or navigates.
    const later = openerKey("http://localhost:3000/login");
    expect(usePageOpenerStore.getState().openerOf("wt-1", later)).toBe("s-agent");

    const s = useWorkspaceStore.getState();
    expect(s.browserByContext["wt-1"]?.entries.map((e) => e.url)).toEqual(["http://localhost:3000/app"]);
    expect(s.layoutByWorktree["wt-1"]?.toolPanelTab).toBe("browser");
    expect(s.layoutByWorktree["wt-1"]?.toolPanelVisible).toBe(true);
  });

  it("takes a space's opens with no checkout selected (its Dashboard)", () => {
    useSpacesStore.setState({
      spaces: [{ id: "sp", members: [{ kind: "worktree", baseId: "wt-9" }] }] as unknown as Space[],
    });
    const api = createMockApi();
    const take = vi.spyOn(api, "takeBrowserOpens").mockResolvedValue({ opens: [] });
    renderHook(() => useBrowserOpens(api, null, "sp"));
    expect(take).toHaveBeenCalledWith(expect.objectContaining({ scopeId: "wt-9" }));
  });

  it("refetches a loaded artifact list that does not list the report yet", async () => {
    useArtifactsStore.getState().replace("wt-1", "worktree", { rev: 1, cap: 500, total: 0, items: [] });
    const api = createMockApi();
    const list = vi.spyOn(api, "listArtifacts");
    const pending: BrowserOpen[] = [{ openId: "r", scopeKind: "worktree", scopeId: "wt-1", kind: "report", path: "/tmp/r.html" }];
    vi.spyOn(api, "takeBrowserOpens").mockImplementation(async () => ({ opens: pending.splice(0) }));
    renderHook(() => useBrowserOpens(api, "wt-1", null));
    await waitFor(() => expect(list).toHaveBeenCalledWith("wt-1", "worktree"));
  });

  it("shows a page it is already on without loading it again (no splits)", () => {
    useWorkspaceStore.setState({ browserByContext: {} });
    const { openBrowserUrl } = useWorkspaceStore.getState();
    openBrowserUrl("http://localhost:3000/app", "wt-1");
    openBrowserUrl("localhost:3000/app", "wt-1");
    const nav = useWorkspaceStore.getState().browserByContext["wt-1"]!;
    expect(nav.entries).toHaveLength(1);
    expect(nav.revisited).toBe(1);
  });
});
