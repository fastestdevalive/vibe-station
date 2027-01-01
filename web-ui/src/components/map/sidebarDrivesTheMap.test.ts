import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey } from "@/lib/baseLayout";
import { registerNavigator } from "@/lib/baseRoutes";
import { useMapViewStore } from "@/store/mapViewStore";
import { frame, selectFromOutside } from "./mapNavigation";
import { leaveMapForAgent } from "./openFromMap";

const now = "2026-01-01T00:00:00.000Z";

const worktrees: Worktree[] = [
  {
    id: "wt-1",
    projectId: "p1",
    branch: "feat/1",
    baseBranch: "main",
    createdAt: now,
    pinnedAt: null,
    hiddenAt: null,
    lspEnabled: true,
  },
  {
    id: "wt-2",
    projectId: "p1",
    branch: "feat/2",
    baseBranch: "main",
    createdAt: now,
    pinnedAt: null,
    hiddenAt: null,
    lspEnabled: true,
  },
];

const sessions: Session[] = [
  {
    id: "a1",
    worktreeId: "wt-1",
    projectId: "p1",
    dir: "",
    cli: "claude",
    modeId: "m1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "a1",
    createdAt: now,
    lastTurnEndedAt: null,
    lastViewedAt: null,
  },
  {
    id: "a2",
    worktreeId: "wt-2",
    projectId: "p1",
    dir: "",
    cli: "claude",
    modeId: "m1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "a2",
    createdAt: now,
    lastTurnEndedAt: null,
    lastViewedAt: null,
  },
];

describe("sidebarDrivesTheMap", () => {
  beforeEach(() => {
    useServerStore.setState({ worktrees, sessions, loaded: true });
    useMapViewStore.setState({
      viewByPlace: {},
      cameraByMap: {},
      selectedByMap: {},
      heldPanes: [],
      returnTo: null,
      showMerged: false,
      showLinks: true,
    });
  });

  it("agent click selects on the map and keeps the map on", () => {
    const from = { kind: "project" as const, id: "p1", dir: "" };
    const dest = { kind: "worktree" as const, id: "wt-1", dir: "" };
    useMapViewStore.getState().setView(baseKey(from), "map");

    selectFromOutside(sessions[0]!, from);

    expect(useMapViewStore.getState().viewByPlace[baseKey(dest)]).toBe("map");
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBe("a1");
  });

  it("place click frames and clears a selection from outside that place", () => {
    const from = { kind: "worktree" as const, id: "wt-1", dir: "" };
    const wt2 = { kind: "worktree" as const, id: "wt-2", dir: "" };
    useMapViewStore.getState().setView(baseKey(from), "map");
    useMapViewStore.getState().select("project:p1", "a1");

    // Clicking wt-2 while a1 (from wt-1) is selected clears the selection
    frame(from, wt2);
    expect(useMapViewStore.getState().viewByPlace[baseKey(wt2)]).toBe("map");
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBeNull();

    // Selecting a2 (in wt-2) then clicking wt-2 again keeps a2 selected
    useMapViewStore.getState().select("project:p1", "a2");
    frame(from, wt2);
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBe("a2");
  });

  it("link-exit destination stays in Tabs", async () => {
    const proj = { kind: "project" as const, id: "p1", dir: "" };
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    useMapViewStore.getState().setView(baseKey(proj), "map");
    useMapViewStore.getState().select("project:p1", "a1");

    const nav = vi.fn();
    const unreg = registerNavigator(nav);
    await leaveMapForAgent(proj, 10);
    unreg();

    expect(useMapViewStore.getState().viewByPlace[baseKey(wt1)]).toBe("tabs");
    expect(useMapViewStore.getState().viewByPlace[baseKey(proj)]).toBe("map");
    expect(nav).toHaveBeenCalledWith("/worktree/wt-1/a1");
  });
});
