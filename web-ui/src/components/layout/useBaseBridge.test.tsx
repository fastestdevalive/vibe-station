import { act, renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { api } from "@/api";
import type { Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { addTab, baseKey, fileTab, type BaseRef } from "@/lib/baseLayout";
import { _resetBaseLayouts, getBaseWindow, getFocusedTab, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useBaseBridge } from "./useBaseBridge";

vi.mock("@/api", () => ({ api: createMockApi(), createMockApi }));

const space: BaseRef = { kind: "space", id: "sp-1", dir: "" };

async function openSpace() {
  const worktrees = await api.listWorktrees("proj-a");
  useServerStore.setState({ sessions: [], worktrees, loaded: true });
  useSpacesStore.setState({ spaces: [], loaded: true });
  useBaseLayoutStore.setState({
    entries: {
      [baseKey(space)]: {
        ref: space,
        server: { rev: 0, json: null },
        pending: [],
        inFlight: false,
        status: "ready",
        readOnly: false,
      },
    },
  });
  renderHook(() => useBaseBridge(api, space, null, true), { wrapper: MemoryRouter });
}

describe("useBaseBridge in a space", () => {
  beforeEach(() => {
    _resetBaseLayouts();
    sessionStorage.clear();
    useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: null, activeFilePath: null });
  });

  it("drops the previous page's checkout on the space Dashboard", async () => {
    useWorkspaceStore.setState({ activeWorktreeId: "wt-1", activeFilePath: "a.ts" });
    await openSpace();
    await waitFor(() => expect(useWorkspaceStore.getState().activeWorktreeId).toBeNull());
    expect(useWorkspaceStore.getState().activeDirectContextId).toBeNull();
    expect(useWorkspaceStore.getState().activeFilePath).toBeNull();
  });

  it("follows the focused file tab's worktree", async () => {
    await openSpace();
    const tab = fileTab({ kind: "worktree", id: "wt-1" }, "a.ts");
    act(() => {
      useBaseLayoutStore.getState().applyOp(space, addTab(tab));
      useBaseLayoutStore.getState().activateTab(space, tab.id, { focus: false });
    });
    await waitFor(() => expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1"));
  });
});

describe("useBaseBridge and new sessions", () => {
  beforeEach(() => {
    _resetBaseLayouts();
    sessionStorage.clear();
    useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: null, activeSessionId: null });
  });

  /** Another window creates an agent in the base; returns the one this window has focused afterwards. */
  async function createdElsewhere(base: BaseRef, createdType: Session["type"] = "agent") {
    const session = (id: string, type: Session["type"] = "agent") =>
      ({
        id,
        type,
        state: "idle",
        projectId: "proj-a",
        worktreeId: base.kind === "worktree" ? base.id : null,
      }) as Session;
    useServerStore.setState({ sessions: [session("old")], worktrees: await api.listWorktrees("proj-a"), loaded: true });
    useBaseLayoutStore.setState({
      entries: {
        [baseKey(base)]: {
          ref: base,
          server: { rev: 0, json: null },
          pending: [],
          inFlight: false,
          status: "ready",
          readOnly: false,
        },
      },
    });
    renderHook(() => useBaseBridge(api, base, "old", true), { wrapper: MemoryRouter });
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).toBe("old"));
    await act(async () => {
      useServerStore.getState().applySessionCreated(session("new", createdType));
      (api as ReturnType<typeof createMockApi>).__test.emit({ type: "session:created", snapshot: session("new", createdType) } as never);
    });
    return useWorkspaceStore.getState().activeSessionId;
  }

  it("follows it in a worktree", async () => {
    expect(await createdElsewhere({ kind: "worktree", id: "wt-1", dir: "" })).toBe("new");
  });

  it("does not follow a shell, which starts hidden", async () => {
    expect(await createdElsewhere({ kind: "worktree", id: "wt-1", dir: "" }, "terminal")).toBe("old");
  });

  it("stays put in a project", async () => {
    expect(await createdElsewhere({ kind: "project", id: "proj-a", dir: "" })).toBe("old");
  });
});

