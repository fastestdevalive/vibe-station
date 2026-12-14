import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { SubmoduleInfo } from "@/api/types";
import { resetVcsCache, useVcsCacheStore, vcsKey } from "./vcsCacheStore";
import { FOCUS_THROTTLE_MS, useSubmodules } from "./useSubmodules";

const sm = (path: string): SubmoduleInfo => ({
  path,
  sha: "b".repeat(40),
  shortSha: "bbbbbbb",
  branch: null,
  subject: null,
  status: "clean",
});
const api = (listSubmodules: unknown) => ({ listSubmodules }) as unknown as ApiInstance;

describe("useSubmodules", () => {
  beforeEach(() => resetVcsCache());

  it("loads the list", async () => {
    const fn = vi.fn().mockResolvedValue([sm("a")]);
    const a = api(fn);
    const { result } = renderHook(() => useSubmodules(a, "wt1"));
    expect(result.current.status).toBe("loading");
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.list.map((s) => s.path)).toEqual(["a"]);
    expect(fn).toHaveBeenCalledWith("wt1", "worktree", "base");
  });

  it("surfaces an error (not swallowed) and refresh recovers", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue([sm("a")]);
    const a = api(fn);
    const { result } = renderHook(() => useSubmodules(a, "wt1"));
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.error).toBe("boom");
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.error).toBeNull();
    expect(result.current.list).toHaveLength(1);
  });

  it("refetches when the commit cache goes stale, keeping the last list meanwhile", async () => {
    useVcsCacheStore.getState().replace(vcsKey("worktree", "wt1"), [], 50, 0);
    let resolveSecond!: (v: SubmoduleInfo[]) => void;
    const fn = vi
      .fn()
      .mockResolvedValueOnce([sm("a")])
      .mockReturnValueOnce(new Promise<SubmoduleInfo[]>((r) => (resolveSecond = r)));
    const a = api(fn);
    const { result } = renderHook(() => useSubmodules(a, "wt1"));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => useVcsCacheStore.getState().markAllStale());
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
    expect(result.current.list.map((s) => s.path)).toEqual(["a"]);
    await act(async () => resolveSecond([sm("a"), sm("b")]));
    expect(result.current.list).toHaveLength(2);
  });

  it("focus refetch is throttled", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fn = vi.fn().mockResolvedValue([sm("a")]);
      const a = api(fn);
      renderHook(() => useSubmodules(a, "wt1"));
      await act(async () => {});
      expect(fn).toHaveBeenCalledTimes(1);
      act(() => void window.dispatchEvent(new Event("focus")));
      expect(fn).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + FOCUS_THROTTLE_MS + 1);
      act(() => void window.dispatchEvent(new Event("focus")));
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a worktree switch resets and a stale response is ignored", async () => {
    let resolveA!: (v: SubmoduleInfo[]) => void;
    const fn = vi.fn((id: string) =>
      id === "wtA" ? new Promise<SubmoduleInfo[]>((r) => (resolveA = r)) : Promise.resolve([sm("b")]),
    );
    const a = api(fn);
    const { result, rerender } = renderHook(({ id }) => useSubmodules(a, id), { initialProps: { id: "wtA" } });
    rerender({ id: "wtB" });
    await waitFor(() => expect(result.current.list.map((s) => s.path)).toEqual(["b"]));
    await act(async () => resolveA([sm("a")]));
    expect(result.current.list.map((s) => s.path)).toEqual(["b"]);
  });
});
