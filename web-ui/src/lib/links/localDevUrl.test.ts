import { describe, it, expect, vi, afterEach } from "vitest";
import { openLocalDevUrl } from "./localDevUrl";
import { subscribeLinkNotice } from "./linkNotice";
import { useWorkspaceStore } from "@/hooks/useStore";

const REWRITTEN = (host: string) => `Opened on ${host} — the dev server must listen on all interfaces`;
const TUNNEL = "localhost refers to the vibe-station machine; it may not be reachable from this device";

describe("openLocalDevUrl", () => {
  const originalLocation = window.location;
  afterEach(() => {
    Object.defineProperty(window, "location", { value: originalLocation, writable: true, configurable: true });
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  /** Open `url` from a page served on `pageHost`; returns what was opened and the notices shown. */
  function openFrom(pageHost: string, url: string) {
    Object.defineProperty(window, "location", { value: { ...originalLocation, hostname: pageHost }, writable: true, configurable: true });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const notices: string[] = [];
    const unsub = subscribeLinkNotice((m) => notices.push(m));
    openLocalDevUrl(url);
    unsub();
    return { opened: open.mock.calls[0]?.[0], notices };
  }

  it.each([
    // page host, link, opened URL, notice
    ["localhost", "http://localhost:3000/x", "http://localhost:3000/x", null],
    ["100.101.1.1", "http://localhost:3000/x", "http://100.101.1.1:3000/x", REWRITTEN("100.101.1.1")],
    ["box.tail1234.ts.net", "http://localhost:3000/x", "http://box.tail1234.ts.net:3000/x", REWRITTEN("box.tail1234.ts.net")],
    ["abc.trycloudflare.com", "http://localhost:3000/x", "http://localhost:3000/x", TUNNEL],
    ["100.101.1.1", "http://192.168.1.5:3000", "http://192.168.1.5:3000", null], // a non-loopback link is never rewritten
  ])("page on %s opening %s -> %s", (pageHost, url, opened, notice) => {
    expect(openFrom(pageHost, url)).toEqual({ opened, notices: notice ? [notice] : [] });
  });

  it("external (⌘/Ctrl+click) leaves the app even with a workspace to show the page in", () => {
    const before = useWorkspaceStore.getState();
    const inApp = vi.fn();
    useWorkspaceStore.setState({ activeWorktreeId: "w-1", openBrowserUrl: inApp });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    openLocalDevUrl("http://localhost:3000/x");
    openLocalDevUrl("http://localhost:3000/x", { external: true });
    useWorkspaceStore.setState({ activeWorktreeId: before.activeWorktreeId, openBrowserUrl: before.openBrowserUrl });
    expect(inApp).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("Tauri: unchanged, no notice", () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke };
    expect(openFrom("100.101.1.1", "http://localhost:3000/x").notices).toEqual([]);
    expect(invoke).toHaveBeenCalledWith("open_external", { url: "http://localhost:3000/x" });
  });
});
