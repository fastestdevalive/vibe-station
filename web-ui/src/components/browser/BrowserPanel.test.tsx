import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { DEFAULT_WORKTREE_LAYOUT, useWorkspaceStore } from "@/hooks/useStore";
import { StrictMode } from "react";
import { openLocalDevUrl } from "@/lib/links/localDevUrl";
import { BrowserPanel } from "./BrowserPanel";
import { PAGE_FRAME_SANDBOX } from "./PageFrame";

const DOC = "doc-1";

function frameEl(container: HTMLElement): HTMLIFrameElement {
  const frame = container.querySelector<HTMLIFrameElement>("iframe[data-page-frame]");
  if (!frame) throw new Error("no page frame");
  return frame;
}

function emitFrame(container: HTMLElement, data: unknown, docId = DOC) {
  const frame = frameEl(container);
  const src = frame.getAttribute("src") ?? "";
  const origin = new URL(src).origin;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { ...(data as Record<string, unknown>), docId },
        origin,
        source: frame.contentWindow as MessageEventSource | null,
      }),
    );
  });
}

async function openUrl(container: HTMLElement, url = "http://localhost:3000/") {
  const input = screen.getByLabelText("Browser URL");
  fireEvent.change(input, { target: { value: url } });
  const form = input.closest("form");
  if (!form) throw new Error("no URL form");
  await act(async () => {
    fireEvent.submit(form);
  });
  await waitFor(() => expect(container.querySelector("iframe[data-page-frame]")).not.toBeNull());
  return frameEl(container);
}

