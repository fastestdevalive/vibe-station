import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { openExternal } from "./openExternal";
import { subscribeLinkNotice } from "./linkNotice";

describe("openExternal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it("calls open_external in Tauri if available", async () => {
    const invokeSpy = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: invokeSpy,
    };
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    openExternal("https://example.com");

    expect(invokeSpy).toHaveBeenCalledWith("open_external", { url: "https://example.com" });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("emits notice (and does not retry via the shell plugin) if open_external fails", async () => {
    const notices: string[] = [];
    const unsub = subscribeLinkNotice((msg) => notices.push(msg));

    const invokeSpy = vi.fn().mockRejectedValue(new Error("shell open failed"));
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: invokeSpy,
    };
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    openExternal("https://example.com");

    await new Promise((r) => setTimeout(r, 10));

    expect(invokeSpy).toHaveBeenCalledTimes(1);
    expect(notices).toEqual(["Could not open link"]);
    expect(openSpy).not.toHaveBeenCalled();
    unsub();
  });

  it("calls window.open in non-Tauri mode", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    openExternal("https://example.com");

    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com",
      "_blank",
      "noopener,noreferrer"
    );
  });
});
