import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import { useSubmoduleCommits } from "./useSubmoduleCommits";

describe("useSubmoduleCommits", () => {
  const mk = (fn: unknown) => ({ listCommits: fn }) as unknown as ApiInstance;
  const none = new Set<string>();

  it("expandOnly expands once, never collapses, and fetches lazily", async () => {
    const fn = vi.fn().mockResolvedValue([]);
    const api = mk(fn);
    const { result } = renderHook(() => useSubmoduleCommits(api, "wt1", "worktree", none));
    act(() => result.current.expandOnly("a"));
    act(() => result.current.expandOnly("a"));
    await waitFor(() => expect(result.current.byPath.a?.commits).toEqual([]));
    expect(result.current.byPath.a?.expanded).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retry refetches after a failed first page", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValue([]);
    const api = mk(fn);
    const { result } = renderHook(() => useSubmoduleCommits(api, "wt1", "worktree", none));
    act(() => result.current.toggle("a"));
    await waitFor(() => expect(result.current.byPath.a?.error).toBe("x"));
    act(() => result.current.retry("a"));
    await waitFor(() => expect(result.current.byPath.a?.commits).toEqual([]));
    expect(result.current.byPath.a?.error).toBeNull();
  });

  it("never fetches an uninitialized submodule", () => {
    const fn = vi.fn();
    const api = mk(fn);
    const un = new Set(["a"]);
    const { result } = renderHook(() => useSubmoduleCommits(api, "wt1", "worktree", un));
    act(() => result.current.expandOnly("a"));
    act(() => result.current.retry("a"));
    expect(fn).not.toHaveBeenCalled();
  });
});
