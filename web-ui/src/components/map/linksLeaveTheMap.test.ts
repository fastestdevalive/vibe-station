import { createElement } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act } from "@testing-library/react";
import { useOpenSubagent } from "@/components/chat/useOpenSubagent";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { MapView } from "./MapView";
import type { ApiInstance } from "@/api";
import type { Project, Session, Worktree } from "@/api/types";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { addTab, baseKey, fileTab } from "@/lib/baseLayout";
import { registerNavigator } from "@/lib/baseRoutes";
import { setLinkNavigator } from "@/lib/links/linkNavigator";
import { openFileLink } from "@/lib/links/openFileLink";
import { openEntityLink } from "@/lib/links/openEntityLink";
import { openLocalDevUrl } from "@/lib/links/localDevUrl";
import { focusContext, beginOpen } from "@/lib/links/focusContext";
import { openContent, registerContentOpener } from "@/lib/openContent";
import { setToolsBase } from "@/lib/toolsPaneView";
import { createMockApi } from "@/api/mock";
import { _bindBaseLayoutApi, _resetBaseLayouts, _watchBase, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useMapViewStore } from "@/store/mapViewStore";
import { enterMapForPlace, leaveMapForAgent, openFileFromMap, openSessionFromMap, setShownAgents, waitForBase } from "./openFromMap";
import { mergeMapPaneKeys } from "./mapPaneKeys";
import { runCommand } from "@/lib/commands";
import { useWorkspaceKeyboardShortcuts } from "@/hooks/useWorkspaceKeyboardShortcuts";


const now = "2026-01-01T00:00:00.000Z";

function makeProject(id: string): Project {
  return {
    id,
    name: id,
    path: `/p/${id}`,
    prefix: "p",
    isGit: true,
    defaultBranch: "main",
    createdAt: now,
    hidden: false,
    lspEnabled: true,
  };
}

function makeWt(id: string, projectId: string): Worktree {
  return {
    id,
    projectId,
    branch: `feat/${id}`,
    baseBranch: "main",
    createdAt: now,
    pinnedAt: null,
    hiddenAt: null,
    lspEnabled: true,
  };
}

function makeSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    worktreeId: "wt-1",
    projectId: "p1",
    dir: "",
    cli: "claude",
    modeId: "m1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: id,
    createdAt: now,
    lastTurnEndedAt: null,
    lastViewedAt: null,
    ...over,
  };
}