describe("useBaseBridge in a window that has not shown the worktree yet", () => {
  const base: BaseRef = { kind: "worktree", id: "wt-1", dir: "" };

  async function openWith(last: Record<string, string>, urlSessionId: string | null = null) {
    _resetBaseLayouts();
    sessionStorage.clear();
    const agent = (id: string, isMain = false) =>
      ({ id, type: "agent", state: "idle", projectId: "proj-a", worktreeId: "wt-1", isMain }) as Session;
    useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: null, activeSessionId: null, lastSessionByWorktree: last });
    useServerStore.setState({
      sessions: [agent("main", true), agent("sub"), agent("other")],
      worktrees: await api.listWorktrees("proj-a"),
      loaded: true,
    });
    useBaseLayoutStore.setState({
      entries: {
        [baseKey(base)]: { ref: base, server: { rev: 0, json: null }, pending: [], inFlight: false, status: "ready", readOnly: false },
      },
    });
    renderHook(() => useBaseBridge(api, base, urlSessionId, true), { wrapper: MemoryRouter });
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).not.toBeNull());
    return getFocusedTab(base)?.id;
  }

  it("opens the agent last opened in this browser", async () => {
    expect(await openWith({ "wt-1": "sub" })).toBe("agent:sub");
  });

  it("opens the main agent when there is none, or it is gone", async () => {
    expect(await openWith({})).toBe("agent:main");
    expect(await openWith({ "wt-1": "deleted" })).toBe("agent:main");
  });

  it("decides once: a later session event does not move the focus", async () => {
    expect(await openWith({})).toBe("agent:main");
    act(() => useWorkspaceStore.setState({ lastSessionByWorktree: { "wt-1": "sub" } }));
    act(() => useServerStore.setState((s) => ({ sessions: [...s.sessions] })));
    expect(getFocusedTab(base)?.id).toBe("agent:main");
    expect(getBaseWindow(base).active).toEqual({});
  });

  it("an agent named in the link wins", async () => {
    expect(await openWith({ "wt-1": "sub" }, "other")).toBe("agent:other");
  });
});

describe("useBaseBridge in a folder", () => {
  const base: BaseRef = { kind: "project", id: "proj-a", dir: "docs" };

  it("has no Dashboard: its root keeps the agent shown, also with a file focused", async () => {
    _resetBaseLayouts();
    sessionStorage.clear();
    const agent = (id: string) =>
      ({ id, type: "agent", state: "idle", projectId: "proj-a", worktreeId: null, dir: "docs" }) as Session;
    useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: null, activeSessionId: null });
    useServerStore.setState({ sessions: [agent("a"), agent("b")], loaded: true });
    useBaseLayoutStore.setState({
      entries: {
        [baseKey(base)]: { ref: base, server: { rev: 0, json: null }, pending: [], inFlight: false, status: "ready", readOnly: false },
      },
    });
    const { rerender } = renderHook(({ id }: { id: string | null }) => useBaseBridge(api, base, id, true), {
      wrapper: MemoryRouter,
      initialProps: { id: "b" as string | null },
    });
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).toBe("b"));
    const file = fileTab({ kind: "project", id: "proj-a" }, "docs/a.md");
    act(() => {
      useBaseLayoutStore.getState().applyOp(base, addTab(file));
      useBaseLayoutStore.getState().activateTab(base, file.id, { focus: false });
    });
    expect(useWorkspaceStore.getState().activeSessionId).toBe("b");
    rerender({ id: null });
    await waitFor(() => expect(getFocusedTab(base)?.id).toBe("agent:b"));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("b");
  });
});

describe("useBaseBridge on a Vibe tab in a space", () => {
  it("makes that Vibe the tools context", async () => {
    _resetBaseLayouts();
    sessionStorage.clear();
    useWorkspaceStore.setState({ activeWorktreeId: "wt-1", activeVibeContextId: null, activeDirectContextId: null, activeFilePath: null });
    await openSpace();
    const tab = fileTab({ kind: "vibe", id: "vibe-1" }, "notes.md");
    act(() => {
      useBaseLayoutStore.getState().applyOp(space, addTab(tab));
      useBaseLayoutStore.getState().activateTab(space, tab.id, { focus: false });
    });
    await waitFor(() => expect(useWorkspaceStore.getState().activeVibeContextId).toBe("vibe-1"));
    expect(useWorkspaceStore.getState().activeWorktreeId).toBeNull();
  });
});

describe("useBaseBridge in a Vibe", () => {
  const base: BaseRef = { kind: "vibe", id: "vibe-1", dir: "" };

  it("shows a chat picked from outside the tabs", async () => {
    _resetBaseLayouts();
    sessionStorage.clear();
    const chat = (id: string) => ({ id, type: "agent", state: "idle", vibeId: "vibe-1", projectId: null, worktreeId: null }) as Session;
    useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: null, activeSessionId: null, lastSessionByWorktree: {} });
    useServerStore.setState({ sessions: [chat("a"), chat("b")], worktrees: [], loaded: true });
    useBaseLayoutStore.setState({
      entries: {
        [baseKey(base)]: { ref: base, server: { rev: 0, json: null }, pending: [], inFlight: false, status: "ready", readOnly: false },
      },
    });
    renderHook(() => useBaseBridge(api, base, "a", true), { wrapper: MemoryRouter });
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).toBe("a"));
    expect(useWorkspaceStore.getState().activeVibeContextId).toBe("vibe-1");

    act(() => useWorkspaceStore.getState().setActiveSession("b"));
    await waitFor(() => expect(getFocusedTab(base)?.id).toBe("agent:b"));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("b");
  });
});
