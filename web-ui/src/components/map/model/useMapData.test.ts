import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ProjectMapGit } from "@/api/types";
import { useMapData, type MapDataApi } from "./useMapData";

const facts = (projectId: string, mainSha: string): ProjectMapGit => ({ projectId, isGit: true, mainSha, worktrees: [] });

describe("the map's git facts", () => {
  it("stop waiting for a project that fails, and keep the other's answer", async () => {
    const api: MapDataApi = {
      getProjectMap: async (id) => {
        if (id === "old") throw new Error("404");
        return facts(id, "a");
      },
      on: () => () => {},
    };
    const { result } = renderHook(() => useMapData(api, ["old", "new"]));
    await act(async () => {});
    expect([...result.current.settled].sort()).toEqual(["new", "old"]);
    expect(result.current.gitByProject.new?.mainSha).toBe("a");
  });

  it("take an answer that a newer question overtook, but never an older one after it", async () => {
    const answers: ((data: ProjectMapGit) => void)[] = [];
    const api: MapDataApi = { getProjectMap: () => new Promise((resolve) => answers.push(resolve)), on: () => () => {} };
    const { result } = renderHook(() => useMapData(api, ["p"]));
    act(() => result.current.refresh());
    act(() => result.current.refresh());
    await act(async () => answers[0]!(facts("p", "first")));
    expect(result.current.gitByProject.p?.mainSha).toBe("first");
    await act(async () => answers[2]!(facts("p", "third")));
    await act(async () => answers[1]!(facts("p", "second")));
    expect(result.current.gitByProject.p?.mainSha).toBe("third");
  });

  it("take an older answer that arrives after a newer question failed", async () => {
    const answers: { resolve: (data: ProjectMapGit) => void; reject: (e: Error) => void }[] = [];
    const api: MapDataApi = {
      getProjectMap: () => new Promise((resolve, reject) => answers.push({ resolve, reject })),
      on: () => () => {},
    };
    const { result } = renderHook(() => useMapData(api, ["p"]));
    act(() => result.current.refresh());
    await act(async () => answers[1]!.reject(new Error("offline")));
    await act(async () => answers[0]!.resolve(facts("p", "first")));
    expect(result.current.gitByProject.p?.mainSha).toBe("first");
  });
});