describe("Links leave the map via openFromMap", () => {
  const openContentSpy = vi.fn();
  const navBase = vi.fn<(to: string) => void>();
  const navLink = vi.fn<(to: string) => boolean>(() => true);
  let unregOpener: (() => void) | null = null;
  let unregNav: (() => void) | null = null;
  let unwatch1: (() => void) | null = null;
  let unwatch2: (() => void) | null = null;
  let origMatchMedia: typeof window.matchMedia;
  let openSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const mockApi = createMockApi();
    _bindBaseLayoutApi(mockApi);
    origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    openContentSpy.mockReset();
    navBase.mockReset();
    navLink.mockReset().mockReturnValue(true);
    unregNav = registerNavigator((to) => {
      window.history.pushState({}, "", to);
      navBase(to);
    });
    setLinkNavigator((to) => {
      window.history.pushState({}, "", to);
      return navLink(to);
    });

    _resetBaseLayouts();
    useMapViewStore.setState({
      viewByPlace: {},
      cameraByMap: {},
      selectedByMap: {},
      heldPanes: [],
      returnTo: null,
      showMerged: false,
      showLinks: true,
    });
    useServerStore.getState().replaceAll({
      projects: [makeProject("p1"), makeProject("p2")],
      worktrees: [makeWt("wt-1", "p1"), makeWt("wt-2", "p2")],
      sessions: [
        makeSession("s1", { projectId: "p1", worktreeId: "wt-1" }),
        makeSession("s2", { projectId: "p2", worktreeId: "wt-2" }),
      ],
    });
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      activeDirectContextId: null,
      activeSessionId: "s1",
    });
    window.history.pushState({}, "", "/worktree/wt-1/s1");
    setToolsBase({ kind: "worktree", id: "wt-1", dir: "" });
    unregOpener = registerContentOpener(
      { openContent: openContentSpy, focusedContentTab: () => null },
      baseKey({ kind: "worktree", id: "wt-1", dir: "" }),
    );
    const base = { kind: "worktree" as const, id: "wt-1", dir: "" };
    unwatch1 = _watchBase(base);
    await Promise.resolve();
    useBaseLayoutStore.getState().applyOp(base, addTab({ id: "agent:s1", kind: "agent", sessionId: "s1" }));
  });

  afterEach(() => {
    openSpy.mockRestore();
    unwatch1?.();
    unwatch1 = null;
    unwatch2?.();
    unwatch2 = null;
    unregNav?.();
    unregNav = null;
    unregOpener?.();
    unregOpener = null;
    _bindBaseLayoutApi(null);
    setToolsBase(null);
    window.matchMedia = origMatchMedia;
  });

  it("waitForBase requires isContextActive for worktree/project and resolves when workspaceStore activates", async () => {
    const dest = { kind: "worktree" as const, id: "wt-2", dir: "" };
    unwatch2 = _watchBase(dest);
    await Promise.resolve();
    useBaseLayoutStore.getState().applyOp(dest, addTab({ id: "agent:s2", kind: "agent", sessionId: "s2" }));
    setToolsBase(dest);
    unregOpener?.();
    unregOpener = registerContentOpener(
      { openContent: openContentSpy, focusedContentTab: () => null },
      baseKey(dest),
    );
    window.history.pushState({}, "", "/worktree/wt-2/s2");
    // activeWorktreeId is still wt-1 -> not ready yet!
    let resolved = false;
    const p = waitForBase(dest, "s2", 500).then((ok) => {
      resolved = true;
      return ok;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    useWorkspaceStore.setState({ activeWorktreeId: "wt-2" });
    expect(await p).toBe(true);
  });

  it("sets returnTo only when destination place differs and restores camera + agent on return", async () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    const proj1 = { kind: "project" as const, id: "p1", dir: "" };
    window.history.pushState({}, "", "/project/p1");
    setToolsBase(proj1);
    useMapViewStore.setState({
      viewByPlace: { [baseKey(proj1)]: "map" },
      cameraByMap: { "project:p1": { x: 120, y: -40, z: 0.75, home: false } },
      selectedByMap: { "project:p1": "s1" },
    });

    const p = leaveMapForAgent(proj1, 200);
    setToolsBase(wt1);
    expect(await p).toBe(true);
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
    expect(useMapViewStore.getState().returnTo).toEqual({
      route: "/project/p1",
      mapKey: "project:p1",
      agentId: "s1",
      leftAt: baseKey(wt1),
    });

    enterMapForPlace(wt1);
    expect(useMapViewStore.getState().viewByPlace[baseKey(proj1)]).toBe("map");
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBe("s1");
    expect(useMapViewStore.getState().cameraByMap["project:p1"]).toEqual({
      x: 120,
      y: -40,
      z: 0.75,
      home: false,
    });
    expect(useMapViewStore.getState().returnTo).toBeNull();
  });

  it("openFileLink stays on map on not_found/outside and leaves only after resolve succeeds", async () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map" },
      selectedByMap: { "project:p1": "s1" },
    });

    const resolveLink = vi.fn().mockResolvedValueOnce({ status: "not_found" });
    const api = { resolveLink } as unknown as ApiInstance;
    await openFileLink({ kind: "file", path: "missing.ts" }, { api, contextId: "wt-1", scope: "worktree", sessionId: "s1" });
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("map");
    expect(openContentSpy).not.toHaveBeenCalled();

    resolveLink.mockResolvedValueOnce({ status: "ok", kind: "file", rel: "src/a.ts", size: 10, binary: false });
    await openFileLink({ kind: "file", path: "src/a.ts" }, { api, contextId: "wt-1", scope: "worktree", sessionId: "s1" });
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
    expect(openContentSpy).toHaveBeenCalledTimes(1);
  });

  it("openEntityLink commit leaves map before opening commitTab, while session/worktree stay on map", async () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map" },
      selectedByMap: { "project:p1": "s1" },
    });

    // Session on another project navigates keeping the map on.
    openEntityLink({ kind: "session", id: "s2" }, { api: null, contextId: "wt-1", scope: "worktree", sessionId: "s1" });
    expect(useMapViewStore.getState().viewByPlace[baseKey({ kind: "worktree", id: "wt-2", dir: "" })]).toBe("map");

    // Reset to wt-1 on map and test commit exit.
    window.history.pushState({}, "", "/worktree/wt-1/s1");
    setToolsBase(wt1);
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map" },
      selectedByMap: { "project:p1": "s1" },
    });
    await openEntityLink({ kind: "commit", sha: "abc1234" }, { api: null, contextId: "wt-1", scope: "worktree", sessionId: "s1" });
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
    expect(openContentSpy).toHaveBeenCalledTimes(1);
  });

  it("openLocalDevUrl leaves map for loopback URLs and leaves external URLs untouched", async () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map" },
      selectedByMap: { "project:p1": "s1" },
    });

    await openLocalDevUrl("https://example.com");
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("map");

    await openLocalDevUrl("http://localhost:3000");
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
  });

  it("openContent guard switches to Tabs unless quiet or agent is set", () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    useMapViewStore.setState({ viewByPlace: { [baseKey(wt1)]: "map" } });

    openContent(fileTab(wt1, "a.ts"), { pin: true, quiet: true });
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("map");

    openContent(fileTab(wt1, "a.ts"), { pin: true, agent: true });
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("map");

    openContent(fileTab(wt1, "a.ts"), { pin: true });
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
  });

  it("phone leaveMapForAgent switches destination to tabs without waiting for desktop opener", async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === MOBILE_QUERY,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    unregOpener?.();
    setToolsBase(null);
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map" },
      selectedByMap: { "project:p1": "s1" },
    });

    expect(await leaveMapForAgent(wt1, 50)).toBe(true);
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
  });

  it("focusContext sets destination baseKey view to tabs before navigateTo", async () => {
    const wt2 = { kind: "worktree" as const, id: "wt-2", dir: "" };
    useMapViewStore.setState({ viewByPlace: { [baseKey(wt2)]: "map" } });
    const p = focusContext({
      id: "wt-2",
      scope: "worktree",
      sessionId: "s2",
      token: beginOpen(),
      tab: "files",
      write: () => {},
    });
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt2)]).toBe("tabs");
    useWorkspaceStore.setState({ activeWorktreeId: "wt-2" });
    await p;
  });

  it("return from a space restores camera + agent without dropping or duplicating the pane key", async () => {
    const sp1 = { kind: "space" as const, id: "sp-1", dir: "" };
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    window.history.pushState({}, "", "/spaces/sp-1");
    setToolsBase(sp1);
    useMapViewStore.setState({
      viewByPlace: { [baseKey(sp1)]: "map" },
      cameraByMap: { "space:sp-1": { x: -80, y: 40, z: 0.65, home: false } },
      selectedByMap: { "space:sp-1": "s1" },
    });

    const p = leaveMapForAgent(sp1, 200);
    setToolsBase(wt1);
    expect(await p).toBe(true);
    expect(useMapViewStore.getState().returnTo).toEqual({
      route: "/spaces/sp-1",
      mapKey: "space:sp-1",
      agentId: "s1",
      leftAt: baseKey(wt1),
    });

    enterMapForPlace(wt1);
    expect(useMapViewStore.getState().viewByPlace[baseKey(sp1)]).toBe("map");
    expect(useMapViewStore.getState().selectedByMap["space:sp-1"]).toBe("s1");
    expect(useMapViewStore.getState().cameraByMap["space:sp-1"]).toEqual({
      x: -80,
      y: 40,
      z: 0.65,
      home: false,
    });
    const keys = mergeMapPaneKeys(["agent:s1"], {
      mapOpen: true,
      selectedAgentId: "s1",
      heldPanes: useMapViewStore.getState().heldPanes,
      sessions: useServerStore.getState().sessions,
    });
    expect(keys.filter((k) => k === "agent:s1")).toHaveLength(1);
  });

  it("on the map, tools toggles in place and the terminal command switches to Tabs, without navigating", () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    function ShortcutHost() {
      useWorkspaceKeyboardShortcuts(() => {}, true);
      return null;
    }
    const { unmount } = render(createElement(ShortcutHost));
    try {
      useMapViewStore.setState({
        viewByPlace: { [baseKey(wt1)]: "map" },
        selectedByMap: { "project:p1": "s1" },
      });
      // The tools pane works beside the map: its shortcut opens or closes it there.
      const shown = () => useWorkspaceStore.getState().layoutByWorktree["wt-1"]?.toolPanelVisible ?? true;
      const before = shown();
      expect(runCommand("toggleTools")).toBe(true);
      expect(shown()).toBe(!before);
      expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("map");
      expect(navBase).not.toHaveBeenCalled();

      useMapViewStore.setState({ viewByPlace: { [baseKey(wt1)]: "map" } });
      expect(runCommand("toggleTerminal")).toBe(true);
      expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
      expect(navBase).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it("picking a file in the tools pane beside the map leaves for Tabs, even the file opened last", () => {
    const key = baseKey({ kind: "worktree", id: "wt-1", dir: "" });
    useMapViewStore.setState({ viewByPlace: { [key]: "map" } });
    openFileFromMap("wt-1", "src/a.ts", false);
    expect(useMapViewStore.getState().viewByPlace[key]).toBe("tabs");
    expect(openContentSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "file", path: "src/a.ts" }), { pin: false });
    openContentSpy.mockClear();
    openFileFromMap("wt-1", "src/a.ts", false); // in Tabs the store's own open does it
    expect(openContentSpy).not.toHaveBeenCalled();
  });

  it("useOpenSubagent on the worktree map selects the target in selectedByMap and keeps view on map", () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    const lead = makeSession("s1", { projectId: "p1", worktreeId: "wt-1" });
    const sub = makeSession("s-sub", { projectId: "p1", worktreeId: "wt-1", parentSessionId: "s1" });
    const term = makeSession("t-1", { projectId: "p1", worktreeId: "wt-1", type: "terminal" });
    useServerStore.getState().replaceAll({
      projects: [makeProject("p1")],
      worktrees: [makeWt("wt-1", "p1")],
      sessions: [lead, sub, term],
    });
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map" },
      selectedByMap: { "project:p1": "s1" },
    });

    let openSub: (target: Session) => void = () => {};
    function Host() {
      openSub = useOpenSubagent(lead);
      return null;
    }
    const { unmount } = render(createElement(Host));
    try {
      act(() => openSub(sub));
      expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBe("s-sub");
      expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("map");

      act(() => openSub(term));
      expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBe("s-sub");
      expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
    } finally {
      unmount();
    }
  });

  it("MapView keeps saved camera unchanged on mount when keptByMap matches the selected agent", async () => {
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    const savedCam = { x: -511, y: -261, z: 0.72, home: false };
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map" },
      cameraByMap: { "project:p1": savedCam },
      selectedByMap: { "project:p1": "s1" },
      keptByMap: { "project:p1": "s1" },
      focusByMap: { "project:p1": "project:p1|wt-1|" },
    });

    const origRO = window.ResizeObserver;
    const origCW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origCH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 900 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 700 });
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const mockApi = createMockApi();
    const { unmount } = render(
      createElement(
        PaneOutletProvider,
        null,
        createElement(MapView, { api: mockApi, base: wt1, isMobile: false }),
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(useMapViewStore.getState().cameraByMap["project:p1"]).toEqual(savedCam);
    unmount();

    window.ResizeObserver = origRO;
    if (origCW) Object.defineProperty(HTMLElement.prototype, "clientWidth", origCW);
    if (origCH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origCH);
  });

  it("openSessionFromMap selects a led project agent drawn on a Vibe map without leaving the Vibe map", () => {
    const vibeBase = { kind: "vibe" as const, id: "v1", dir: "" };
    const chat = makeSession("s-chat", { projectId: "", worktreeId: null, vibeId: "v1" });
    const led = makeSession("s-led", { projectId: "p1", worktreeId: "wt-1", parentSessionId: "s-chat" });
    useServerStore.getState().replaceAll({
      projects: [makeProject("p1")],
      worktrees: [makeWt("wt-1", "p1")],
      sessions: [chat, led],
    });
    window.history.pushState({}, "", "/vibes/v1");
    setToolsBase(vibeBase);
    useMapViewStore.setState({
      viewByPlace: { [baseKey(vibeBase)]: "map" },
      selectedByMap: { "vibe:v1": "s-chat" },
    });

    setShownAgents("vibe:v1", ["s-chat", "s-led"]);
    try {
      expect(openSessionFromMap(led)).toBe(true);
      expect(useMapViewStore.getState().selectedByMap["vibe:v1"]).toBe("s-led");
      expect(navBase).not.toHaveBeenCalled();
    } finally {
      setShownAgents("vibe:v1", null);
    }
  });

  it("openLocalDevUrl in a Vibe chat does not close the Vibe map", async () => {
    const vibeBase = { kind: "vibe" as const, id: "v1", dir: "" };
    const chat = makeSession("s-chat", { projectId: "", worktreeId: null, vibeId: "v1" });
    useServerStore.getState().replaceAll({
      projects: [],
      worktrees: [],
      sessions: [chat],
    });
    window.history.pushState({}, "", "/vibes/v1");
    setToolsBase(vibeBase);
    useMapViewStore.setState({
      viewByPlace: { [baseKey(vibeBase)]: "map" },
      selectedByMap: { "vibe:v1": "s-chat" },
    });

    await openLocalDevUrl("http://localhost:3000");
    expect(useMapViewStore.getState().viewByPlace[baseKey(vibeBase)]).toBe("map");
    expect(openSpy).toHaveBeenCalled();
  });

  it("a file link from a Vibe chat leaves the Vibe map for Tabs, on desktop and on a phone", async () => {
    const vibeBase = { kind: "vibe" as const, id: "v1", dir: "" };
    const chat = makeSession("s-chat", { projectId: "", worktreeId: null, vibeId: "v1" });
    useServerStore.getState().replaceAll({ projects: [], worktrees: [], sessions: [chat] });
    useWorkspaceStore.setState({ activeWorktreeId: null, activeVibeContextId: "v1" });
    window.history.pushState({}, "", "/vibes/v1/s-chat");
    setToolsBase(vibeBase);
    useMapViewStore.setState({ viewByPlace: { [baseKey(vibeBase)]: "map" }, selectedByMap: {} });
    const api = { resolveLink: vi.fn(async () => ({ status: "ok", kind: "file", rel: "notes.md", size: 1, binary: false })) };

    await openFileLink(
      { kind: "file", path: "notes.md" },
      { api: api as unknown as ApiInstance, contextId: "v1", scope: "vibe", sessionId: "s-chat" },
    );
    expect(useMapViewStore.getState().viewByPlace[baseKey(vibeBase)]).toBe("tabs");
    expect(openContentSpy).toHaveBeenCalledWith(expect.objectContaining({ checkout: { kind: "vibe", id: "v1" } }), { pin: true });

    // Phones: the files open over the Vibe page, so the map must not stay there under them.
    window.matchMedia = ((query: string) => ({ matches: query === MOBILE_QUERY, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    useMapViewStore.setState({ viewByPlace: { [baseKey(vibeBase)]: "map" } });
    await focusContext({ id: "v1", scope: "vibe", sessionId: "s-chat", token: beginOpen(), tab: "artifacts", write: () => {} });
    expect(useMapViewStore.getState().viewByPlace[baseKey(vibeBase)]).toBe("tabs");
    useWorkspaceStore.setState({ activeVibeContextId: null });
  });
});
