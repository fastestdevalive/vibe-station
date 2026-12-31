import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import { api } from "@/api";
import type { Session } from "@/api/types";
import { DemoEnvProvider } from "@/context/DemoEnv";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useModesStore } from "@/store/modesStore";
import { ChatOptionsButton } from "./ChatOptionsMenu";

function makeSession(over: Partial<Session>): Session {
  return {
    id: "s1",
    worktreeId: "wt-1",
    projectId: "p1",
    modeId: null,
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "s1",
    channel: "json",
    createdAt: new Date(0).toISOString(),
    ...over,
  } as Session;
}

const mobile = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/useIsMobile", () => ({ useIsMobile: () => mobile.value, MOBILE_QUERY: "(max-width: 768px)" }));

function Harness({
  isMobile = false,
  sessionId = "s1",
  paneBusy,
}: {
  isMobile?: boolean;
  sessionId?: string | null;
  paneBusy?: { turn: boolean; queued: number };
}) {
  mobile.value = isMobile;
  return (
    <DemoEnvProvider value={{ demo: false } as never}>
      <ChatOptionsButton sessionId={sessionId} variant="chat" paneBusy={paneBusy} />
    </DemoEnvProvider>
  );
}

function seed(sessions: Session[], activeSessionId: string | null = "s1") {
  act(() => {
    useServerStore.setState({ sessions });
    useWorkspaceStore.setState({ activeSessionId, terminalFontScale: 1, sessionStates: {} });
  });
}

afterEach(() => vi.useRealTimers());

