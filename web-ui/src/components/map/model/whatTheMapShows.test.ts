import { describe, expect, it } from "vitest";
import type { Project, ProjectMapGit, Session, Space, Vibe, Worktree } from "@/api/types";
import { buildMapScene, projectsInScope, scopeForBase } from "./scope";
import { statusMeta } from "./placeMeta";

const now = "2026-01-01T00:00:00.000Z";

function makeProject(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: id,
    path: `/p/${id}`,
    prefix: "p",
    isGit: true,
    defaultBranch: "main",
    createdAt: now,
    hidden: false,
    lspEnabled: true,
    ...overrides,
  };
}

function makeWt(id: string, projectId: string, overrides: Partial<Worktree> = {}): Worktree {
  return {
    id,
    projectId,
    branch: `feat/${id}`,
    baseBranch: "main",
    createdAt: now,
    pinnedAt: null,
    hiddenAt: null,
    lspEnabled: true,
    ...overrides,
  };
}

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    worktreeId: null,
    projectId: "p1",
    dir: "",
    cli: "claude",
    modeId: "m1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: id,
    createdAt: now,
    lastTurnEndedAt: null,
    lastViewedAt: null,
    ...overrides,
  };
}

function makeVibe(id: string, name: string): Vibe {
  return {
    id,
    name,
    icon: "scholar",
    folder: `/${id}`,
    defaultCli: "claude",
    createdAt: now,
    chatCount: 1,
    needsYou: 0,
    memoryCount: 0,
    folderFileCount: 0,
  };
}

