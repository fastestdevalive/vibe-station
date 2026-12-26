import { describe, expect, it } from "vitest";
import type { Project, Vibe, Worktree } from "@/api/types";
import { agentLocation, formatLocation, spawnedAgentDisplay, type AgentPlace, type SpawnedPlace } from "./agentLocation";

const ctx = {
  worktrees: [
    { id: "w1", branch: "main-branch", name: null },
    { id: "w2", branch: "feature", name: "My feature" },
    { id: "w3", branch: "shared-styles", name: null },
    { id: "w9", branch: "other-branch", name: null },
  ] as unknown as Worktree[],
  projects: [
    { id: "p", name: "vibe-station" },
    { id: "q", name: "docs-site" },
  ] as unknown as Project[],
  vibes: [{ id: "v", name: "Morning" }] as unknown as Vibe[],
};
const self: AgentPlace = { worktreeId: "w1", projectId: "p" };
const at = (o: Partial<SpawnedPlace>) => ({ worktreeId: "w1", projectId: "p", isMain: false, name: null, ...o }) as SpawnedPlace;

describe("spawnedAgentDisplay", () => {
  it.each<[string, Partial<SpawnedPlace>, string | null, string | null]>([
    ["same worktree", {}, "Agent", null],
    ["new worktree with a custom name", { worktreeId: "w2", createdNewWorktree: true }, "My feature", "feature"],
    ["new worktree without one", { worktreeId: "w3", createdNewWorktree: true }, "Agent", "shared-styles"],
    ["unnamed main in a new worktree", { worktreeId: "w3", createdNewWorktree: true, isMain: true, nameSource: "auto", name: "main" }, null, "shared-styles"],
    ["another existing worktree", { worktreeId: "w3" }, "Agent", "shared-styles"],
    ["worktree in another project", { worktreeId: "w9", projectId: "q" }, "Agent", "docs-site, other-branch"],
    ["an unknown worktree in another project", { worktreeId: "gone", projectId: "q" }, "Agent", "docs-site"],
    ["another project, no worktree", { worktreeId: null, projectId: "q" }, "Agent", "Direct agent, docs-site"],
    ["same project, no worktree", { worktreeId: null }, "Agent", "Direct agent, vibe-station"],
    ["another folder", { dir: "web" }, "Agent", "web"],
    ["a Vibe", { worktreeId: null, projectId: null, vibeId: "v" }, "Agent", "Vibe, Morning"],
    ["a project that is gone", { worktreeId: null, projectId: "gone" }, "Agent", null],
    ["a removed worktree keeps its recorded branch", { worktreeId: "gone", branch: "old" }, "Agent", "old"],
  ])("%s", (_case, target, name, where) => {
    const out = spawnedAgentDisplay(at(target), "Agent", self, ctx);
    expect([out.name, formatLocation(out.location)]).toEqual([name, where]);
  });

  it("says root for the top folder", () => {
    expect(agentLocation(at({}), { ...self, dir: "web" }, ctx)).toEqual([{ kind: "folder", text: "root" }]);
  });
});
