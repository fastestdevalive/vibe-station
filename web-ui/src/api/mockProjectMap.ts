import type { Project, ProjectMapGit, ProjectMapWorktree, Session, Worktree } from "./types";

function hexSha(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const part = (n: number) => ((h + Math.imul(n + 1, 0x9e3779b9)) >>> 0).toString(16).padStart(8, "0");
  return `${part(0)}${part(1)}${part(2)}${part(3)}${part(4)}`.slice(0, 40);
}

export function isLargeMapSeedEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem("vst-mock-large-map") === "1";
  } catch {
    return false;
  }
}

export function isMapSeedEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem("vst-mock-map") === "1" || isLargeMapSeedEnabled();
  } catch {
    return false;
  }
}

/**
 * Seeds deterministic map fixtures into the default mock store (`proj-a`):
 * - a 3-deep stack (`wt-stack-1` -> `wt-stack-2` -> `wt-stack-3`)
 * - a merged worktree (`wt-merged`) and a hidden worktree (`wt-hidden`)
 * - cross-place `parentSessionId` links
 * - optional 54-worktree / 100+ agent seed when `localStorage["vst-mock-large-map"] === "1"`
 */
export function seedProjectMapFixtures(
  worktrees: Worktree[],
  sessions: Session[],
  nowIso: () => string,
  large = isLargeMapSeedEnabled(),
): void {
  const now = nowIso();
  const addWt = (wt: Worktree, mainSession: Session) => {
    if (!worktrees.some((w) => w.id === wt.id)) worktrees.push(wt);
    if (!sessions.some((s) => s.id === mainSession.id)) sessions.push(mainSession);
  };

  addWt(
    {
      id: "wt-stack-1",
      projectId: "proj-a",
      branch: "feat/stack-1",
      baseBranch: "main",
      baseSha: hexSha("fork-stack-1"),
      createdAt: now,
      pinnedAt: null,
      hiddenAt: null,
      sortOrder: 3,
      lspEnabled: false,
    },
    {
      id: "sess-stack-1",
      worktreeId: "wt-stack-1",
      projectId: "proj-a",
      dir: "",
      cli: "claude",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      parentSessionId: "sess-main",
      state: "idle",
      lifecycleState: "idle",
      tmuxName: "sess-stack-1",
      createdAt: now,
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 1,
    },
  );

  addWt(
    {
      id: "wt-stack-2",
      projectId: "proj-a",
      branch: "feat/stack-2",
      baseBranch: "feat/stack-1",
      baseSha: hexSha("fork-stack-2"),
      createdAt: now,
      pinnedAt: null,
      hiddenAt: null,
      sortOrder: 4,
      lspEnabled: false,
    },
    {
      id: "sess-stack-2",
      worktreeId: "wt-stack-2",
      projectId: "proj-a",
      dir: "",
      cli: "cursor",
      modeId: "mode-2",
      type: "agent",
      isMain: true,
      parentSessionId: "sess-stack-1",
      state: "waiting_for_human",
      lifecycleState: "waiting_for_human",
      tmuxName: "sess-stack-2",
      createdAt: now,
      lastTurnEndedAt: now,
      lastViewedAt: null,
      sortOrder: 1,
    },
  );

  addWt(
    {
      id: "wt-stack-3",
      projectId: "proj-a",
      branch: "feat/stack-3",
      baseBranch: "origin/feat/stack-2",
      baseSha: hexSha("fork-stack-3"),
      createdAt: now,
      pinnedAt: null,
      hiddenAt: null,
      sortOrder: 5,
      lspEnabled: false,
    },
    {
      id: "sess-stack-3",
      worktreeId: "wt-stack-3",
      projectId: "proj-a",
      dir: "",
      cli: "claude",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "working",
      lifecycleState: "working",
      tmuxName: "sess-stack-3",
      createdAt: now,
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 1,
    },
  );

  addWt(
    {
      id: "wt-merged",
      projectId: "proj-a",
      branch: "feat/merged",
      baseBranch: "main",
      baseSha: hexSha("fork-merged"),
      createdAt: now,
      pinnedAt: null,
      hiddenAt: null,
      sortOrder: 6,
      lspEnabled: false,
    },
    {
      id: "sess-merged",
      worktreeId: "wt-merged",
      projectId: "proj-a",
      dir: "",
      cli: "claude",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "done",
      lifecycleState: "done",
      tmuxName: "sess-merged",
      createdAt: now,
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 1,
      pr: {
        state: "merged",
        number: 42,
        url: "https://github.com/example/proj-a/pull/42",
        checkedAt: now,
        prBranch: "feat/merged",
      },
    },
  );

  addWt(
    {
      id: "wt-hidden",
      projectId: "proj-a",
      branch: "feat/hidden-done",
      baseBranch: "main",
      baseSha: hexSha("fork-hidden"),
      createdAt: now,
      pinnedAt: null,
      hiddenAt: now,
      sortOrder: 7,
      lspEnabled: false,
    },
    {
      id: "sess-hidden",
      worktreeId: "wt-hidden",
      projectId: "proj-a",
      dir: "",
      cli: "claude",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "done",
      lifecycleState: "done",
      tmuxName: "sess-hidden",
      createdAt: now,
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 1,
    },
  );

  if (large) {
    const existingCount = worktrees.filter((w) => w.projectId === "proj-a").length;
    for (let i = existingCount; i < 54; i++) {
      const wtId = `wt-big-${i}`;
      const mainId = `sess-big-${i}-a`;
      const subId = `sess-big-${i}-b`;
      addWt(
        {
          id: wtId,
          projectId: "proj-a",
          branch: `feat/big-${i}`,
          baseBranch: i % 5 === 4 && i > 0 ? `feat/big-${i - 1}` : "main",
          baseSha: hexSha(`fork-${wtId}`),
          createdAt: now,
          pinnedAt: null,
          hiddenAt: null,
          sortOrder: 10 + i,
          lspEnabled: false,
        },
        {
          id: mainId,
          worktreeId: wtId,
          projectId: "proj-a",
          dir: "",
          cli: i % 2 === 0 ? "claude" : "cursor",
          modeId: i % 2 === 0 ? "mode-1" : "mode-2",
          type: "agent",
          isMain: true,
          state: i % 4 === 0 ? "waiting_for_human" : i % 3 === 0 ? "working" : "idle",
          lifecycleState: i % 4 === 0 ? "waiting_for_human" : i % 3 === 0 ? "working" : "idle",
          tmuxName: mainId,
          createdAt: now,
          lastTurnEndedAt: null,
          lastViewedAt: null,
          sortOrder: 1,
        },
      );
      if (!sessions.some((s) => s.id === subId)) {
        sessions.push({
          id: subId,
          worktreeId: wtId,
          projectId: "proj-a",
          dir: "",
          cli: "claude",
          modeId: "mode-1",
          type: "agent",
          name: `helper-${i}`,
          isMain: false,
          parentSessionId: mainId,
          state: "idle",
          lifecycleState: "idle",
          tmuxName: subId,
          createdAt: now,
          lastTurnEndedAt: null,
          lastViewedAt: null,
          sortOrder: 2,
        });
      }
    }
  }
}

