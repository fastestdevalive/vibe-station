import { describe, expect, it, vi, afterEach } from "vitest";
import { supportsStandaloneVoice } from "./voiceSupport";

describe("supportsStandaloneVoice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns false without Worker or OPFS", () => {
    vi.stubGlobal("Worker", undefined);
    expect(supportsStandaloneVoice()).toBe(false);
  });

  it("returns false without navigator.storage.getDirectory", () => {
    vi.stubGlobal("Worker", class {});
    vi.stubGlobal("navigator", {});
    expect(supportsStandaloneVoice()).toBe(false);
  });

  it("returns true with Worker and OPFS", () => {
    vi.stubGlobal("Worker", class {});
    vi.stubGlobal("navigator", { storage: { getDirectory: vi.fn() } });
    expect(supportsStandaloneVoice()).toBe(true);
  });
});