beforeEach(() => {
  useWorkspaceStore.setState({
    activeWorktreeId: "wt-1",
    activeDirectContextId: null,
    browserByContext: {},
    layoutByWorktree: { "wt-1": { ...DEFAULT_WORKTREE_LAYOUT, toolPanelVisible: true, toolPanelTab: "files" } },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BrowserPanel", () => {
  it("shows the toolbar and an empty state until a URL is entered", () => {
    render(<BrowserPanel api={createMockApi()} worktreeId="wt-1" />);
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reload" })).toBeDisabled();
    expect(screen.getByText(/Enter a localhost URL/)).toBeInTheDocument();
    expect(document.querySelector("iframe[data-page-frame]")).toBeNull();
  });

  it("navigates a localhost URL through createBrowserTarget and renders the sandboxed frame", async () => {
    const api = createMockApi();
    const create = vi.spyOn(api, "createBrowserTarget");
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    const frame = await openUrl(container, "http://localhost:3000/app");
    expect(create).toHaveBeenCalledWith({
      kind: "dev",
      scopeKind: "worktree",
      scopeId: "wt-1",
      url: "http://localhost:3000/app",
      clientHost: "localhost",
    });
    expect(frame.getAttribute("sandbox")).toBe(PAGE_FRAME_SANDBOX);
    expect(frame.getAttribute("src")).toMatch(/^http:\/\/localhost:\d+\//);
    expect(screen.getByLabelText("Browser URL")).toHaveValue("http://localhost:3000/app");
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
    // Stop until the page's bridge is up.
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    emitFrame(container, { type: "vst:ready" });
    expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled();
  });

  it("says only localhost opens here for a typed external address, and offers the system browser", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const api = createMockApi();
    const create = vi.spyOn(api, "createBrowserTarget");
    render(<BrowserPanel api={api} worktreeId="wt-1" />);
    const input = screen.getByLabelText("Browser URL");
    fireEvent.change(input, { target: { value: "https://example.com" } });
    fireEvent.submit(input.closest("form")!);
    expect(screen.getByRole("alert")).toHaveTextContent("Only localhost opens here");
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open in system browser" }));
    expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener,noreferrer");
    expect(create).not.toHaveBeenCalled();
  });

  it("supports Back / Forward / Reload through the history stack", async () => {
    const api = createMockApi();
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    const first = await openUrl(container, "http://localhost:3000/one");
    const firstSrc = first.getAttribute("src");
    const second = await openUrl(container, "http://localhost:3001/two");
    const secondSrc = second.getAttribute("src");
    expect(secondSrc).not.toBe(firstSrc);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(frameEl(container).getAttribute("src")).toBe(firstSrc));
    expect(screen.getByLabelText("Browser URL")).toHaveValue("http://localhost:3000/one");
    expect(screen.getByRole("button", { name: "Forward" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    await waitFor(() => expect(frameEl(container).getAttribute("src")).toBe(secondSrc));
    expect(screen.getByLabelText("Browser URL")).toHaveValue("http://localhost:3001/two");

    emitFrame(container, { type: "vst:ready" });
    const loaded = frameEl(container);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(frameEl(container)).not.toBe(loaded));
  });

  it("carries a pending wait to the next page and fails other pending commands", async () => {
    const api = createMockApi();
    const result = vi.spyOn(api, "reportBrowserCommandResult");
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container);
    emitFrame(container, { type: "vst:ready" });
    const post = vi.spyOn(frameEl(container).contentWindow!, "postMessage");
    const targetId = (await api.listBrowserTargets()).targets[0]!.targetId;
    const run = (requestId: string, command: { type: "wait"; text: string } | { type: "click"; refId: string }) =>
      act(() => {
        api.__test.emit({ type: "browser:command", requestId, targetId, command, args: {} });
      });
    run("w1", { type: "wait", text: "Done" });
    run("c1", { type: "click", refId: "e1" });
    post.mockClear();

    emitFrame(container, { type: "vst:boot", kind: "push", pathname: "/next", path: "/next" }, "doc-2");
    expect(result).toHaveBeenCalledWith({
      requestId: "c1",
      ok: false,
      error: "The page changed before the command finished. Run snapshot again.",
    });
    emitFrame(container, { type: "vst:ready", pathname: "/next" }, "doc-2");
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: "vst:cmd", requestId: "w1", docId: "doc-2" }),
      expect.any(String),
    );
    expect(result).toHaveBeenCalledTimes(1);
  });

  it("never deletes dev targets, so reopening keeps the same listener", async () => {
    const api = createMockApi();
    const del = vi.spyOn(api, "deleteBrowserTarget");
    const { container, unmount } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container, "http://localhost:3000/one");
    await openUrl(container, "http://localhost:3001/two");
    unmount();
    expect(del).not.toHaveBeenCalled();
  });

  it("relays WS browser:command to the bridge and posts the matching vst:cmd-result to the daemon", async () => {
    const api = createMockApi();
    const report = vi.spyOn(api, "reportBrowserCommandResult");
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container);
    emitFrame(container, { type: "vst:ready" });
    const frame = frameEl(container);
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const targets = await api.listBrowserTargets();
    const targetId = targets.targets[0]!.targetId;

    act(() => {
      api.__test.emit({
        type: "browser:command",
        requestId: "req-1",
        targetId,
        command: { type: "snapshot", selector: "#main" },
        args: {},
      });
    });
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "vst:cmd",
        docId: DOC,
        requestId: "req-1",
        command: { type: "snapshot", selector: "#main" },
      }),
      new URL(frame.getAttribute("src")!).origin,
    );

    emitFrame(container, {
      type: "vst:cmd-result",
      requestId: "req-1",
      ok: true,
      data: { snapshot: "[e1] <button>Save</button>", url: "http://localhost:3000/" },
    });
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-1",
          ok: true,
          data: expect.objectContaining({ snapshot: "[e1] <button>Save</button>" }),
        }),
      ),
    );
  });

  it("holds a command that arrives before the page boots, and fails it when the page does not load", async () => {
    const api = createMockApi();
    const report = vi.spyOn(api, "reportBrowserCommandResult");
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container);
    const targetId = (await api.listBrowserTargets()).targets[0]!.targetId;
    const snapshot = (requestId: string, id = targetId) =>
      act(() => {
        api.__test.emit({ type: "browser:command", requestId, targetId: id, command: { type: "snapshot" }, args: {} });
      });
    const post = vi.spyOn(frameEl(container).contentWindow!, "postMessage");
    snapshot("early");
    expect(report).not.toHaveBeenCalled();
    emitFrame(container, { type: "vst:boot", kind: "push", pathname: "/", path: "/" });
    emitFrame(container, { type: "vst:ready", pathname: "/" });
    expect(post.mock.calls.filter(([m]) => (m as { requestId?: string }).requestId === "early")).toHaveLength(1);
    emitFrame(container, { type: "vst:cmd-result", requestId: "early", ok: true, data: { snapshot: "ok" } });
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ requestId: "early", ok: true })),
    );

    const first = frameEl(container);
    await openUrl(container, "http://localhost:3001/");
    await waitFor(() => expect(frameEl(container)).not.toBe(first));
    const next = (await api.listBrowserTargets()).targets.find((t) => t.targetId !== targetId)!.targetId;
    snapshot("lost", next);
    expect(report).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: "lost" }));
    fireEvent.error(frameEl(container));
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith({ requestId: "lost", ok: false, error: "The page did not load" }),
    );
  });

  it("marks the page current again when another path on its port is opened, not on Reload", async () => {
    const api = createMockApi();
    const focus = vi.spyOn(api, "browserPaneFocus");
    const marks = () => focus.mock.calls.filter((c) => c[3] === true).length;
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container, "http://localhost:3000/one");
    await waitFor(() => expect(marks()).toBeGreaterThan(0));
    let before = marks();
    const first = frameEl(container);
    await openUrl(container, "http://localhost:3000/two");
    await waitFor(() => expect(frameEl(container)).not.toBe(first));
    await waitFor(() => expect(marks()).toBeGreaterThan(before));

    emitFrame(container, { type: "vst:ready" }, "doc-2");
    before = marks();
    const second = frameEl(container);
    // Pressing the toolbar also marks focus, so click without pointer or focus events.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(frameEl(container)).not.toBe(second));
    expect(marks()).toBe(before);
  });

  it("opens a page's new window only on a gesture, one per burst, and reuses the preview when unverifiable", async () => {
    const { container } = render(<BrowserPanel api={createMockApi()} worktreeId="wt-1" />);
    await openUrl(container);
    emitFrame(container, { type: "vst:ready" });
    const openUrlSpy = vi.fn();
    const original = useWorkspaceStore.getState().openBrowserUrl;
    useWorkspaceStore.setState({ openBrowserUrl: openUrlSpy });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const activation = { isActive: false };
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });
    const ask = (url: string) => emitFrame(container, { type: "vst:open", url });

    frameEl(container).focus();
    ask("http://localhost:3000/no-gesture");
    activation.isActive = true;
    screen.getByLabelText("Browser URL").focus();
    ask("http://localhost:3000/typing-elsewhere");
    frameEl(container).focus();
    for (const url of ["http://example.com/", "http://localhost:3000/a", "http://localhost:3000/b"]) ask(url);

    // A webview that cannot report gestures.
    Reflect.deleteProperty(navigator, "userActivation");
    now += 2_000;
    ask("http://localhost:3000/c");

    useWorkspaceStore.setState({ openBrowserUrl: original });
    expect(openUrlSpy.mock.calls).toEqual([
      ["http://localhost:3000/a", "wt-1", "new-tab"],
      ["http://localhost:3000/c", "wt-1", "link"],
    ]);
  });

  it("goes back to the page still in the frame when the next one fails to load", async () => {
    const api = createMockApi();
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container, "http://localhost:3000/one");
    emitFrame(container, { type: "vst:ready" });
    vi.spyOn(api, "createBrowserTarget").mockRejectedValueOnce(new Error("no server"));
    const input = screen.getByLabelText("Browser URL");
    fireEvent.change(input, { target: { value: "http://localhost:3001/two" } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("no server");
    expect(input).toHaveValue("http://localhost:3000/one");
    expect(useWorkspaceStore.getState().browserByContext["wt-1"]?.entries).toHaveLength(1);
  });

  it("registers BrowserPaneFocus for the active target and clears it on unmount", async () => {
    const api = createMockApi();
    const focus = vi.spyOn(api, "browserPaneFocus");
    const { container, unmount } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container);
    const targetId = (await api.listBrowserTargets()).targets[0]!.targetId;
    await waitFor(() =>
      expect(focus).toHaveBeenCalledWith(targetId, "worktree", "wt-1", true),
    );
    unmount();
    expect(focus).toHaveBeenCalledWith(targetId, "worktree", "wt-1", false);
  });

  it("shows the external redirect banner when the frame reports unreachable", async () => {
    const api = createMockApi();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container, "http://localhost:3000/app");
    fireEvent.error(frameEl(container));
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(/Open in system browser/);
    fireEvent.click(screen.getByRole("button", { name: "Open in system browser" }));
    expect(open).toHaveBeenCalledWith("http://localhost:3000/app", "_blank", "noopener,noreferrer");
  });

  it("shows a URL opened while the panel was closed, also under StrictMode", async () => {
    const api = createMockApi();
    act(() => {
      useWorkspaceStore.getState().openBrowserUrl("localhost:4321/queued?q=1#top", "wt-1");
    });
    const { container } = render(
      <StrictMode>
        <BrowserPanel api={api} worktreeId="wt-1" />
      </StrictMode>,
    );
    await waitFor(() => expect(container.querySelector("iframe[data-page-frame]")).not.toBeNull());
    expect(frameEl(container).getAttribute("src")).toMatch(/\/queued\?q=1#top$/);
    expect(screen.getByLabelText("Browser URL")).toHaveValue("http://localhost:4321/queued?q=1#top");
  });

  it("follows in-page navigation and runs back itself through the page's history", async () => {
    const api = createMockApi();
    const report = vi.spyOn(api, "reportBrowserCommandResult");
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    await openUrl(container, "http://localhost:3000/a");
    emitFrame(container, { type: "vst:ready", pathname: "/a", path: "/a" });
    emitFrame(container, { type: "vst:nav", pathname: "/b", path: "/b?x=1", kind: "push" });
    expect(screen.getByLabelText("Browser URL")).toHaveValue("http://localhost:3000/b?x=1");
    const post = vi.spyOn(frameEl(container).contentWindow!, "postMessage");
    const targetId = (await api.listBrowserTargets()).targets[0]!.targetId;
    act(() => {
      api.__test.emit({ type: "browser:command", requestId: "back-1", targetId, command: { type: "back" }, args: {} });
    });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "vst:history", dir: "back" }), expect.any(String));
    emitFrame(container, { type: "vst:nav", pathname: "/a", path: "/a", kind: "pop" });
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith({ requestId: "back-1", ok: true, data: { url: "http://localhost:3000/a" } }),
    );
    expect(screen.getByRole("button", { name: "Forward" })).toBeEnabled();
  });

  it("loads bootstrapUrl on a non-loopback client host and passes clientHost (R1F-08)", async () => {
    const realLocation = window.location;
    Object.defineProperty(window, "location", {
      value: { ...realLocation, protocol: "http:", hostname: "192.168.1.20" },
      configurable: true,
      writable: true,
    });
    try {
      const api = createMockApi();
      const create = vi.spyOn(api, "createBrowserTarget").mockResolvedValue({
        targetId: "t-lan",
        kind: "dev",
        scopeKind: "worktree",
        scopeId: "wt-1",
        port: 17421,
        token: "tok",
        url: "http://192.168.1.20:17421/",
        bootstrapUrl: "http://192.168.1.20:17421/__vst_auth?token=tok&next=%2F",
        pathPrefix: "",
        blockedAssets: 0,
    blockedOutside: 0,
        allowProject: false,
      });
      const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
      const frame = await openUrl(container, "http://localhost:3000/app");
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ clientHost: "192.168.1.20" }));
      expect(frame.getAttribute("src")).toBe("http://192.168.1.20:17421/__vst_auth?token=tok&next=%2F");
    } finally {
      Object.defineProperty(window, "location", { value: realLocation, configurable: true, writable: true });
    }
  });

  it("takes the cookie on a loopback page too: the daemon may not see a loopback peer (Docker)", async () => {
    const api = createMockApi();
    vi.spyOn(api, "createBrowserTarget").mockResolvedValue({
      targetId: "t-local",
      kind: "dev",
      scopeKind: "worktree",
      scopeId: "wt-1",
      port: 17421,
      token: "tok",
      url: "http://localhost:17421/",
      bootstrapUrl: "http://localhost:17421/__vst_auth?token=tok&next=%2F",
      pathPrefix: "",
      blockedAssets: 0,
    blockedOutside: 0,
      allowProject: false,
    });
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    const frame = await openUrl(container, "http://localhost:3000/app");
    expect(frame.getAttribute("src")).toBe("http://localhost:17421/__vst_auth?token=tok&next=%2F");
  });

  it("loads info.url in the desktop app, whose webview would not send the cookie (R1F-08)", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const api = createMockApi();
    vi.spyOn(api, "createBrowserTarget").mockResolvedValue({
      targetId: "t-local",
      kind: "dev",
      scopeKind: "worktree",
      scopeId: "wt-1",
      port: 17421,
      token: "tok",
      url: "http://127.0.0.1:17421/",
      bootstrapUrl: "http://127.0.0.1:17421/__vst_auth?token=tok&next=%2F",
      pathPrefix: "",
      blockedAssets: 0,
    blockedOutside: 0,
      allowProject: false,
    });
    const { container } = render(<BrowserPanel api={api} worktreeId="wt-1" />);
    const frame = await openUrl(container, "http://localhost:3000/app");
    expect(frame.getAttribute("src")).toBe("http://127.0.0.1:17421/");
    vi.unstubAllGlobals();
  });
});

describe("localDevUrl routing", () => {
  it("routes a localhost link to the Browser tab on desktop when a context is active", () => {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true, writable: true });
    Object.defineProperty(window, "location", {
      value: { ...window.location, hostname: "localhost" },
      configurable: true,
      writable: true,
    });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    openLocalDevUrl("http://localhost:3000/x");
    const s = useWorkspaceStore.getState();
    expect(s.layoutByWorktree["wt-1"]?.toolPanelTab).toBe("browser");
    expect(s.layoutByWorktree["wt-1"]?.toolPanelVisible).toBe(true);
    expect(s.browserByContext["wt-1"]?.entries.at(-1)?.url).toBe("http://localhost:3000/x");
    expect(open).not.toHaveBeenCalled();
  });

  it("shows the Browser panel for a localhost link on phones too", () => {
    Object.defineProperty(window, "innerWidth", { value: 500, configurable: true, writable: true });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    openLocalDevUrl("http://localhost:3000/x");
    expect(useWorkspaceStore.getState().browserByContext["wt-1"]?.entries.at(-1)?.url).toBe("http://localhost:3000/x");
    expect(open).not.toHaveBeenCalled();
  });
});
