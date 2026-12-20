import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { createMockApi, type MockApi } from "@/api/mock";
import { usePermissionsStore } from "@/store/permissionsStore";
import { useGlobalPermissionDefault } from "./useGlobalPermissionDefault";

describe("useGlobalPermissionDefault", () => {
  let api: MockApi;
  beforeEach(() => {
    api = createMockApi() as MockApi;
    usePermissionsStore.getState().setGlobalDefault("auto_approve");
  });

  it("defaults to auto_approve once settings load", async () => {
    vi.spyOn(api, "getSettings").mockResolvedValue({} as never);
    const { result } = renderHook(() => useGlobalPermissionDefault(api));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.level).toBe("auto_approve");
  });

  it("follows the store when the default changes elsewhere (settings:updated)", async () => {
    vi.spyOn(api, "getSettings").mockResolvedValue({} as never);
    const { result } = renderHook(() => useGlobalPermissionDefault(api));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => usePermissionsStore.getState().setGlobalDefault("ask"));
    expect(result.current.level).toBe("ask");
  });

  it("save updates level and the store", async () => {
    vi.spyOn(api, "getSettings").mockResolvedValue({} as never);
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    const { result } = renderHook(() => useGlobalPermissionDefault(api));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.setLevel("ask");
    });
    expect(update).toHaveBeenCalledWith({ permissions: { default: "ask" } });
    expect(result.current.level).toBe("ask");
    expect(usePermissionsStore.getState().globalDefault).toBe("ask");
  });

  it("failure reverts level and store and sets error", async () => {
    vi.spyOn(api, "getSettings").mockResolvedValue({} as never);
    vi.spyOn(api, "updateSettings").mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useGlobalPermissionDefault(api));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.setLevel("ask");
    });
    expect(result.current.level).toBe("auto_approve");
    expect(usePermissionsStore.getState().globalDefault).toBe("auto_approve");
    expect(result.current.error).toBe("boom");
  });

  it("ignores a change while saving", async () => {
    vi.spyOn(api, "getSettings").mockResolvedValue({} as never);
    let resolve!: (v: never) => void;
    const update = vi
      .spyOn(api, "updateSettings")
      .mockImplementation(() => new Promise((r) => (resolve = r as never)));
    const { result } = renderHook(() => useGlobalPermissionDefault(api));
    await waitFor(() => expect(result.current.loading).toBe(false));
    let first!: Promise<void>;
    act(() => {
      first = result.current.setLevel("ask");
    });
    await act(async () => {
      await result.current.setLevel("auto_approve");
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(result.current.level).toBe("ask");
    await act(async () => {
      resolve({} as never);
      await first;
    });
  });
});
