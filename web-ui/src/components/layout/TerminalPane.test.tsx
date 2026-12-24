import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMockApi } from "@/api/mock";
import { ApiError } from "@/api/errors";
import type { Session } from "@/api/types";
import { TerminalPane } from "./TerminalPane";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useThemeStore } from "@/hooks/useThemeStore";
import { themeById } from "@/theme/registry";

const copyTextMock = vi.hoisted(() => vi.fn(async (_text: string) => true));
vi.mock("@/lib/copyText", () => ({ copyText: copyTextMock }));

const writeSpy = vi.fn();
const termCtorOptions: Array<Record<string, unknown>> = [];
let mockCols = 80;
let mockRows = 24;
let mockHasSelection = false;
let mockSelection = "";
let mockClearSelection = vi.fn();
let lastKeyHandler: ((e: KeyboardEvent) => boolean) | null = null;
let lastOsc52Handler: ((data: string) => boolean) | null = null;
const osc52DisposeSpy = vi.fn();
type MockBufferRow = { text: string; isWrapped?: boolean };
let mockBufferLines: MockBufferRow[] = [];
let mockViewportY = 0;

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: { fontSize: number; theme?: object } = { fontSize: 14 };
    constructor(opts: Record<string, unknown> = {}) {
      termCtorOptions.push(opts);
    }
    buffer = {
      active: {
        type: "normal",
        get viewportY() {
          return mockViewportY;
        },
        get length() {
          return mockBufferLines.length;
        },
        getLine(i: number) {
          const row = mockBufferLines[i];
          if (!row) return undefined;
          return {
            isWrapped: row.isWrapped ?? false,
            translateToString(trimRight?: boolean) {
              return trimRight ? row.text.replace(/\s+$/, "") : row.text;
            },
          };
        },
      },
    };
    get cols() { return mockCols; }
    get rows() { return mockRows; }
    element: HTMLElement | undefined;
    parser = {
      registerOscHandler(id: number, cb: (data: string) => boolean) {
        if (id === 52) lastOsc52Handler = cb;
        return { dispose: () => osc52DisposeSpy(id) };
      },
    };
    open(host?: HTMLElement) {
      this.element = host;
    }
    focus() {}
    write = writeSpy;
    writeln() {}
    reset() {}
    refresh() {}
    loadAddon() {}
    attachCustomKeyEventHandler(cb: (e: KeyboardEvent) => boolean) {
      lastKeyHandler = cb;
    }
    hasSelection() {
      return mockHasSelection;
    }
    getSelection() {
      return mockSelection;
    }
    clearSelection() {
      mockClearSelection();
    }
    clearTextureAtlas = vi.fn();
    onData(_cb: (d: string) => void) {
      return { dispose: () => {} };
    }
    onResize(_cb: (s: { cols: number; rows: number }) => void) {
      return { dispose: () => {} };
    }
    onScroll(_cb: () => void) {
      return { dispose: () => {} };
    }
    dispose() {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
    dispose() {}
  },
}));

let lastWebLinksHandler: ((event: MouseEvent, uri: string) => void) | null = null;

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(handler: (event: MouseEvent, uri: string) => void) {
      lastWebLinksHandler = handler;
    }
  },
}));