describe("whatTheMapShows (scope & visibility rules)", () => {
  it("project scope: merged/done leave unless showMerged, focused, or an open branch stacks on it; merged wins over done", () => {
    const projects = [makeProject("p1")];
    const worktrees = [
      makeWt("wt-open", "p1"),
      makeWt("wt-merged", "p1", { hiddenAt: now }),
      makeWt("wt-done", "p1", { hiddenAt: now }),
      makeWt("wt-base-done", "p1", { hiddenAt: now }),
      makeWt("wt-stacked-open", "p1", { baseBranch: "feat/wt-base-done" }),
    ];
    const sessions = [
      makeSession("s-open", { worktreeId: "wt-open" }),
      makeSession("s-merged", {
        worktreeId: "wt-merged",
        pr: { state: "merged", number: 12, checkedAt: now, prBranch: "feat/wt-merged" },
      }),
      makeSession("s-done", { worktreeId: "wt-done", parentSessionId: "s-open" }),
      makeSession("s-base-done", { worktreeId: "wt-base-done" }),
      makeSession("s-stacked-open", { worktreeId: "wt-stacked-open" }),
      // Excluded: superseded, archived, drafting; plus terminal & draft counts
      makeSession("s-sup", { worktreeId: "wt-open", supersededBy: "s-open" }),
      makeSession("s-arch", { worktreeId: "wt-open", archivedAt: now }),
      makeSession("s-draft", { worktreeId: "wt-open", state: "drafting", lifecycleState: "drafting" }),
      makeSession("s-term", { worktreeId: "wt-open", type: "terminal", isMain: false }),
    ];
    const gitByProject: Record<string, ProjectMapGit> = {
      p1: {
        projectId: "p1",
        isGit: true,
        mainBranch: "main",
        worktrees: [
          { id: "wt-open", branch: "feat/wt-open", ahead: 2, behind: 1 },
          { id: "wt-merged", branch: "feat/wt-merged", ahead: 1, behind: 0 },
          { id: "wt-done", branch: "feat/wt-done", ahead: 1, behind: 0 },
          { id: "wt-base-done", branch: "feat/wt-base-done", ahead: 1, behind: 0 },
          { id: "wt-stacked-open", branch: "feat/wt-stacked-open", ahead: 1, behind: 0, baseWorktreeId: "wt-base-done" },
        ],
      },
    };

    const scene = buildMapScene({
      scope: { key: "project:p1", kind: "project", id: "p1", focus: null },
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject,
      spaces: [],
      vibes: [],
      showMerged: false,
    });

    const placeIds = scene.lines[0]!.places.map((p) => p.id);
    // wt-open, wt-base-done (stacked upon by open wt-stacked-open), wt-stacked-open
    expect(placeIds).toEqual(["main:p1", "wt-open", "wt-base-done", "wt-stacked-open"]);
    expect(scene.finishedCount).toBe(3);

    const wtOpenPlace = scene.lines[0]!.places.find((p) => p.id === "wt-open")!;
    expect(wtOpenPlace.terminals).toBe(1);
    expect(wtOpenPlace.drafts).toBe(1);

    // s-done is in "Merged and done" group because it is linked to s-open
    const doneGroup = scene.groups.find((g) => g.kind === "done");
    expect(doneGroup?.agents.map((a) => a.id)).toEqual(["s-done"]);
    // s-merged is not linked to any open agent, so it is omitted when showMerged=false
    expect(scene.allAgents.map((a) => a.id)).not.toContain("s-merged");
    expect(scene.allAgents.map((a) => a.id)).not.toContain("s-sup");
    expect(scene.allAgents.map((a) => a.id)).not.toContain("s-arch");
    expect(scene.allAgents.map((a) => a.id)).not.toContain("s-draft");

    // showMerged = true brings wt-merged & wt-done back; merged wins over done
    const allScene = buildMapScene({
      scope: { key: "project:p1", kind: "project", id: "p1", focus: null },
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject,
      spaces: [],
      vibes: [],
      showMerged: true,
    });
    const mergedPlace = allScene.lines[0]!.places.find((p) => p.id === "wt-merged")!;
    expect(mergedPlace.finished).toBe("merged");
    expect(allScene.groups.find((g) => g.kind === "done")).toBeUndefined();

    // Focused finished worktree stays visible even when showMerged = false
    const focusedScene = buildMapScene({
      scope: scopeForBase({ kind: "worktree", id: "wt-merged", dir: "" }, worktrees),
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject,
      spaces: [],
      vibes: [],
      showMerged: false,
    });
    expect(focusedScene.lines[0]!.places.map((p) => p.id)).toContain("wt-merged");
  });

  it("project scope: non-git project has no branches and includes linked outside project/vibe groups", () => {
    const projects = [makeProject("p1", { isGit: false }), makeProject("p2")];
    const worktrees = [makeWt("wt-1", "p1"), makeWt("wt-2", "p2")];
    const vibes: Vibe[] = [makeVibe("v1", "Research")];
    const sessions = [
      makeSession("s-direct", { projectId: "p1" }),
      makeSession("s-out-proj", { projectId: "p2", worktreeId: "wt-2", parentSessionId: "s-direct" }),
      makeSession("s-out-vibe", { projectId: "", vibeId: "v1", parentSessionId: "s-direct" }),
    ];

    const scene = buildMapScene({
      scope: { key: "project:p1", kind: "project", id: "p1", focus: null },
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject: {},
      spaces: [],
      vibes,
      showMerged: false,
    });

    expect(scene.lines[0]!.noGit).toBe(true);
    expect(scene.lines[0]!.places.map((p) => p.id)).toEqual(["main:p1"]);
    expect(scene.groups.map((g) => g.id)).toEqual(["vibe:v1", "x:p2"]);
  });

  it("space scope: builds one line per project plus vibe groups", () => {
    const projects = [makeProject("p1"), makeProject("p2")];
    const worktrees = [makeWt("wt-1", "p1"), makeWt("wt-2", "p2")];
    const vibes: Vibe[] = [makeVibe("v1", "Notes")];
    const spaces: Space[] = [
      {
        id: "sp1",
        name: "Release",
        icon: "rocket",
        rev: 1,
        createdAt: now,
        updatedAt: now,
        needsYou: 0,
        members: [
          { id: "m1", kind: "worktree", baseKind: "worktree", baseId: "wt-1", position: 0, addedAt: now },
          { id: "m2", kind: "session", sessionId: "s2", position: 1, addedAt: now },
          { id: "m3", kind: "session", sessionId: "sv", position: 2, addedAt: now },
        ],
      },
    ];
    const sessions = [
      makeSession("s1", { projectId: "p1", worktreeId: "wt-1" }),
      makeSession("s2", { projectId: "p2", worktreeId: "wt-2" }),
      makeSession("sv", { projectId: "", vibeId: "v1" }),
    ];

    const scope = scopeForBase({ kind: "space", id: "sp1", dir: "" }, worktrees);
    expect(projectsInScope(scope, worktrees, sessions, spaces)).toEqual(["p1", "p2"]);

    const scene = buildMapScene({
      scope,
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject: {},
      spaces,
      vibes,
      showMerged: false,
    });

    expect(scene.lines).toHaveLength(2);
    expect(scene.lines[0]!.agents.map((a) => a.id)).toEqual(["s1"]);
    expect(scene.lines[1]!.agents.map((a) => a.id)).toEqual(["s2"]);
    expect(scene.groups).toHaveLength(1);
    expect(scene.groups[0]!.kind).toBe("vibe");
    expect(scene.groups[0]!.agents.map((a) => a.id)).toEqual(["sv"]);
  });

  it("vibe scope: puts vibe chats on their line and led project agents in project groups", () => {
    const projects = [makeProject("p1")];
    const worktrees = [makeWt("wt-1", "p1")];
    const vibes: Vibe[] = [makeVibe("v1", "Research")];
    const sessions = [
      makeSession("sv", { projectId: "", vibeId: "v1" }),
      makeSession("s-child", { projectId: "p1", worktreeId: "wt-1", parentSessionId: "sv" }),
      makeSession("s-grand", { projectId: "p1", worktreeId: "wt-1", parentSessionId: "s-child" }),
      makeSession("s-unrelated", { projectId: "p1", worktreeId: "wt-1" }),
    ];

    const scene = buildMapScene({
      scope: scopeForBase({ kind: "vibe", id: "v1", dir: "" }, worktrees),
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject: {},
      spaces: [],
      vibes,
      showMerged: false,
    });

    expect(scene.lines).toHaveLength(1);
    expect(scene.lines[0]!.agents.map((a) => a.id)).toEqual(["sv"]);
    expect(scene.groups).toHaveLength(1);
    expect(scene.groups[0]!.kind).toBe("project");
    expect(scene.groups[0]!.agents.map((a) => a.id)).toEqual(["s-child", "s-grand"]);
  });

  it("marks gitKnown false when loading and returns no git info on worktree git error", () => {
    const projects = [makeProject("p1")];
    const worktrees = [makeWt("wt-loading", "p1"), makeWt("wt-err", "p1"), makeWt("wt-ok", "p1")];
    const sessions = [
      makeSession("s1", { projectId: "p1", worktreeId: "wt-loading" }),
      makeSession("s2", { projectId: "p1", worktreeId: "wt-err" }),
      makeSession("s3", { projectId: "p1", worktreeId: "wt-ok" }),
    ];

    const loadingScene = buildMapScene({
      scope: scopeForBase({ kind: "project", id: "p1", dir: "" }, worktrees),
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject: {},
      spaces: [],
      vibes: [],
      showMerged: false,
    });
    const loadingPlace = loadingScene.lines[0]!.places.find((p) => p.id === "wt-loading")!;
    expect(loadingPlace.gitKnown).toBe(false);
    expect(statusMeta(loadingPlace, undefined)).toBe("");

    const loadedScene = buildMapScene({
      scope: scopeForBase({ kind: "project", id: "p1", dir: "" }, worktrees),
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject: {
        p1: {
          projectId: "p1",
          isGit: true,
          worktrees: [
            { id: "wt-err", branch: "feat/wt-err", error: "not a git worktree" },
            { id: "wt-ok", branch: "feat/wt-ok", ahead: 0, behind: 0 },
          ],
        },
      },
      spaces: [],
      vibes: [],
      showMerged: false,
    });
    const errPlace = loadedScene.lines[0]!.places.find((p) => p.id === "wt-err")!;
    const okPlace = loadedScene.lines[0]!.places.find((p) => p.id === "wt-ok")!;
    expect(errPlace.gitKnown).toBe(false);
    expect(statusMeta(errPlace, undefined)).toBe("no git info");
    expect(okPlace.gitKnown).toBe(true);
    expect(statusMeta(okPlace, undefined)).toBe("up to date");
  });

  it("space scope: keeps finished member worktrees and skips archived/superseded session members", () => {
    const projects = [makeProject("p1"), makeProject("p2")];
    const worktrees = [makeWt("wt-done", "p1", { hiddenAt: now })];
    const sessions = [
      makeSession("s-done", { projectId: "p1", worktreeId: "wt-done" }),
      makeSession("s-arch", { projectId: "p2", archivedAt: now }),
    ];
    const spaces: Space[] = [
      {
        id: "sp-1",
        name: "Space",
        rev: 1,
        updatedAt: now,
        needsYou: 0,
        members: [
          { id: "m-1", position: 0, addedAt: now, kind: "session", sessionId: "s-done" },
          { id: "m-2", position: 1, addedAt: now, kind: "session", sessionId: "s-arch" },
        ],
        createdAt: now,
      },
    ];

    const scope = scopeForBase({ kind: "space", id: "sp-1", dir: "" }, worktrees);
    expect(projectsInScope(scope, worktrees, sessions, spaces)).toEqual(["p1"]);

    const scene = buildMapScene({
      scope,
      projects,
      worktrees,
      sessions,
      sessionStates: {},
      gitByProject: {},
      spaces,
      vibes: [],
      showMerged: false,
    });
    expect(scene.finishedCount).toBe(0);
    expect(scene.lines).toHaveLength(1);
    expect(scene.lines[0]!.places.some((p) => p.id === "wt-done" && p.finished === "done")).toBe(true);
  });
});
