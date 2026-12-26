import { describe, expect, it } from "vitest";
import type { Session } from "@/api/types";
import { buildRecentEntries } from "./recentEntries";

const agent = (id: string, extra: Partial<Session> = {}) =>
  ({ id, type: "agent", state: "idle", projectId: "p", createdAt: "2026-01-01T00:00:00Z", ...extra }) as Session;

describe("buildRecentEntries", () => {
  it("lists a worktree, folder, Vibe and direct thread once each, never a worktree's agent", () => {
    const entries = buildRecentEntries({
      agents: [
        agent("w1", { worktreeId: "wt" }),
        agent("w2", { worktreeId: "wt", state: "waiting_for_human" }),
        agent("f1", { dir: "docs" }),
        agent("f2", { dir: "docs", state: "working" }),
        agent("d1"),
        agent("d2", { parentSessionId: "d1" }),
        agent("v1", { vibeId: "v", projectId: undefined }),
      ],
      sessionStates: {},
      parentOf: (s) => s.parentSessionId ?? null,
      worktreeProject: () => "p",
    });
    expect(entries.map((e) => [e.id, e.agents.length, e.lead.id, e.rank])).toEqual([
      ["wt:wt", 2, "w2", 0],
      ["folder:p:docs", 2, "f2", 1],
      ["agent:d1", 2, "d1", 2],
      ["vibe:v", 1, "v1", 2],
    ]);
  });
});
