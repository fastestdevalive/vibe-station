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
import { fileTab } from "@/lib/baseLayout";
import { runCommand } from "@/lib/commands";
import { openBrowserInSplits } from "@/lib/openBrowser";
import { openContent } from "@/lib/openContent";
import { _resetBaseLayouts, useBaseLayoutStore, revealTerminal } from "@/store/baseLayoutStore";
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

async function open(url = "/worktree/wt-1", ready = /term-1/) {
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
  await screen.findByRole("tab", { name: ready });
  return user;
}

const selected = () => screen.getAllByRole("tab", { selected: true }).map((t) => t.textContent);

describe("BaseWorkspace", () => {
  beforeEach(() => {
    _resetBaseLayouts();
    sessionStorage.clear();
    useServerStore.setState({ sessions: [], loaded: false });
    useVibesStore.setState({ vibes: [], loaded: false });
    useWorkspaceStore.setState({ activeWorktreeId: null, activeSessionId: null, activeTerminalSessionId: null, lastSessionByWorktree: {} });
    for (const k of Object.keys(terminalMounts)) delete terminalMounts[k];
  });

  it("starts on the main agent without a Dashboard tab, follows the picked tab, and hides an agent without ending it", async () => {
    const user = await open();
    expect(screen.queryByRole("tab", { name: "Dashboard" })).not.toBeInTheDocument();
    expect(screen.queryByText("base dashboard")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /main/, selected: true })).toBeInTheDocument();
    await waitFor(() => expect(path).toBe("/worktree/wt-1/sess-main"));

    await user.click(screen.getByRole("tab", { name: /agent-2/ }));
    await waitFor(() => expect(path).toBe("/worktree/wt-1/sess-agent2"));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("sess-agent2");

    await user.click(within(screen.getByRole("tab", { name: /agent-2/ })).getByRole("button", { name: /^Hide agent-2/ }));
    expect(screen.queryByRole("tab", { name: /agent-2/ })).not.toBeInTheDocument();
    expect(useServerStore.getState().sessions.some((s) => s.id === "sess-agent2")).toBe(true);

    await user.click(screen.getByRole("button", { name: "Hidden tabs: 1" }));
    await user.click(screen.getByRole("menuitem", { name: /agent-2/ }));
    expect(await screen.findByRole("tab", { name: /agent-2/, selected: true })).toBeInTheDocument();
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
    const user = await open("/worktree/wt-1/sess-agent2");
    await user.click(screen.getByRole("tab", { name: /term-1/ }));
    await screen.findByText("terminal sess-term1");

    await user.click(screen.getByRole("tab", { name: /agent-2/ }));
    const strips = () => screen.getAllByRole("tablist");
    const before = strips().length;
    act(() => void runCommand("splitRight"));
    await waitFor(() => expect(strips()).toHaveLength(before + 1));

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
  });

  it("opens a folder agent's link without ?dir= in its folder, not on the root Dashboard", async () => {
    const all = await api.listSessions();
    const spy = vi
      .spyOn(api, "listSessions")
      .mockResolvedValue(all.map((s) => (s.id === "sess-agent2" ? { ...s, dir: "scenes/intro" } : s)));
    await open("/worktree/wt-1/sess-agent2", /agent-2/);
    await waitFor(() => expect(selected().some((t) => t?.includes("agent-2"))).toBe(true));
    expect(path).toBe("/worktree/wt-1/sess-agent2");
    expect(search).toBe("?dir=scenes%2Fintro");
    spy.mockRestore();
  });

  it("keeps the linked agent when the last selection was in another place", async () => {
    // What a project view leaves behind: an agent selected, no worktree.
    useWorkspaceStore.setState({ activeSessionId: "sess-main" });
    await open("/worktree/wt-1/sess-agent2");
    await waitFor(() => expect(selected().some((t) => t?.includes("agent-2"))).toBe(true));
    expect(path).toBe("/worktree/wt-1/sess-agent2");
  });

  it("a Space while renaming a tab does not press the tab and end the rename", async () => {
    const user = await open();
    await user.dblClick(screen.getByRole("tab", { name: /main/ }));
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
    await open("/worktree/wt-1", /agent-2/);
    act(() => void runCommand("toggleTerminal"));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: "wt-1", type: "terminal" })),
    );
    for (const s of [list, next, create]) s.mockRestore();
  });

  it("opens a second shell from the split's menu", async () => {
    const user = await open();
    const create = vi.spyOn(api, "createSession");
    fireEvent.contextMenu(screen.getAllByRole("tab")[0]!);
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
    await screen.findByRole("tab", { name: /term-1/ });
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
    push.mockRestore();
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
    expect(screen.getByRole("tab", { name: /main/, selected: true })).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("an agent's report waits behind the chat, and the user's own open shows it", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(300);
    await open();
    const report = fileTab({ kind: "worktree", id: "wt-1" }, "report.html");
    act(() => openContent(report, { pin: true, agent: true }));
    expect(await screen.findByRole("tab", { name: "report.html" })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("tab", { name: /main/, selected: true })).toBeInTheDocument();
    act(() => openContent(report, { pin: true }));
    expect(screen.getByRole("tab", { name: "report.html" })).toHaveAttribute("aria-selected", "true");
    vi.restoreAllMocks();
  });
});
