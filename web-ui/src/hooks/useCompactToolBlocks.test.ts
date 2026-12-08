import { renderHook, act, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi, type MockApi } from "@/api/mock";
import { __resetCompactToolBlocksForTests, useCompactToolBlocks } from "./useCompactToolBlocks";

let testApi: MockApi;

vi.mock("@/api", () => ({
  get api() {
    return testApi;
  },
  createMockApi,
}));

beforeEach(() => {
  __resetCompactToolBlocksForTests();
  testApi = createMockApi();
});

describe("useCompactToolBlocks", () => {
  it("defaults to false before server resolves", () => {
    const { result } = renderHook(() => useCompactToolBlocks());
    expect(result.current[0]).toBe(false);
  });

  it("seeds from getSettings", async () => {
    testApi.__test.setSettings({ compactToolBlocks: true });
    const { result } = renderHook(() => useCompactToolBlocks());

    await waitFor(() => {
      expect(result.current[0]).toBe(true);
    });
  });

  it("follows settings:updated WS event across mounted consumers", async () => {
    const { result: hook1 } = renderHook(() => useCompactToolBlocks());
    const { result: hook2 } = renderHook(() => useCompactToolBlocks());

    await waitFor(() => {
      expect(hook1.current[0]).toBe(false);
      expect(hook2.current[0]).toBe(false);
    });

    act(() => {
      testApi.__test.emit({
        type: "settings:updated",
        compactToolBlocks: true,
      });
    });

    expect(hook1.current[0]).toBe(true);
    expect(hook2.current[0]).toBe(true);
  });

  it("optimistic set + PATCH", async () => {
    const patchSpy = vi.spyOn(testApi, "updateSettings");
    const { result } = renderHook(() => useCompactToolBlocks());

    act(() => {
      result.current[1](true);
    });

    expect(result.current[0]).toBe(true);
    expect(patchSpy).toHaveBeenCalledWith({ compactToolBlocks: true });
  });

  it("reverts when updateSettings rejects", async () => {
    vi.spyOn(testApi, "updateSettings").mockRejectedValue(new Error("Network failure"));
    const { result } = renderHook(() => useCompactToolBlocks());

    expect(result.current[0]).toBe(false);

    act(() => {
      result.current[1](true);
    });

    expect(result.current[0]).toBe(true);

    await waitFor(() => {
      expect(result.current[0]).toBe(false);
    });
  });
});