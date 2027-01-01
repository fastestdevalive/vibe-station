/* What the map remembers: which places show it, and what happens to a selection that is gone. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { registerNavigator } from "@/lib/baseRoutes";
import * as toast from "@/lib/toast";
import { useMapViewStore } from "@/store/mapViewStore";
import { leaveMapForAgent } from "./openFromMap";

const key = "project:p1:";
const base = { kind: "project", id: "p1", dir: "" } as const;
const stored = () => JSON.parse(localStorage.getItem("vst-map-view")!).state.viewByPlace as Record<string, string>;
const fromAnotherWindow = (viewByPlace: Record<string, string>) => {
  localStorage.setItem("vst-map-view", JSON.stringify({ state: { viewByPlace }, version: 0 }));
  window.dispatchEvent(new StorageEvent("storage", { key: "vst-map-view" }));
};
const session = (id: string, extra: Partial<Session> = {}) =>
  ({ id, projectId: "p1", worktreeId: null, type: "agent", state: "idle", dir: "", ...extra }) as unknown as Session;

beforeEach(() => {
  localStorage.clear();
  window.history.pushState({}, "", "/project/p1");
  useMapViewStore.setState({ viewByPlace: {}, selectedByMap: {}, returnTo: null, heldPanes: [] });
  useServerStore.setState({ projects: [], worktrees: [], sessions: [] });
});

describe("the remembered views", () => {
  it("keeps only the places that show the map", () => {
    const { setView } = useMapViewStore.getState();
    setView(key, "map");
    setView("worktree:w1:", "map");
    setView("worktree:w1:", "tabs");
    expect(stored()).toEqual({ [key]: "map" });
  });

  it("forgets places that are gone, and leaves a kind that is not loaded alone", () => {
    useMapViewStore.setState({ viewByPlace: { [key]: "map", "worktree:gone:": "map", "worktree:w1:src": "map", "vibe:v1:": "map" } });
    useMapViewStore.getState().pruneViews({ project: new Set(["p1"]), worktree: new Set(["w1"]) });
    expect(Object.keys(useMapViewStore.getState().viewByPlace)).toEqual([key, "worktree:w1:src", "vibe:v1:"]);
  });

  it("takes in another window's maps, without switching the place shown here", () => {
    fromAnotherWindow({ [key]: "map", "space:s1:": "map" });
    expect(useMapViewStore.getState().viewByPlace).toEqual({ [key]: "tabs", "space:s1:": "map" });
  });
});

describe("leaving the map with a selection that is gone or replaced", () => {
  const select = (id: string, sessions: Session[]) => {
    useServerStore.setState({ projects: [{ id: "p1" } as never], sessions });
    useMapViewStore.setState({ viewByPlace: { [key]: "map" }, selectedByMap: { "project:p1": id } });
    return vi.spyOn(toast, "showToast");
  };

  it("switches to Tabs with no error when the agent was deleted", async () => {
    const toasted = select("dead", []);
    await expect(leaveMapForAgent(base, 10)).resolves.toBe(true);
    expect(useMapViewStore.getState().viewByPlace[key]).toBe("tabs");
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBeNull();
    expect(window.location.pathname).toBe("/project/p1");
    expect(toasted).not.toHaveBeenCalled();
  });

  it("goes to the successor of a replaced agent, with no error", async () => {
    // A phone: Tabs opens without waiting for a desktop layout.
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const go = vi.fn();
    const off = registerNavigator(go);
    const toasted = select("old", [session("old", { archivedAt: "x", supersededBy: "new" }), session("new")]);
    await expect(leaveMapForAgent(base, 10)).resolves.toBe(true);
    expect(useMapViewStore.getState().viewByPlace[key]).toBe("tabs");
    expect(go).toHaveBeenCalledWith("/project/p1/new");
    expect(toasted).not.toHaveBeenCalled();
    off();
    vi.unstubAllGlobals();
  });
});
