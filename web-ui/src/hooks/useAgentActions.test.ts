import { describe, expect, it } from "vitest";
import type { Session } from "@/api/types";
import { planAgentMove } from "./useAgentActions";

const agent = (id: string, sortOrder: number, over: Partial<Session> = {}) =>
  ({ id, type: "agent", worktreeId: "wt", projectId: "p", dir: "", sortOrder, ...over }) as Session;

describe("planAgentMove", () => {
  it("never moves the main agent or passes it, and follows a replaced parent", () => {
    // `main` sorts last by number but is drawn first.
    const sessions = [agent("main", 9, { isMain: true }), agent("a", 1), agent("b", 2)];
    expect(planAgentMove(sessions, "a", -1)).toBeNull();
    expect(planAgentMove(sessions, "main", 1)).toBeNull();
    expect(planAgentMove(sessions, "a", 1)).toBe(3);

    const kids = [
      agent("old", 0, { supersededBy: "new" }),
      agent("new", 1),
      agent("k1", 2, { parentSessionId: "old" }),
      agent("k2", 3, { parentSessionId: "new" }),
    ];
    expect(planAgentMove(kids, "k2", -1)).toBe(1);
  });

  it("moves up to the top of the list even when the main agent sorts between the others", () => {
    const sessions = [agent("main", 5, { isMain: true }), agent("a", 4), agent("b", 6)];
    expect(planAgentMove(sessions, "b", -1)).toBeLessThan(4);
  });
});