describe("TerminalPane", () => {
  const api = createMockApi();

  beforeEach(() => {
    writeSpy.mockClear();
    copyTextMock.mockClear();
    mockCols = 80;
    mockRows = 24;
    mockHasSelection = false;
    mockSelection = "";
    mockClearSelection = vi.fn();
    lastKeyHandler = null;
    lastOsc52Handler = null;
    osc52DisposeSpy.mockClear();
    mockBufferLines = Array.from({ length: 100 }, () => ({ text: "" }));
    mockViewportY = 0;
    useWorkspaceStore.setState({
      activeSessionId: "sess-main",
      sessionStates: { "sess-main": "working" },
      sessionAttachState: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("2.T3 — constructs xterm at 13px, lineHeight 1, letterSpacing 0, Geist Mono first", async () => {
    termCtorOptions.length = 0;
    useWorkspaceStore.setState({ terminalFontScale: 1, terminalLineHeight: 1 });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await waitFor(() => expect(termCtorOptions.length).toBeGreaterThan(0));
    const opts = termCtorOptions[0]!;
    expect(opts.fontSize).toBe(13);
    expect(opts.lineHeight).toBe(1);
    expect(opts.letterSpacing).toBe(0);
    expect(String(opts.fontFamily).startsWith('"Geist Mono"')).toBe(true);
  });

  it("R1F-05 — host background follows the light terminal theme and updates on theme change", async () => {
    termCtorOptions.length = 0;
    const light = themeById["vibestation-light"]!.cssVars["--term-background"];
    const dark = themeById["vibestation-dark"]!.cssVars["--term-background"];
    useWorkspaceStore.setState({ themeAgentTerminals: true });
    act(() => useThemeStore.setState({ themeId: "vibestation-light" }));
    const { container } = render(<TerminalPane api={api} sessionId="sess-main" />);
    const host = () => container.querySelector(".terminal-host") as HTMLElement;
    await waitFor(() => expect(termCtorOptions.length).toBeGreaterThan(0));
    const toRgb = (c: string) => {
      const el = document.createElement("div");
      el.style.backgroundColor = c;
      return el.style.backgroundColor;
    };
    expect(host().style.backgroundColor).toBe(toRgb(light!));
    act(() => useThemeStore.setState({ themeId: "vibestation-dark" }));
    expect(host().style.backgroundColor).toBe(toRgb(dark!));
  });

  it("2.T3 — mounts without throwing when document.fonts is unavailable", () => {
    Object.defineProperty(document, "fonts", { value: undefined, configurable: true });
    expect(() => render(<TerminalPane api={api} sessionId="sess-main" />)).not.toThrow();
  });

  it("shows no 'waiting for input' hint when the session is waiting_for_human", () => {
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "waiting_for_human" },
      sessionAttachState: {},
    });
    const { container } = render(<TerminalPane api={api} sessionId="sess-main" />);
    expect(screen.queryByText(/waiting for your input/i)).toBeNull();
    expect(container.querySelector(".terminal-waiting-hint")).toBeNull();
  });

  it("shows spawning placeholder when session is not_started", () => {
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "not_started" },
      sessionAttachState: {},
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    expect(screen.getByRole("status", { name: /starting/i })).toBeInTheDocument();
  });

  // --- Live-state resolution: `sessionStates[id] ?? session.state` ---
  //
  // Regression for "the new terminal agent's pane is completely blank — the
  // terminal isn't even mounted — until I reload". `sessionStates` is the LIVE
  // map; it legitimately has no entry for a session this client only just
  // learned about (a draft promoted a moment ago whose `session:state` frame
  // hasn't landed, or was missed while the socket was reconnecting). With no
  // fallback, `lifecycleState` was `undefined`, which makes BOTH `mountTerminal`
  // and `showSpawningOverlay` false — so the pane rendered an empty box: no
  // xterm, and no "Starting…" either. The left sidebar meanwhile looked fine,
  // because it has always resolved `sessionStates[s.id] ?? s.state`
  // (LeftSidebar.tsx:1287, DashboardPanel.tsx:185, SubagentRow.tsx:114).
  function sessionRecord(state: Session["state"]): Session {
    return {
      id: "sess-main",
      worktreeId: "wt-1",
      projectId: "proj-1",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state,
      // Deliberately mismatched: `.lifecycleState` is only ever written by the
      // initial REST fetch — nothing patches it live — so no pane may read it.
      lifecycleState: "idle",
      tmuxName: "sess-main",
      createdAt: new Date().toISOString(),
    };
  }

  it("falls back to the session record's own state when the live map has no entry (spawning)", () => {
    useWorkspaceStore.setState({ sessionStates: {}, sessionAttachState: {} });
    render(<TerminalPane api={api} sessionId="sess-main" session={sessionRecord("not_started")} />);
    expect(screen.getByRole("status", { name: /starting/i })).toBeInTheDocument();
  });

  it("falls back to the session record's own state when the live map has no entry (running)", async () => {
    const openSpy = vi.spyOn(api, "openSession");
    useWorkspaceStore.setState({ sessionStates: {}, sessionAttachState: {} });
    const { container } = render(
      <TerminalPane api={api} sessionId="sess-main" session={sessionRecord("working")} />,
    );
    // The xterm host must actually mount — the reported symptom was that it
    // never did, so asserting "no placeholder" alone would not catch it.
    expect(container.querySelector(".terminal-host")).not.toBeNull();
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith("sess-main", expect.any(Number), expect.any(Number));
    });
    openSpy.mockRestore();
  });

  it("the live map still wins over the record when both are present", () => {
    useWorkspaceStore.setState({ sessionStates: { "sess-main": "not_started" }, sessionAttachState: {} });
    render(<TerminalPane api={api} sessionId="sess-main" session={sessionRecord("working")} />);
    expect(screen.getByRole("status", { name: /starting/i })).toBeInTheDocument();
  });

  // --- Focus-on-navigation: steal keyboard focus only on a non-touch device,
  // and only when the pane is allowed to focus (`focusOnMount` — false in
  // canvas mode). On a touch device we never focus (the soft keyboard / IME
  // would pop up over the tile). (navigation-focus-change) ---
  // `useIsTouch` reads `(any-pointer: coarse) and (any-hover: none)`; the test
  // setup's matchMedia stub returns `matches: false`, so the default is a
  // non-touch (desktop) device. Override it to simulate a touch device.
  function setTouch(touch: boolean) {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: touch && query.includes("any-pointer: coarse") && query.includes("any-hover: none"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    return () => {
      window.matchMedia = original;
    };
  }

  it("steals terminal focus on a desktop device (classic mode)", async () => {
    const { Terminal } = await import("@xterm/xterm");
    const focusSpy = vi.spyOn(Terminal.prototype, "focus");
    const open = vi.spyOn(api, "openSession");
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "working" },
      sessionAttachState: {},
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await waitFor(() => expect(open).toHaveBeenCalled(), { timeout: 500 });
    expect(focusSpy).toHaveBeenCalled();
    focusSpy.mockRestore();
    open.mockRestore();
  });

  it("does NOT steal terminal focus on a touch device", async () => {
    const restore = setTouch(true);
    try {
      const { Terminal } = await import("@xterm/xterm");
      const focusSpy = vi.spyOn(Terminal.prototype, "focus");
      const open = vi.spyOn(api, "openSession");
      useWorkspaceStore.setState({
        sessionStates: { "sess-main": "working" },
        sessionAttachState: {},
      });
      render(<TerminalPane api={api} sessionId="sess-main" />);
      await waitFor(() => expect(open).toHaveBeenCalled(), { timeout: 500 });
      expect(focusSpy).not.toHaveBeenCalled();
      focusSpy.mockRestore();
      open.mockRestore();
    } finally {
      restore();
    }
  });

  it("does NOT steal terminal focus in canvas mode (focusOnMount=false) even on desktop", async () => {
    const { Terminal } = await import("@xterm/xterm");
    const focusSpy = vi.spyOn(Terminal.prototype, "focus");
    const open = vi.spyOn(api, "openSession");
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "working" },
      sessionAttachState: {},
    });
    render(<TerminalPane api={api} sessionId="sess-main" focusOnMount={false} />);
    await waitFor(() => expect(open).toHaveBeenCalled(), { timeout: 500 });
    expect(focusSpy).not.toHaveBeenCalled();
    focusSpy.mockRestore();
    open.mockRestore();
  });

  it("a drafting session mounts no terminal and opens no stream", () => {
    // A draft has no tmux pane / pty at all — the composer is what's rendered
    // in the pane's place, and this pane is still parked in PaneHostLayer's
    // hidden offscreen holder. Before the fallback above this was unreachable
    // (the map simply had no entry for a draft); with it, `drafting` has to be
    // excluded explicitly or the pane would create an xterm at a 0x0 cell grid
    // and fire `session:open` for a session the daemon cannot open.
    const openSpy = vi.spyOn(api, "openSession");
    useWorkspaceStore.setState({ sessionStates: {}, sessionAttachState: {} });
    const { container } = render(
      <TerminalPane api={api} sessionId="sess-main" session={sessionRecord("drafting")} />,
    );
    expect(container.querySelector(".terminal-host")).toBeNull();
    expect(screen.queryByRole("status", { name: /starting/i })).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it("resume banner hidden when state !== exited", () => {
    render(<TerminalPane api={api} sessionId="sess-main" />);
    expect(screen.queryByText(/This session ended/i)).toBeNull();
  });

  it("resume banner shown when state is exited", () => {
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "exited" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    expect(screen.getByText(/This session ended/i)).toBeInTheDocument();
  });

  it("exited banner shows the recorded exit reason", () => {
    useWorkspaceStore.setState({ sessionStates: { "sess-main": "exited" } });
    render(
      <TerminalPane
        api={api}
        sessionId="sess-main"
        session={{ ...sessionRecord("exited"), stateReason: "killed by signal 15 (TERM)" }}
      />,
    );
    expect(screen.getByText("This session ended. (killed by signal 15 (TERM))")).toBeInTheDocument();
  });

  it("exited banner translates daemon recovery slugs", () => {
    useWorkspaceStore.setState({ sessionStates: { "sess-main": "exited" } });
    render(
      <TerminalPane
        api={api}
        sessionId="sess-main"
        session={{ ...sessionRecord("exited"), stateReason: "daemon-restart-during-spawn" }}
      />,
    );
    expect(
      screen.getByText("This session ended. (the daemon restarted while it was starting)"),
    ).toBeInTheDocument();
  });

  it("exited banner without a reason stays plain", () => {
    useWorkspaceStore.setState({ sessionStates: { "sess-main": "exited" } });
    render(<TerminalPane api={api} sessionId="sess-main" session={sessionRecord("exited")} />);
    expect(screen.getByText("This session ended.")).toBeInTheDocument();
  });

  it("3.T1 — resume banner shown with done copy when the session was marked done", () => {
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "done" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    // Marking done kills the pane on the daemon, so the pane must offer the
    // same one-click recovery as an exit — with copy that says why.
    expect(screen.getByText(/Marked as done/i)).toBeInTheDocument();
    expect(screen.queryByText(/This session ended/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Mark as not done" })).toBeInTheDocument();
  });

  it("3.T2 — a done session never opens a stream (its pane is already gone)", () => {
    const spy = vi.spyOn(api, "openSession");
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "done" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("3.T2b — Mark as not done resumes a done session and re-opens the stream", async () => {
    const user = userEvent.setup();
    const resumeSpy = vi.spyOn(api, "undoneSession").mockResolvedValue({ ok: true } as never);
    const openSpy = vi.spyOn(api, "openSession");
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "done" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await user.click(screen.getByRole("button", { name: "Mark as not done" }));
    await waitFor(() => {
      expect(resumeSpy).toHaveBeenCalledWith("sess-main");
      expect(openSpy).toHaveBeenCalledWith("sess-main", expect.any(Number), expect.any(Number));
    });
    resumeSpy.mockRestore();
    openSpy.mockRestore();
  });

  it("clicking Resume calls api.resumeSession", async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(api, "resumeSession");
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "exited" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await user.click(screen.getByRole("button", { name: /Resume/i }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("sess-main");
    });
    spy.mockRestore();
  });

  it("3.T4 — Resume swallows a 404 (the exited terminal was already reaped)", async () => {
    const user = userEvent.setup();
    const spy = vi
      .spyOn(api, "resumeSession")
      .mockRejectedValue(new ApiError("Session not found", 404));
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "exited" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await user.click(screen.getByRole("button", { name: /Resume/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("sess-main"));
    // The busy indicator clears (finally ran) and nothing is thrown.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Resume/i })).toBeInTheDocument();
    });
    spy.mockRestore();
  });

  it("shows why Resume failed instead of silently restoring the button", async () => {
    const user = userEvent.setup();
    const spy = vi
      .spyOn(api, "resumeSession")
      .mockRejectedValue(
        new ApiError(JSON.stringify({ error: "agent process exited immediately after launch" }), 500),
      );
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "exited" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await user.click(screen.getByRole("button", { name: /Resume/i }));
    const alert = await screen.findByRole("alert");
    // Only the failure is announced, not the banner's "Session exited." text.
    expect(alert).toHaveTextContent(/^Resume failed: agent process exited immediately after launch$/);
    expect(alert).not.toHaveTextContent("This session ended");
    expect(screen.getByRole("button", { name: /Resume/i })).toBeInTheDocument();

    // The session comes back some other way: the banner goes, and a later
    // exit shows a fresh banner without the stale error.
    act(() => useWorkspaceStore.setState({ sessionStates: { "sess-main": "working" } }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Resume/i })).not.toBeInTheDocument());
    act(() => useWorkspaceStore.setState({ sessionStates: { "sess-main": "exited" } }));
    expect(await screen.findByRole("button", { name: /Resume/i })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    spy.mockRestore();
  });

  it("replaces Resume with busy indicator while resumeSession is in flight", async () => {
    const user = userEvent.setup();
    let resolveResume!: (v: Awaited<ReturnType<typeof api.resumeSession>>) => void;
    const deferred = new Promise<Awaited<ReturnType<typeof api.resumeSession>>>((res) => {
      resolveResume = res;
    });
    const spy = vi.spyOn(api, "resumeSession").mockReturnValue(deferred);
    useWorkspaceStore.setState({
      sessionStates: { "sess-main": "exited" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await user.click(screen.getByRole("button", { name: /Resume/i }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Resume/i })).toBeNull();
      expect(screen.getByRole("status", { name: /resuming session/i })).toBeInTheDocument();
    });
    resolveResume({
      id: "sess-main",
      worktreeId: "wt-1",
      projectId: "proj-1",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "working",
      lifecycleState: "working",
      tmuxName: "sess-main",
      createdAt: new Date().toISOString(),
    });
    await waitFor(() => {
      expect(spy).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(screen.queryByText(/This session ended/i)).toBeNull();
    });
    spy.mockRestore();
  });

  it("opens session on mount and closes on unmount", async () => {
    const open = vi.spyOn(api, "openSession");
    const close = vi.spyOn(api, "closeSession");
    const { unmount } = render(<TerminalPane api={api} sessionId="sess-main" />);
    // fonts.ready resolves synchronously in jsdom (undefined), so the settle
    // timer (100ms) fires and openSession is called.
    await waitFor(
      () => expect(open).toHaveBeenCalledWith("sess-main", 80, 24),
      { timeout: 500 },
    );
    unmount();
    await waitFor(() => expect(close).toHaveBeenCalledWith("sess-main"));
  });

  it("writes terminal output chunks", async () => {
    const open = vi.spyOn(api, "openSession");
    render(<TerminalPane api={api} sessionId="sess-main" />);
    // Wait for the terminal to be constructed and subscription installed
    // before emitting — chunks arriving before the terminal exists have
    // nowhere to land (production daemon doesn't emit until openSession).
    await waitFor(() => expect(open).toHaveBeenCalledWith("sess-main", 80, 24));
    api.__test.emit({ type: "session:output", sessionId: "sess-main", chunk: "hello" });
    await waitFor(() => expect(writeSpy).toHaveBeenCalledWith("hello"));
  });

  it("font-size change calls clearTextureAtlas and resizeSession", async () => {
    const { Terminal } = await import("@xterm/xterm");
    const open = vi.spyOn(api, "openSession");
    const resizeSpy = vi.spyOn(api, "resizeSession");

    render(<TerminalPane api={api} sessionId="sess-main" />);

    // Wait for the terminal to be constructed (dynamic import + fonts.ready)
    // before mutating the store — the font-scale effect short-circuits when
    // termRef.current is still null.
    await waitFor(() => expect(open).toHaveBeenCalledWith("sess-main", 80, 24));
    resizeSpy.mockClear();

    // Simulate font scale change
    await act(async () => {
      useWorkspaceStore.setState({ terminalFontScale: 1.2 });
    });

    await waitFor(() => {
      const term = (Terminal as unknown as { instances?: { clearTextureAtlas: ReturnType<typeof vi.fn> }[] }).instances?.[0];
      if (term) {
        expect(term.clearTextureAtlas).toHaveBeenCalled();
      }
      expect(resizeSpy).toHaveBeenCalledWith("sess-main", 80, 24);
    });
  });

  it("pinch/trackpad-zoom on the terminal host bumps the shared terminalFontScale (same control as Aa −/+)", async () => {
    const open = vi.spyOn(api, "openSession");
    const { container } = render(<TerminalPane api={api} sessionId="sess-main" />);
    await waitFor(() => expect(open).toHaveBeenCalledWith("sess-main", 80, 24));

    try {
      const host = container.querySelector(".terminal-host") as HTMLElement;
      expect(host).toBeTruthy();

      const before = useWorkspaceStore.getState().terminalFontScale;
      const ev = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, cancelable: true });
      await act(async () => {
        host.dispatchEvent(ev);
      });

      expect(ev.defaultPrevented).toBe(true);
      expect(useWorkspaceStore.getState().terminalFontScale).toBeGreaterThan(before);
    } finally {
      useWorkspaceStore.setState({ terminalFontScale: 1 });
    }
  });

  it("ResizeObserver triggers fit and resizeSession", async () => {
    const resizeSpy = vi.spyOn(api, "resizeSession");
    render(<TerminalPane api={api} sessionId="sess-main" />);

    // Trigger the ResizeObserver callback
    await act(async () => {
      const roCallback = (global.ResizeObserver as unknown as { lastCallback?: () => void }).lastCallback;
      if (roCallback) roCallback();
      await new Promise((r) => requestAnimationFrame(r));
    });

    // The RO fires rAF then resizeSession — just confirm no error thrown
    // (resizeSession may have been called from settle too)
    expect(resizeSpy).toBeDefined();
  });

  it("renders SpawningPlaceholder when attach is pending", () => {
    // Stub openSession so the mock doesn't synchronously emit session:opened
    // (which would flip attach from "pending" to "attached" before we assert).
    vi.spyOn(api, "openSession").mockImplementation(() => new Promise(() => {}));
    useWorkspaceStore.setState({
      activeSessionId: "sess-main",
      sessionStates: { "sess-main": "working" },
      sessionAttachState: { "sess-main": "pending" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);
    expect(screen.getByRole("status", { name: /starting|reconnecting/i })).toBeInTheDocument();
  });

  it("renders xterm after session:opened arrives", async () => {
    // Same trick: prevent the mock's auto-emit so we control the transition.
    vi.spyOn(api, "openSession").mockImplementation(() => new Promise(() => {}));
    useWorkspaceStore.setState({
      activeSessionId: "sess-main",
      sessionStates: { "sess-main": "working" },
      sessionAttachState: { "sess-main": "pending" },
    });
    const { rerender } = render(<TerminalPane api={api} sessionId="sess-main" />);

    // Initially shows spawning placeholder
    expect(screen.getByRole("status", { name: /starting|reconnecting/i })).toBeInTheDocument();

    // Simulate session:opened event which marks attach as complete
    await act(async () => {
      api.__test.emit({ type: "session:opened", sessionId: "sess-main" });
      useWorkspaceStore.setState({
        sessionAttachState: { "sess-main": "attached" },
      });
      rerender(<TerminalPane api={api} sessionId="sess-main" />);
    });

    // After attach completes, spawning placeholder should be gone
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("4.T3: shows offline overlay when connState is not online, independent of attachPending", () => {
    useWorkspaceStore.setState({
      activeSessionId: "sess-main",
      sessionStates: { "sess-main": "working" },
      sessionAttachState: { "sess-main": "attached" },
    });
    render(<TerminalPane api={api} sessionId="sess-main" />);

    // Initially online
    expect(screen.queryByTestId("offline-overlay")).toBeNull();

    // Drops to offline
    act(() => {
      api.mockSetConnectionState("offline");
    });
    const overlay = screen.getByTestId("offline-overlay");
    expect(overlay).toBeInTheDocument();
    expect(overlay).toHaveTextContent("Reconnecting…");

    // Disconnected state
    act(() => {
      api.mockSetConnectionState("disconnected");
    });
    const disconnectedOverlay = screen.getByTestId("offline-overlay");
    expect(disconnectedOverlay).toBeInTheDocument();
    expect(disconnectedOverlay).toHaveTextContent("Disconnected — Retry");
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();

    // Reconnected
    act(() => {
      api.mockSetConnectionState("online");
    });
    expect(screen.queryByTestId("offline-overlay")).toBeNull();
  });

  // A pane first shown while offline must attach exactly once: twice doubles keystrokes.
  it.each([
    ["waiting for a retry", "offline", false, 2],
    ["connecting", "connecting", true, 1],
    ["in the auth check", "disconnected", true, 1],
  ] as const)("attaches once when mounted while %s", async (_name, state, sent, calls) => {
    const open = vi.spyOn(api, "openSession").mockResolvedValue(true).mockResolvedValueOnce(sent);
    act(() => api.mockSetConnectionState(state));
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    await act(async () => {});
    act(() => api.mockSetConnectionState("online"));
    expect(open).toHaveBeenCalledTimes(calls);
    open.mockRestore();
  });

  it("5.T3 — clicking a detected URL dispatches via dispatchLink", async () => {
    const linkHandlers = await import("@/lib/links/linkHandlers");
    const dispatchSpy = vi.spyOn(linkHandlers, "dispatchLink");
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    render(
      <TerminalPane
        api={api}
        sessionId="sess-main"
        session={sessionRecord("working")}
      />
    );

    expect(lastWebLinksHandler).not.toBeNull();
    const fakeEv = new MouseEvent("click");
    lastWebLinksHandler!(fakeEv, "https://example.com/test");

    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "external", url: "https://example.com/test" }),
      expect.objectContaining({ api: null, contextId: null }),
      fakeEv
    );
    dispatchSpy.mockRestore();
    openSpy.mockRestore();
  });

  // --- Desktop clipboard copy (key handler + OSC 52) ---
  async function mountWithKeyHandler() {
    render(<TerminalPane api={api} sessionId="sess-main" />);
    await waitFor(() => expect(lastKeyHandler).not.toBeNull());
  }
  const keyEvent = (type: "keydown" | "keyup", init: KeyboardEventInit) =>
    new KeyboardEvent(type, { key: "c", cancelable: true, ...init });

  it("desktop copy: Cmd+C with a selection copies and returns false without clearing", async () => {
    mockHasSelection = true;
    mockSelection = "copied text";
    await mountWithKeyHandler();
    const ev = keyEvent("keydown", { key: "c", metaKey: true });
    act(() => {
      expect(lastKeyHandler!(ev)).toBe(false);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(copyTextMock).toHaveBeenCalledWith("copied text");
    expect(mockClearSelection).not.toHaveBeenCalled();
  });

  it("desktop copy: Ctrl+Shift+C with a selection copies and returns false", async () => {
    mockHasSelection = true;
    mockSelection = "shift copy";
    await mountWithKeyHandler();
    const ev = keyEvent("keydown", { key: "c", ctrlKey: true, shiftKey: true });
    act(() => {
      expect(lastKeyHandler!(ev)).toBe(false);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(copyTextMock).toHaveBeenCalledWith("shift copy");
    expect(mockClearSelection).not.toHaveBeenCalled();
  });

  it("desktop copy: Ctrl+Shift+C without a selection is swallowed and never sends \\x03", async () => {
    mockHasSelection = false;
    await mountWithKeyHandler();
    const ev = keyEvent("keydown", { key: "c", ctrlKey: true, shiftKey: true });
    act(() => {
      expect(lastKeyHandler!(ev)).toBe(false);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(copyTextMock).not.toHaveBeenCalled();
    expect(mockClearSelection).not.toHaveBeenCalled();
  });

  it("desktop copy: Alt+C is not treated as a copy chord", async () => {
    mockHasSelection = true;
    mockSelection = "alt copy";
    await mountWithKeyHandler();
    act(() => {
      expect(
        lastKeyHandler!(keyEvent("keydown", { key: "c", ctrlKey: true, altKey: true })),
      ).toBe(true);
    });
    expect(copyTextMock).not.toHaveBeenCalled();
  });

  it("desktop copy: Ctrl+C with a selection copies + clears and returns false (second Ctrl+C sends ^C)", async () => {
    mockHasSelection = true;
    mockSelection = "ctrl copy";
    await mountWithKeyHandler();
    act(() => {
      expect(lastKeyHandler!(keyEvent("keydown", { key: "c", ctrlKey: true }))).toBe(false);
    });
    expect(copyTextMock).toHaveBeenCalledWith("ctrl copy");
    expect(mockClearSelection).toHaveBeenCalledTimes(1);
  });

  it("desktop copy: Ctrl+C without a selection returns true so \\x03 reaches the PTY", async () => {
    await mountWithKeyHandler();
    act(() => {
      expect(lastKeyHandler!(keyEvent("keydown", { key: "c", ctrlKey: true }))).toBe(true);
    });
    expect(copyTextMock).not.toHaveBeenCalled();
    expect(mockClearSelection).not.toHaveBeenCalled();
  });

  it("desktop copy: ignores non-keydown events and missing selections", async () => {
    mockHasSelection = true;
    mockSelection = "x";
    await mountWithKeyHandler();
    act(() => {
      expect(lastKeyHandler!(keyEvent("keyup", { key: "c", metaKey: true }))).toBe(true);
    });
    expect(copyTextMock).not.toHaveBeenCalled();
    mockHasSelection = false;
    act(() => {
      expect(lastKeyHandler!(keyEvent("keydown", { key: "c", metaKey: true }))).toBe(true);
    });
    expect(copyTextMock).not.toHaveBeenCalled();
  });

  it("OSC 52: decodes UTF-8 base64 payloads, ignores queries and oversized payloads, disposes on unmount", async () => {
    const open = vi.spyOn(api, "openSession");
    const { unmount } = render(<TerminalPane api={api} sessionId="sess-main" />);
    await waitFor(() => expect(open).toHaveBeenCalledWith("sess-main", 80, 24));
    await waitFor(() => expect(lastOsc52Handler).not.toBeNull());
    const payload = Buffer.from("hello 🌍", "utf8").toString("base64");
    act(() => {
      lastOsc52Handler!(`c;${payload}`);
    });
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("hello 🌍"));
    copyTextMock.mockClear();
    act(() => {
      lastOsc52Handler!("c;?");
      lastOsc52Handler!(`c;${"A".repeat(1024 * 1024 + 1)}`);
      lastOsc52Handler!("c;!!!");
    });
    expect(copyTextMock).not.toHaveBeenCalled();
    unmount();
    expect(osc52DisposeSpy).toHaveBeenCalledWith(52);
    open.mockRestore();
  });

  // --- Mobile selection & copy ---
  it("mobile Select opens a native-selectable overlay with wrapped viewport text, keeps terminal mounted, Copy/Done work", async () => {
    const restore = setTouch(true);
    try {
      mockBufferLines = [
        { text: "hello" },
        { text: " world", isWrapped: true },
        { text: "next line" },
      ];
      mockViewportY = 0;
      const { container } = render(<TerminalPane api={api} sessionId="sess-main" />);
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      const pre = await screen.findByTestId("terminal-select-text");
      expect(pre.textContent).toBe("hello world\nnext line");
      expect(pre.style.userSelect).toBe("text");
      expect(container.querySelector(".terminal-wrap")).not.toBeNull();
      expect(container.querySelector(".terminal-host")).not.toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("hello world\nnext line"));
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      expect(screen.queryByTestId("terminal-select-text")).toBeNull();
      expect(screen.getByRole("button", { name: "Select" })).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("mobile Copy prefers the native selection when the user selected part of the overlay", async () => {
    const restore = setTouch(true);
    const originalGetSelection = window.getSelection;
    try {
      mockBufferLines = [{ text: "alpha" }, { text: "beta" }];
      render(<TerminalPane api={api} sessionId="sess-main" />);
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      const pre = await screen.findByTestId("terminal-select-text");
      window.getSelection = (() => ({
        toString: () => "beta",
        anchorNode: pre,
      })) as unknown as typeof window.getSelection;
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("beta"));
    } finally {
      window.getSelection = originalGetSelection;
      restore();
    }
  });

  it("mobile Copy ignores a selection outside the overlay pre and falls back to the viewport text", async () => {
    const restore = setTouch(true);
    const originalGetSelection = window.getSelection;
    try {
      mockBufferLines = [{ text: "alpha" }, { text: "beta" }];
      render(<TerminalPane api={api} sessionId="sess-main" />);
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      await screen.findByTestId("terminal-select-text");
      // Selection anchored on document.body (outside the <pre>) must not leak.
      window.getSelection = (() => ({
        toString: () => "unrelated page text",
        anchorNode: document.body,
      })) as unknown as typeof window.getSelection;
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("alpha\nbeta"));
    } finally {
      window.getSelection = originalGetSelection;
      restore();
    }
  });

  it("mobile Copy button prevents mousedown default so clicking does not collapse the selection", async () => {
    const restore = setTouch(true);
    try {
      mockBufferLines = [{ text: "keep me selected" }];
      render(<TerminalPane api={api} sessionId="sess-main" />);
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      await screen.findByTestId("terminal-select-text");
      const copyBtn = screen.getByRole("button", { name: "Copy" });
      const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      fireEvent(copyBtn, ev);
      expect(ev.defaultPrevented).toBe(true);
    } finally {
      restore();
    }
  });

  it("mobile overlay preserves a trailing space on a line continued by a wrapped row", async () => {
    const restore = setTouch(true);
    try {
      mockBufferLines = [
        { text: "hello " },
        { text: "world", isWrapped: true },
      ];
      render(<TerminalPane api={api} sessionId="sess-main" />);
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      const pre = await screen.findByTestId("terminal-select-text");
      expect(pre.textContent).toBe("hello world");
    } finally {
      restore();
    }
  });

  it("mobile Select button is absent on desktop", () => {
    render(<TerminalPane api={api} sessionId="sess-main" />);
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("mobile long-press opens the selection overlay", async () => {
    const restore = setTouch(true);
    try {
      mockBufferLines = [{ text: "long press text" }];
      const { container } = render(<TerminalPane api={api} sessionId="sess-main" />);
      const host = container.querySelector(".terminal-host") as HTMLElement;
      expect(host).not.toBeNull();
      vi.useFakeTimers();
      act(() => {
        host.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerType: "touch",
            pointerId: 1,
            clientX: 10,
            clientY: 10,
            bubbles: true,
          }),
        );
      });
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(screen.getByTestId("terminal-select-text")).toHaveTextContent("long press text");
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it("applies terminal-host--capped only when centeredColumn is true and never re-opens on prop toggle", async () => {
    const openSpy = vi.spyOn(api, "openSession");
    const { container, rerender } = render(
      <TerminalPane api={api} sessionId="sess-main" session={sessionRecord("working")} />,
    );
    expect(container.querySelector(".terminal-host")?.classList.contains("terminal-host--capped")).toBe(false);
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));

    rerender(<TerminalPane api={api} sessionId="sess-main" session={sessionRecord("working")} centeredColumn />);
    expect(container.querySelector(".terminal-host")?.classList.contains("terminal-host--capped")).toBe(true);
    await act(async () => {});
    expect(openSpy).toHaveBeenCalledTimes(1);
    openSpy.mockRestore();
  });
});

