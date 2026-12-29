import { describe, expect, it } from "vitest";
import type { Session, Worktree } from "@/api/types";
import { projectRailPath } from "./projectResume";

const agent = (id: string, extra: Partial<Session> = {}) => ({ id, type: "agent", projectId: "p", worktreeId: null, state: "idle", ...extra }) as Session;
const worktrees = [{ id: "w1", projectId: "p" }] as Worktree[];

describe("projectRailPath", () => {
  const go = (lastAgentId: string | undefined, sessions: Session[], pathname = "/", list = worktrees) =>
    projectRailPath("p", { pathname, lastAgentId, sessions, worktrees: list, isTabHidden: (_, id) => id === "closed" });

  it("returns to the last agent, direct, in a worktree or in a folder", () => {
    expect(go("a", [agent("a")])).toBe("/project/p/a");
    expect(go("a", [agent("a", { worktreeId: "w1" })])).toBe("/worktree/w1/a");
    expect(go("a", [agent("a", { dir: "docs" })])).toBe("/project/p/a?dir=docs");
    // A draft open as a tab.
    expect(go("a", [agent("a", { state: "drafting", draftConfig: { entryPoint: "tab" } as never })])).toBe("/project/p/a");
    // Its tab was closed: the place, without reopening it.
    expect(go("closed", [agent("closed", { worktreeId: "w1" })])).toBe("/worktree/w1");
    // Started fresh since: its replacement.
    expect(go("a", [agent("a", { supersededBy: "b" }), agent("b")])).toBe("/project/p/b");
  });

  it("opens the project's own page when there is nothing to return to, or when already inside it", () => {
    expect(go(undefined, [])).toBe("/project/p");
    expect(go("gone", [])).toBe("/project/p");
    // Its replacement was deleted: nothing left to show.
    expect(go("a", [agent("a", { supersededBy: "deleted" })])).toBe("/project/p");
    expect(go("a", [agent("a", { archivedAt: "2026-01-01" })])).toBe("/project/p");
    expect(go("a", [agent("a", { worktreeId: "w1" })], "/", [{ ...worktrees[0]!, hiddenAt: "2026-01-01" }])).toBe("/project/p");
    expect(go("a", [agent("a", { worktreeId: "w1" })], "/worktree/w1/a")).toBe("/project/p");
  });
});
