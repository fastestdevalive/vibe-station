import { forwardRef, useEffect, useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { ensureDraftTextSync } from "@/components/draftsync";
import { api } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { findDropHandler } from "@/components/dnd/types";
import { addTab, fileTab, type BaseRef } from "@/lib/baseLayout";
import { registerCommand, runCommand } from "@/lib/commands";
import { openBrowserInSplits } from "@/lib/openBrowser";
import { openContent } from "@/lib/openContent";
import { openFileFromMap } from "@/components/map/openFromMap";
import { baseKey } from "@/lib/baseLayout";
import { requestPaneFlash } from "@/lib/paneFlash";
import { useMapViewStore } from "@/store/mapViewStore";
import { getToast } from "@/lib/toast";
import { _resetBaseLayouts, getBaseView, useBaseLayoutStore, revealTerminal } from "@/store/baseLayoutStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { Workspace } from "@/routes/Workspace";

vi.mock("@/api", () => ({ api: createMockApi(), createMockApi }));
vi.mock("react-resizable-panels", () => ({
  PanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Panel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PanelResizeHandle: () => <div />,
}));
vi.mock("@/components/dashboard/BaseDashboard", () => ({ BaseDashboard: () => <div>base dashboard</div> }));
vi.mock("@/components/layout/TabContent", () => ({
  TabContent: ({ tab }: { tab: { path?: string } }) => <div>content {tab.path}</div>,
}));
vi.mock("@/components/chat/SkillEditor", () => ({
  useSoftKeyboardVisible: () => false,
  SkillEditor: forwardRef(function StubSkillEditor(
    {
      initialText = "",
      ariaLabel = "Prompt",
      onChangeText,
    }: {
      initialText?: string;
      ariaLabel?: string;
      onChangeText: (text: string, hasContent: boolean) => void;
    },
    _ref,
  ) {
    const [val, setVal] = useState(initialText);
    return (
      <textarea
        aria-label={ariaLabel}
        value={val}
        onChange={(e) => {
          setVal(e.target.value);
          onChangeText(e.target.value, e.target.value.trim().length > 0);
        }}
      />
    );
  }),
}));
const terminalMounts: Record<string, number> = {};
vi.mock("@/components/layout/TerminalPane", () => ({
  TerminalPane: ({ sessionId }: { sessionId: string }) => {
    useEffect(() => {
      terminalMounts[sessionId] = (terminalMounts[sessionId] ?? 0) + 1;
    }, [sessionId]);
    return <div>terminal {sessionId}</div>;
  },
}));

let path = "";
let search = "";
function Probe() {
  ({ pathname: path, search } = useLocation());
  return null;
}

const WT: BaseRef = { kind: "worktree", id: "wt-1", dir: "" };
/** Agents on screen: an agent alone in its split has no tab, only its bar. Parked panes keep theirs off screen. */
const bars = () => [...document.querySelectorAll<HTMLElement>(".base-group .agent-bar")];
const shownAgents = () => bars().map((b) => b.querySelector(".agent-bar__name")!.textContent);
const barOf = (name: string) => within(bars().find((b) => b.querySelector(".agent-bar__name")!.textContent === name)!);
const pickAgent = (id: string) => act(() => useWorkspaceStore.getState().setActiveSession(id));

async function open(url = "/worktree/wt-1", agent = "main") {
  const user = userEvent.setup();
  // As someone who has the shell open: on its own it would start hidden.
  revealTerminal({ kind: "worktree", id: "wt-1", dir: "" }, "sess-term1");
  render(
    <MemoryRouter initialEntries={[url]}>
      <Probe />
      <Routes>
        <Route path="/worktree/:wtId" element={<Workspace />} />
        <Route path="/worktree/:wtId/:sessionId" element={<Workspace />} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(shownAgents()).toEqual([agent]));
  return user;
}

const selected = () => screen.getAllByRole("tab", { selected: true }).map((t) => t.textContent);

describe("BaseWorkspace", () => {
  beforeEach(() => {
    _resetBaseLayouts();
    // The mock keeps saved layouts; a slow test would hand its own to the next one.
    const { getBaseLayout, putBaseLayout } = createMockApi();
    Object.assign(api, { getBaseLayout, putBaseLayout });
    sessionStorage.clear();
    useServerStore.setState({ sessions: [], loaded: false });
    useVibesStore.setState({ vibes: [], loaded: false });
    useWorkspaceStore.setState({ activeWorktreeId: null, activeSessionId: null, activeTerminalSessionId: null, lastSessionByWorktree: {} });
    for (const k of Object.keys(terminalMounts)) delete terminalMounts[k];
  });

  it("starts on the main agent without a Dashboard, and shows the picked one in its place", async () => {
    await open();
    expect(screen.queryByRole("tab", { name: "Dashboard" })).not.toBeInTheDocument();
    expect(screen.queryByText("base dashboard")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /main/ })).not.toBeInTheDocument();
    await waitFor(() => expect(path).toBe("/worktree/wt-1/sess-main"));

    pickAgent("sess-agent2");
    await waitFor(() => expect(shownAgents()).toEqual(["agent-2"]));
    await waitFor(() => expect(path).toBe("/worktree/wt-1/sess-agent2"));
    // Alone in its view: nothing to take it out of, and nothing to split.
    expect(barOf("agent-2").queryByRole("button", { name: /Take out|Hide/ })).not.toBeInTheDocument();
    act(() => void runCommand("splitRight"));
    expect(getToast()?.text).toMatch(/Drag another agent from the sidebar onto agent-2/);
  });

  it("puts two agents side by side from the ⋮ menu, and takes one out without ending it", async () => {
    const user = await open("/worktree/wt-1/sess-agent2", "agent-2");
    await user.click(barOf("agent-2").getByRole("button", { name: "Chat options" }));
    await user.click(screen.getByRole("menuitem", { name: "Add agent on the right" }));
    await user.click(screen.getByRole("menuitem", { name: "main" }));
    await waitFor(() => expect(shownAgents()).toEqual(["agent-2", "main"]));
    // Side by side, both bars only show the icon of the place.
    const places = () => bars().map((b) => b.querySelector(".agent-bar__place")!.hasAttribute("data-icon-only"));
    expect(places()).toEqual([true, true]);

    await user.click(barOf("main").getByRole("button", { name: "Take out main" }));
    await waitFor(() => expect(shownAgents()).toEqual(["agent-2"]));
    expect(places()).toEqual([false]);
    await waitFor(() => expect(path).toBe("/worktree/wt-1/sess-agent2"));
    pickAgent("sess-main");
    await waitFor(() => expect(shownAgents()).toEqual(["main"]));
  });

  it("flashes the picked agent's split, and nothing while the map covers the splits", async () => {
    const user = await open("/worktree/wt-1/sess-agent2", "agent-2");
    await user.click(barOf("agent-2").getByRole("button", { name: "Chat options" }));
    await user.click(screen.getByRole("menuitem", { name: "Add agent on the right" }));
    await user.click(screen.getByRole("menuitem", { name: "main" }));
    await waitFor(() => expect(shownAgents()).toEqual(["agent-2", "main"]));
    const ring = () => document.querySelector(".base-group__flash");

    act(() => useMapViewStore.getState().setView(baseKey(WT), "map"));
    act(() => requestPaneFlash("sess-main"));
    expect(ring()).toBeNull();
    // Nor later, on the way back to Tabs.
    act(() => useMapViewStore.getState().setView(baseKey(WT), "tabs"));
    expect(ring()).toBeNull();

    act(() => requestPaneFlash("sess-main"));
    await waitFor(() => expect(ring()).not.toBeNull());
  });

  it("a Vibe's map keeps its tools pane usable, and searching or diffing from there stays on it", async () => {
    const vibe = await api.createVibe({ name: "Research", defaultCli: "claude" });
    const chat = await api.createVibeChat({ vibeId: vibe.id, prompt: "hello" });
    const place = baseKey({ kind: "vibe", id: vibe.id, dir: "" });
    useMapViewStore.setState({ viewByPlace: { [place]: "map" } });
    render(
      <MemoryRouter initialEntries={[`/vibes/${vibe.id}/${chat.id}`]}>
        <Routes>
          <Route path="/vibes/:id" element={<Workspace />} />
          <Route path="/vibes/:id/:sessionId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(useWorkspaceStore.getState().activeVibeContextId).toBe(vibe.id));
    if (!document.querySelector(".tool-panel")) act(() => void runCommand("toggleTools"));
    const tools = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-live-tools] .tool-panel");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(tools.closest("[inert]")).toBeNull();

    act(() => void runCommand("searchInFiles"));
    fireEvent.keyDown(window, { code: "KeyD", altKey: true });
    expect(useMapViewStore.getState().viewByPlace[place]).toBe("map");

    // A file picked in that pane leaves for Tabs, as a tab of the Vibe's folder.
    const open = vi.spyOn(await import("@/lib/openContent"), "openContent");
    act(() => openFileFromMap(vibe.id, "notes.md", false));
    expect(useMapViewStore.getState().viewByPlace[place]).toBe("tabs");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ checkout: { kind: "vibe", id: vibe.id } }), { pin: false });
    open.mockRestore();
  });

  it("drops a sidebar agent beside the shown one, and refuses it on a shared split", async () => {
    await open();
    const agent = { kind: "session" as const, sessionId: "sess-agent2" };
    const view = getBaseView(WT)!;
    const shared = Object.values(view.groups).find((g) => g.tabs.includes("terminal:sess-term1"))!.id;
    const onShared = { kind: "pane" as const, base: WT, groupId: shared, side: "center" as const };
    expect(findDropHandler(agent, onShared)!.canDrop(agent, onShared, { shift: false, alt: false })).toBe(false);
    const beside = { kind: "pane" as const, base: WT, groupId: view.area![0]!, side: "right" as const };
    act(() => findDropHandler(agent, beside)!.onDrop(agent, beside, { shift: false, alt: false }));
    await waitFor(() => expect(shownAgents()).toEqual(["main", "agent-2"]));
  });

  it("an agent bar takes a dropped agent as a tab, like the strip it stands in for", async () => {
    await open();
    const agent = { kind: "session" as const, sessionId: "sess-agent2" };
    const bar = { kind: "strip" as const, base: WT, groupId: getBaseView(WT)!.area![0]!, index: 1 };
    act(() => findDropHandler(agent, bar)!.onDrop(agent, bar, { shift: false, alt: false }));
    await waitFor(() => expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(expect.arrayContaining([expect.stringMatching(/main/), expect.stringMatching(/agent-2/)])));
  });

  it("opens a tab dropped on its own spot, as a click that drifted would", async () => {
    await open();
    const groupId = getBaseView(WT)!.area![0]!;
    const agent = { kind: "session" as const, sessionId: "sess-agent2" };
    const strip = { kind: "strip" as const, base: WT, groupId, index: 1 };
    const drop = () => act(() => findDropHandler(agent, strip)!.onDrop(agent, strip, { shift: false, alt: false }));
    drop();
    const tabs = () => screen.getAllByRole("tab");
    await waitFor(() => expect(tabs().length).toBeGreaterThan(1));
    fireEvent.click(tabs().find((t) => /main/.test(t.textContent ?? ""))!);
    // It is already at index 1 of this strip: nothing moves, but it is shown.
    drop();
    await waitFor(() => expect(tabs().find((t) => t.getAttribute("aria-selected") === "true")?.textContent).toMatch(/agent-2/));
  });

  it("keeps panes mounted and files open when another agent is shown", async () => {
    await open();
    await screen.findByText("terminal sess-term1");
    act(() => openContent(fileTab({ kind: "worktree", id: "wt-1" }, "a.ts"), { pin: true }));
    for (const id of ["sess-agent2", "sess-main", "sess-agent2"]) {
      pickAgent(id);
      await waitFor(() => expect(path).toBe(`/worktree/wt-1/${id}`));
      expect(screen.getByRole("tab", { name: /a\.ts/ })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: /term-1/ })).toBeInTheDocument();
    }
    expect(terminalMounts).toMatchObject({ "sess-term1": 1, "sess-main": 1, "sess-agent2": 1 });
  });

  it("keeps the agent fullscreen when another is picked; opening a file leaves it", async () => {
    const user = await open();
    const full = () => document.querySelector(".base-group.pane-viewport-fullscreen .agent-bar__name")?.textContent;
    await user.click(barOf("main").getByRole("button", { name: "Fullscreen" }));
    expect(full()).toBe("main");
    pickAgent("sess-agent2");
    await waitFor(() => expect(full()).toBe("agent-2"));
    act(() => openContent(fileTab({ kind: "worktree", id: "wt-1" }, "a.ts"), { pin: true }));
    expect(full()).toBeUndefined();
    expect(shownAgents()).toEqual(["agent-2"]);
  });

  it("brings every hidden terminal back, from the terminal command and from an agent's ⋮ menu", async () => {
    const user = await open();
    const made = await api.createSession({ worktreeId: "wt-1", modeId: null, type: "terminal", name: "term-2" } as never);
    act(() => {
      useServerStore.getState().applySessionCreated(made);
      revealTerminal(WT, made.id);
    });
    const terminals = () => screen.queryAllByRole("tab", { name: /^term-/ }).map((t) => t.getAttribute("title"));
    const hideAll = async () => {
      for (const name of ["term-1", "term-2"]) await user.click(await screen.findByRole("button", { name: `Hide ${name}` }));
      expect(terminals()).toEqual([]);
      expect(screen.queryByRole("button", { name: /^Hidden tabs/ })).not.toBeInTheDocument();
    };
    await hideAll();
    expect(getToast()?.text).not.toContain("+N");
    act(() => void runCommand("toggleTerminal"));
    await waitFor(() => expect(terminals()).toEqual(["term-1", "term-2"]));
    await hideAll();
    await user.click(barOf("main").getByRole("button", { name: "Chat options" }));
    await user.click(screen.getByRole("menuitem", { name: "Show 2 hidden terminals" }));
    await waitFor(() => expect(terminals()).toEqual(["term-1", "term-2"]));
  });

  it("saves the layout from an agent's ⋮ menu and from a tab's menu", async () => {
    const user = await open();
    const save = vi.fn();
    const off = registerCommand("saveSpace", { run: save });
    await user.click(barOf("main").getByRole("button", { name: "Chat options" }));
    await user.click(screen.getByRole("menuitem", { name: /^Save layout as space/ }));
    fireEvent.contextMenu(await screen.findByRole("tab", { name: /term-1/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^Save layout as space/ }));
    expect(save).toHaveBeenCalledTimes(2);
    off();
  });

  it("shows the agent picked before when the shown one is deleted", async () => {
    await open("/worktree/wt-1/sess-agent2", "agent-2");
    pickAgent("sess-main");
    await waitFor(() => expect(shownAgents()).toEqual(["main"]));
    pickAgent("sess-agent2");
    await waitFor(() => expect(shownAgents()).toEqual(["agent-2"]));
    act(() => {
      useServerStore.getState().applySessionDeleted("sess-agent2");
      (api as ReturnType<typeof createMockApi>).__test.emit({ type: "session:deleted", sessionId: "sess-agent2" } as never);
    });
    await waitFor(() => expect(path).toBe("/worktree/wt-1/sess-main"));
    expect(shownAgents()).toEqual(["main"]);
  });

  it("clears stale activeSessionId when a worktree has no tabs", async () => {
    const all = await api.listSessions();
    const list = vi.spyOn(api, "listSessions").mockResolvedValue(all.filter((s) => s.worktreeId !== "wt-1"));
    useWorkspaceStore.setState({ activeSessionId: "sess-stale" });
    render(
      <MemoryRouter initialEntries={["/worktree/wt-1"]}>
        <Probe />
        <Routes>
          <Route path="/worktree/:wtId" element={<Workspace />} />
          <Route path="/worktree/:wtId/:sessionId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).toBeNull());
    list.mockRestore();
  });

  it("splits without remounting the terminal, and opens files beside what is there", async () => {
    await open("/worktree/wt-1/sess-agent2", "agent-2");
    await screen.findByText("terminal sess-term1");
    const strips = () => screen.getAllByRole("tablist");

    const wt = { kind: "worktree" as const, id: "wt-1" };
    act(() => openContent(fileTab(wt, "a.ts"), { pin: false }));
    act(() => openContent(fileTab(wt, "b.ts"), { pin: false }));
    // A preview is replaced, not piled up.
    expect(screen.queryByRole("tab", { name: /a\.ts/ })).not.toBeInTheDocument();
    expect(screen.getByText("content b.ts")).toBeInTheDocument();
    expect(terminalMounts["sess-term1"]).toBe(1);
    const fileStrip = strips().find((s) => within(s).queryByRole("tab", { name: /b\.ts/ }));
    expect(fileStrip).toBeDefined();
    expect(selected().some((t) => t?.includes("b.ts"))).toBe(true);
    const before = strips().length;
    act(() => openContent(fileTab(wt, "c.ts"), { pin: true }));
    act(() => void runCommand("splitRight"));
    await waitFor(() => expect(strips()).toHaveLength(before + 1));
    expect(terminalMounts["sess-term1"]).toBe(1);
    expect(shownAgents()).toEqual(["agent-2"]);
  });

  it("opens a folder agent's link without ?dir= in its folder, not on the root Dashboard", async () => {
    const all = await api.listSessions();
    const spy = vi
      .spyOn(api, "listSessions")
      .mockResolvedValue(all.map((s) => (s.id === "sess-agent2" ? { ...s, dir: "scenes/intro" } : s)));
    await open("/worktree/wt-1/sess-agent2", "agent-2");
    expect(path).toBe("/worktree/wt-1/sess-agent2");
    expect(search).toBe("?dir=scenes%2Fintro");
    spy.mockRestore();
  });

  it("keeps the linked agent when the last selection was in another place", async () => {
    // What a project view leaves behind: an agent selected, no worktree.
    useWorkspaceStore.setState({ activeSessionId: "sess-main" });
    await open("/worktree/wt-1/sess-agent2", "agent-2");
    expect(path).toBe("/worktree/wt-1/sess-agent2");
  });

  it("a Space while renaming a tab does not press the tab and end the rename", async () => {
    const user = await open();
    await user.dblClick(await screen.findByRole("tab", { name: /term-1/ }));
    const input = screen.getByRole("textbox", { name: "Rename" });
    // What Safari/WKWebView (and old Chrome) do for a Space typed in a field inside a button: keyup presses the button.
    expect(fireEvent.keyUp(input, { key: " " })).toBe(false);
    const activate = vi.spyOn(useBaseLayoutStore.getState(), "activateTab");
    act(() => input.closest<HTMLElement>('[role="tab"]')!.click());
    expect(activate).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Rename" })).toHaveFocus();
  });

  it("still starts a terminal when the daemon serves no next name", async () => {
    const all = await api.listSessions();
    const list = vi.spyOn(api, "listSessions").mockResolvedValue(all.filter((s) => s.type !== "terminal"));
    const next = vi.spyOn(api, "nextTerminalName").mockRejectedValue(new Error("no route"));
    const create = vi.spyOn(api, "createSession");
    await open();
    act(() => void runCommand("toggleTerminal"));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: "wt-1", type: "terminal" })),
    );
    for (const s of [list, next, create]) s.mockRestore();
  });

  it("opens a second shell from the split's menu", async () => {
    const user = await open();
    const create = vi.spyOn(api, "createSession");
    fireEvent.contextMenu((await screen.findAllByRole("tab"))[0]!);
    await user.click(await screen.findByRole("menuitem", { name: "New terminal" }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: "wt-1", type: "terminal" })),
    );
    const made = await create.mock.results[0]!.value;
    expect(await screen.findByText(`terminal ${made.id}`)).toBeInTheDocument();
    create.mockRestore();
  });

  // C3: a sidebar link and the bridge both navigated, so Back needed three presses.
  it("adds one history entry for a sidebar click on an agent of another place", async () => {
    window.history.pushState(null, "", "/worktree/wt-1");
    const user = userEvent.setup();
    render(
      <BrowserRouter>
        <Probe />
        <Routes>
          <Route path="/worktree/:wtId" element={<Workspace />} />
          <Route path="/worktree/:wtId/:sessionId" element={<Workspace />} />
        </Routes>
      </BrowserRouter>,
    );
    await waitFor(() => expect(shownAgents()).toEqual(["main"]));
    const other = useServerStore.getState().sessions.find((s) => s.type === "agent" && s.worktreeId === "wt-3")!;
    const href = `/worktree/${other.worktreeId}/${other.id}`;
    // jsdom's window is "narrow", which folds the panel holding the agent links.
    act(() => useWorkspaceStore.getState().setSidebarNarrowFolded(false));
    const link = await waitFor(() => {
      const el = document.querySelector<HTMLAnchorElement>(`a[href="${href}"]`);
      if (!el) {
        const tree = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
        throw new Error(`no link to ${href}: ${tree.join(" ")}`);
      }
      return el;
    });
    const push = vi.spyOn(window.history, "pushState");
    await user.click(link);
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).toBe(other.id));
    await waitFor(() => expect(window.location.pathname).toBe(href));
    expect(push).toHaveBeenCalledTimes(1);

    // Another agent of the same place, picked without a link: Back returns to this one.
    const sibling = { ...other, id: "sess-sibling", name: "sibling", isMain: false };
    act(() => useServerStore.getState().applySessionCreated(sibling));
    pickAgent(sibling.id);
    await waitFor(() => expect(window.location.pathname).toBe(`/worktree/wt-3/${sibling.id}`));
    expect(push).toHaveBeenCalledTimes(2);
    act(() => window.history.back());
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).toBe(other.id));
    expect(window.location.pathname).toBe(href);
    push.mockRestore();
  });

  it("closes a deleted Vibe's file tabs in a space, once the Vibes have loaded", async () => {
    const vibe = await api.createVibe({ name: "Research", defaultCli: "claude" });
    const space = await api.createSpace({ name: "Mix" });
    const ref: BaseRef = { kind: "space", id: space.id, dir: "" };
    const tab = fileTab({ kind: "vibe", id: vibe.id }, "notes.txt");
    // An earlier test may have left the list loaded without this space, which would count as deleted.
    useSpacesStore.setState({ spaces: [space], loaded: true });
    render(
      <MemoryRouter initialEntries={[`/spaces/${space.id}`]}>
        <Routes>
          <Route path="/spaces/:spaceId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(getBaseView(ref)).not.toBeNull());
    act(() => {
      useVibesStore.getState().setVibes([vibe]);
      useBaseLayoutStore.getState().applyOp(ref, addTab(tab));
    });
    expect(await screen.findByRole("tab", { name: /notes\.txt/ })).toBeInTheDocument();

    act(() => useVibesStore.setState({ vibes: [], loaded: false }));
    expect(screen.getByRole("tab", { name: /notes\.txt/ })).toBeInTheDocument();

    const list = vi.spyOn(api, "listVibes").mockResolvedValue([]);
    act(() => useVibesStore.getState().setVibes([]));
    await waitFor(() => expect(screen.queryByRole("tab", { name: /notes\.txt/ })).not.toBeInTheDocument());
    list.mockRestore();
  });

  it("keeps a live Vibe's tab in a space when the Vibe list is stale", async () => {
    const vibe = await api.createVibe({ name: "Fresh", defaultCli: "claude" });
    const space = await api.createSpace({ name: "Stale" });
    const ref: BaseRef = { kind: "space", id: space.id, dir: "" };
    useSpacesStore.setState({ spaces: [space], loaded: true });
    render(
      <MemoryRouter initialEntries={[`/spaces/${space.id}`]}>
        <Routes>
          <Route path="/spaces/:spaceId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(getBaseView(ref)).not.toBeNull());
    const list = vi.spyOn(api, "listVibes");
    act(() => {
      useVibesStore.setState({ vibes: [], loaded: true });
      useBaseLayoutStore.getState().applyOp(ref, addTab(fileTab({ kind: "vibe", id: vibe.id }, "live.txt")));
    });
    await waitFor(() => expect(list).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(list.mock.results.map((r) => r.value));
    });
    expect(screen.getByRole("tab", { name: /live\.txt/ })).toBeInTheDocument();
    list.mockRestore();
  });

  it("renders VibeHome in the dashboard tab for a Vibe base and supports tabs", async () => {
    const vibe = await api.createVibe({ name: "Research", defaultCli: "claude" });
    const chat = await api.createVibeChat({ vibeId: vibe.id, prompt: "hello" });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={[`/vibes/${vibe.id}`]}>
        <Probe />
        <Routes>
          <Route path="/vibes/:id" element={<Workspace />} />
          <Route path="/vibes/:id/:sessionId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Research" })).toBeInTheDocument();
    expect(screen.queryByText("base dashboard")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Prompt" })).not.toBeInTheDocument();
    expect(screen.getByText("Chats · 1")).toBeInTheDocument();
    expect(path).toBe(`/vibes/${vibe.id}`);

    const chatName = new RegExp(chat.name ?? "hello");
    const chatTab = await screen.findByRole("tab", { name: chatName });
    await user.click(chatTab);
    await waitFor(() => expect(path).toBe(`/vibes/${vibe.id}/${chat.id}`));
    expect(await screen.findByRole("tab", { name: chatName, selected: true })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New tab" }));
    expect(await screen.findByRole("textbox", { name: "Prompt" })).toBeInTheDocument();
  });

  it("shows the new draft, not the Dashboard, when \"New chat\" is asked for while a chat of that Vibe is open", async () => {
    const vibe = await api.createVibe({ name: "Research", defaultCli: "claude" });
    const chat = await api.createVibeChat({ vibeId: vibe.id, prompt: "hello" });
    function AskNewChat() {
      const navigate = useNavigate();
      return <button onClick={() => navigate(`/vibes/${vibe.id}`, { state: { newVibeChat: 1 } })}>ask new chat</button>;
    }
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={[`/vibes/${vibe.id}/${chat.id}`]}>
        <Probe />
        <AskNewChat />
        <Routes>
          <Route path="/vibes/:id" element={<Workspace />} />
          <Route path="/vibes/:id/:sessionId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(selected()).toHaveLength(1));
    await waitFor(() => expect(selected()[0]).not.toMatch(/Dashboard/));
    const chatTab = selected()[0];

    await user.click(screen.getByRole("button", { name: "ask new chat" }));

    await waitFor(() => expect(selected()[0]).not.toBe(chatTab));
    expect(screen.getByRole("tab", { name: /Dashboard/ })).toHaveAttribute("aria-selected", "false");
  });

  it("supports multiple independent Vibe draft tabs and discards one", async () => {
    localStorage.clear();
    ensureDraftTextSync(api);
    const vibe = await api.createVibe({ name: "Research", defaultCli: "claude" });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={[`/vibes/${vibe.id}`]}>
        <Probe />
        <Routes>
          <Route path="/vibes/:id" element={<Workspace />} />
          <Route path="/vibes/:id/:sessionId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("button", { name: "New chat" }));
    const firstBox = await screen.findByRole("textbox", { name: "Prompt" });
    await user.type(firstBox, "first idea");

    await user.click(screen.getByRole("tab", { name: "Dashboard" }));
    await user.click(await screen.findByRole("button", { name: "New chat" }));
    const secondBox = await screen.findByRole("textbox", { name: "Prompt" });
    expect(secondBox).toHaveValue("");
    await user.type(secondBox, "second idea");

    // Each tab's text is its own server draft, and titles the tab.
    const texts = async () =>
      (await api.listDraftTexts())
        .filter((d) => d.scope.startsWith(`vibe:${vibe.id}:`) && d.text !== "")
        .map((d) => d.text)
        .sort();
    await waitFor(async () => expect(await texts()).toEqual(["first idea", "second idea"]), { timeout: 3000 });
    expect(screen.getByRole("tab", { name: /second idea/ })).toBeInTheDocument();

    // A draft with text asks first, and keeps the text until confirmed.
    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard draft?" });
    expect(await texts()).toHaveLength(2);
    await user.click(within(dialog).getByRole("button", { name: "Discard draft" }));
    await waitFor(async () => expect(await texts()).toEqual(["first idea"]));
  });

  it("middle-clicking a non-dashboard tab dismisses it and leaves Dashboard intact", async () => {
    const vibe = await api.createVibe({ name: "Research", defaultCli: "claude" });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={[`/vibes/${vibe.id}`]}>
        <Probe />
        <Routes>
          <Route path="/vibes/:id" element={<Workspace />} />
          <Route path="/vibes/:id/:sessionId" element={<Workspace />} />
        </Routes>
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("button", { name: "New chat" }));
    const draftTab = await screen.findByRole("tab", { name: "New chat" });
    const dashTab = screen.getByRole("tab", { name: "Dashboard" });

    fireEvent.mouseDown(dashTab, { button: 1 });
    fireEvent(dashTab, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    expect(screen.getByRole("tab", { name: "Dashboard" })).toBeInTheDocument();

    fireEvent.mouseDown(draftTab, { button: 1 });
    fireEvent(draftTab, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "New chat" })).not.toBeInTheDocument());
    expect(screen.getByRole("tab", { name: "Dashboard" })).toBeInTheDocument();
  });

  it("an agent's page with no room to split waits behind the chat", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(300);
    await open();
    act(() => void openBrowserInSplits("http://localhost:3000/", "wt-1", "agent"));
    expect(await screen.findByRole("tab", { name: "localhost:3000" })).toHaveAttribute("aria-selected", "false");
    expect(shownAgents()).toEqual(["main"]);
    vi.restoreAllMocks();
  });

  it("an agent's report waits behind the chat, and the user's own open shows it", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(300);
    await open();
    const report = fileTab({ kind: "worktree", id: "wt-1" }, "report.html");
    act(() => openContent(report, { pin: true, agent: true }));
    expect(await screen.findByRole("tab", { name: "report.html" })).toHaveAttribute("aria-selected", "false");
    expect(shownAgents()).toEqual(["main"]);
    act(() => openContent(report, { pin: true }));
    expect(screen.getByRole("tab", { name: "report.html" })).toHaveAttribute("aria-selected", "true");
    vi.restoreAllMocks();
  });
});