describe("ChatOptionsButton", () => {
  beforeEach(() => {
    useModesStore.getState()._reset();
    vi.spyOn(api, "getConnectionState").mockReturnValue("online");
    vi.spyOn(api, "subscribeConnection").mockImplementation((h) => {
      h("online");
      return () => {};
    });
  });

  it("turns the switch off with 'You are offline.' while disconnected", () => {
    vi.spyOn(api, "getConnectionState").mockReturnValue("disconnected");
    vi.spyOn(api, "subscribeConnection").mockImplementation((h) => {
      h("disconnected");
      return () => {};
    });
    seed([makeSession({})]);
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.getByText("You are offline.")).toBeInTheDocument();
  });

  it("is dimmed with 'Open an agent first' and does not open when no agent is in view", () => {
    seed([], null);
    render(<Harness />);
    const btn = screen.getByRole("button", { name: "Chat options" });
    expect(btn).toHaveAttribute("title", "Open an agent first");
    expect(btn).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(btn);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens a menu with text size, the switch and previous sessions; Esc closes and refocuses the trigger", () => {
    seed([makeSession({ name: "main" })]);
    render(<Harness />);
    const btn = screen.getByRole("button", { name: "Chat options" });
    fireEvent.click(btn);
    const menu = screen.getByRole("menu", { name: "Chat options" });
    expect(within(menu).getByRole("group", { name: "Text size" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /Switch to terminal/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /Previous sessions/ })).toHaveTextContent("None");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(btn).toHaveFocus();
  });

  it("steps the shared font scale by 5% (menu stays open), shows the percent, and resets", () => {
    seed([makeSession({})]);
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    const menu = screen.getByRole("menu");
    const reset = within(menu).getByRole("button", { name: "Reset to 100%" });
    expect(reset).toBeDisabled();
    fireEvent.click(within(menu).getByRole("button", { name: "Larger" }));
    expect(useWorkspaceStore.getState().terminalFontScale).toBe(1.05);
    expect(within(menu).getByText("105%")).toBeInTheDocument();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(reset);
    expect(useWorkspaceStore.getState().terminalFontScale).toBe(1);
  });

  it("dims Smaller/Larger at the limits", () => {
    seed([makeSession({})]);
    act(() => useWorkspaceStore.setState({ terminalFontScale: 0.75 }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.getByRole("button", { name: "Smaller" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Larger" })).not.toBeDisabled();
  });

  it("turns the switch off with the reason on screen while the agent is working", () => {
    seed([makeSession({})]);
    act(() => useWorkspaceStore.setState({ sessionStates: { s1: "working" } }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.getByRole("menuitem", { name: /Switch to terminal/ })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("after this turn")).toBeInTheDocument();
  });

  it("gates the switch on the pane's own queued / edited turns, not just the lifecycle state", () => {
    seed([makeSession({})]);
    const { rerender } = render(<Harness paneBusy={{ turn: false, queued: 0 }} />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.getByRole("menuitem", { name: /Switch to terminal/ })).toHaveAttribute("aria-disabled", "false");
    rerender(<Harness paneBusy={{ turn: false, queued: 2 }} />);
    expect(screen.getByRole("menuitem", { name: /Switch to terminal/ })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("after this turn")).toBeInTheDocument();
    rerender(<Harness paneBusy={{ turn: true, queued: 0 }} />);
    expect(screen.getByRole("menuitem", { name: /Switch to terminal/ })).toHaveAttribute("aria-disabled", "true");
  });

  it("scales its own text with the Text size control (it is portaled out of the pane)", () => {
    seed([makeSession({})]);
    act(() => useWorkspaceStore.setState({ terminalFontScale: 1.5 }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    const menu = screen.getByRole("menu", { name: "Chat options" });
    expect(menu.style.getPropertyValue("--font-size-code")).toBe("20px");
    expect(menu.style.getPropertyValue("--font-size-sm")).toBe("18px");
    act(() => useWorkspaceStore.setState({ terminalFontScale: 0.85 }));
    fireEvent.click(screen.getByRole("button", { name: "Larger" }));
    expect(menu.style.getPropertyValue("--font-size-code")).toBe(`${Math.round(13 * 0.9)}px`);
  });

  it("offers Switch to Rich Chat for a terminal agent", () => {
    seed([makeSession({ channel: "tmux" })]);
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.getByRole("menuitem", { name: /Switch to Rich Chat/ })).toBeInTheDocument();
  });

  it("lists previous sessions in the same box; Esc goes back one level first, opening one closes the menu", () => {
    const a = makeSession({ id: "a", name: "Old one", supersededBy: "s1", isMain: false });
    seed([a, makeSession({ name: "main" })]);
    render(<Harness />);
    const btn = screen.getByRole("button", { name: "Chat options" });
    fireEvent.click(btn);
    const item = screen.getByRole("menuitem", { name: /Previous sessions/ });
    expect(item).toHaveTextContent("1");
    fireEvent.click(item);
    expect(screen.getByRole("button", { name: "Old one" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("group", { name: "Text size" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /Previous sessions/ }));
    fireEvent.click(screen.getByRole("button", { name: "Old one" }));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("a");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens a second level beside the menu on hover and closes it over a plain row", () => {
    vi.useFakeTimers();
    seed([makeSession({ name: "main" })]);
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    fireEvent.pointerOver(screen.getByRole("menuitem", { name: /Previous sessions/ }));
    act(() => void vi.advanceTimersByTime(100));
    expect(screen.getByRole("menu", { name: "Chat options submenu" })).toHaveTextContent("No previous sessions");
    // The menu itself stays as it was.
    expect(screen.getByRole("group", { name: "Text size" })).toBeInTheDocument();
    fireEvent.pointerOver(screen.getByRole("menuitem", { name: /Switch to terminal/ }));
    act(() => void vi.advanceTimersByTime(250));
    expect(screen.queryByRole("menu", { name: "Chat options submenu" })).toBeNull();
  });

  it("opens the side panel with the arrow key, takes focus into it and gives it back", () => {
    seed([makeSession({ name: "main" })]);
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    const row = screen.getByRole("menuitem", { name: /Previous sessions/ });
    row.focus();
    fireEvent.keyDown(row, { key: "ArrowRight" });
    // Nothing in it to focus: the panel itself holds it.
    const panel = screen.getByRole("menu", { name: "Chat options submenu" });
    expect(panel).toHaveFocus();
    fireEvent.keyDown(panel, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "Chat options submenu" })).toBeNull();
    expect(row).toHaveFocus();
  });

  it("moves between items with the arrow keys", () => {
    seed([makeSession({})]);
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    const menu = screen.getByRole("menu");
    const smaller = within(menu).getByRole("button", { name: "Smaller" });
    expect(smaller).toHaveFocus();
    fireEvent.keyDown(menu, { key: "End" });
    expect(within(menu).getByRole("menuitem", { name: "Terminate agent…" })).toHaveFocus();
    within(menu).getByRole("menuitem", { name: /Previous sessions/ }).focus();
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(within(menu).getByRole("menuitem", { name: /Switch to terminal/ })).toHaveFocus();
  });

  it("renders as a bottom sheet on phones", () => {
    seed([makeSession({})]);
    render(<Harness isMobile />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.getByRole("menu").className).toContain("chat-options--sheet");
  });

  it("acts on the session of its own pane, not the last active agent", () => {
    seed([makeSession({ id: "s1", channel: "json" }), makeSession({ id: "s2", channel: "tmux" })], "s1");
    render(<Harness sessionId="s2" />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: /Switch to Rich Chat/ })).toBeInTheDocument();
  });

  it("stays usable while a pane is fullscreen (it lives in the pane, not the chip)", () => {
    seed([makeSession({})]);
    act(() => useWorkspaceStore.setState({ workspacePaneFullscreen: "agent" }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    act(() => useWorkspaceStore.setState({ workspacePaneFullscreen: null }));
  });
});
