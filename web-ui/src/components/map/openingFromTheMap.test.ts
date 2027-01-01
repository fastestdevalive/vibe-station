import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Session } from "@/api/types";
import { newAgentWithComments } from "@/components/comments/data/threadActions";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { baseKey } from "@/lib/baseLayout";
import { registerCommand, runCommand } from "@/lib/commands";
import { openNewAgentDraft } from "@/lib/projectDraft";
import { useMapViewStore } from "@/store/mapViewStore";
import { openAgent, selectAgentInAddress } from "./mapNavigation";
import { enterMapForPlace, showSession } from "./openFromMap";

const agent = { id: "a1", type: "agent", worktreeId: "wt-1", projectId: "p1", dir: "", state: "idle" } as Session;
const place = baseKey({ kind: "worktree", id: "wt-1", dir: "" });
const view = () => useMapViewStore.getState().viewByPlace[place];
const selected = () => useMapViewStore.getState().selectedByMap["project:p1"];

beforeEach(() => {
  useServerStore.getState().replaceAll({
    projects: [{ id: "p1", name: "p1" } as never],
    worktrees: [{ id: "wt-1", projectId: "p1" } as never],
    sessions: [agent],
  });
  useMapViewStore.setState({ viewByPlace: { [place]: "map" }, selectedByMap: {} });
  window.history.pushState({}, "", "/worktree/wt-1");
});
afterEach(() => window.history.pushState({}, "", "/"));

describe("opening things while on the map", () => {
  it("goes to Tabs for a new agent, where its composer is", async () => {
    const draft = await openNewAgentDraft(createMockApi(), { base: { kind: "worktree", id: "wt-1", dir: "" } });
    expect(draft?.state).toBe("drafting");
    expect(view()).not.toBe("map");
  });

  it("goes to Tabs for a new agent made from comments", async () => {
    await newAgentWithComments(createMockApi(), { scopeKind: "worktree", scopeId: "wt-1" } as never);
    expect(view()).not.toBe("map");
  });

  it("selects an agent opened from a list on its map", () => {
    window.history.pushState({}, "", "/");
    openAgent("a1");
    expect(view()).toBe("map");
    expect(selected()).toBe("a1");
  });

  it("selects the agent an address names, only where the map is on", () => {
    selectAgentInAddress("/worktree/wt-1/a1", "", "a1");
    expect(selected()).toBe("a1");
    useMapViewStore.setState({ viewByPlace: {}, selectedByMap: {} });
    selectAgentInAddress("/worktree/wt-1/a1", "", "a1");
    expect(selected()).toBeUndefined();
  });

  it("opens the map of the place in front when the one it would return to is deleted", () => {
    useMapViewStore.setState({ viewByPlace: {} });
    useMapViewStore.getState().setReturnTo({ route: "/worktree/dead", mapKey: "project:p1", agentId: "a1", leftAt: place });
    enterMapForPlace({ kind: "worktree", id: "wt-1", dir: "" });
    expect(window.location.pathname).toBe("/worktree/wt-1");
    expect(view()).toBe("map");
    expect(useMapViewStore.getState().viewByPlace[baseKey({ kind: "worktree", id: "dead", dir: "" })]).toBeUndefined();
    expect(useMapViewStore.getState().returnTo).toBeNull();
  });

  it("leaves for Tabs to show an earlier session, and for a command that acts on Tabs", () => {
    showSession("old-1");
    expect(view()).not.toBe("map");
    expect(useWorkspaceStore.getState().activeSessionId).toBe("old-1");

    useMapViewStore.setState({ viewByPlace: { [place]: "map" } });
    const off = registerCommand("splitRight", { run: () => {}, leavesMap: true });
    runCommand("splitRight");
    off();
    expect(view()).not.toBe("map");
  });
});
