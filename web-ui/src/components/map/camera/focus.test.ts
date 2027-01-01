import { describe, expect, it } from "vitest";
import type { MapAgent, MapScene, MapScope } from "../model/types";
import { computeFocusLit } from "./focus";

const agent = (id: string, placeId: string, parentId: string | null) => ({ id, placeId, parentId, dir: "" }) as MapAgent;
const scope = { kind: "project", focus: { worktreeId: "here" } } as MapScope;

describe("who is lit for a focused worktree", () => {
  it("does not depend on the order of the agents", () => {
    // `x` and `g` are here; `p` leads `x` and `z`, and reports to `g`.
    const agents = [agent("x", "here", "p"), agent("g", "here", null), agent("p", "away", "g"), agent("z", "away", "p")];
    for (const order of [agents, [...agents].reverse()]) {
      const scene = { lines: [{ mainPlaceId: "main", agents: order }], allAgents: order } as unknown as MapScene;
      expect([...computeFocusLit(scene, scope, false).litAgentIds].sort()).toEqual(["g", "p", "x", "z"]);
    }
  });
});