export function buildMockProjectMap(
  project: Project,
  projectWorktrees: Worktree[],
): ProjectMapGit {
  if (!project.isGit) {
    return {
      projectId: project.id,
      isGit: false,
      worktrees: projectWorktrees.map((w) => ({
        id: w.id,
        error: "not a git repository",
      })),
    };
  }

  const mainBranch = project.defaultBranch ?? "main";
  const mainSha = hexSha(`${project.id}:${mainBranch}`);

  const byBranch = new Map<string, string>();
  for (const w of projectWorktrees) {
    if (w.branch) byBranch.set(w.branch, w.id);
  }

  const baseOf = new Map<string, string>();
  for (const w of projectWorktrees) {
    const stripped = w.baseBranch?.replace(/^origin\//, "");
    if (!stripped || stripped === mainBranch) continue;
    const target = byBranch.get(stripped);
    if (target && target !== w.id) baseOf.set(w.id, target);
  }

  // Break cycles on a snapshot: unstack only nodes whose walk returns to themselves.
  const parentSnapshot = new Map(baseOf);
  for (const w of projectWorktrees) {
    const seen = new Set<string>([w.id]);
    let cur = parentSnapshot.get(w.id);
    while (cur) {
      if (cur === w.id) {
        baseOf.delete(w.id);
        break;
      }
      if (!seen.has(cur)) {
        seen.add(cur);
        cur = parentSnapshot.get(cur);
      } else {
        break;
      }
    }
  }

  const rows: ProjectMapWorktree[] = projectWorktrees.map((w, idx) => {
    const baseWorktreeId = baseOf.get(w.id);
    return {
      id: w.id,
      branch: w.branch,
      headSha: hexSha(`${w.id}:${w.branch}`),
      ahead: (idx % 4) + 1,
      behind: idx % 3,
      forkSha: hexSha(`fork:${w.id}:${baseWorktreeId ?? mainBranch}`),
      ...(baseWorktreeId ? { baseWorktreeId } : {}),
    };
  });

  return {
    projectId: project.id,
    isGit: true,
    mainBranch,
    mainSha,
    worktrees: rows,
  };
}
