import type { Project, ProjectMapGit, Session, SessionState, Space, Vibe, Worktree } from "@/api/types";
import type { BaseRef } from "@/lib/baseLayout";
import { sessionDir } from "@/lib/sessionDir";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { ruleCovers } from "@/lib/spaceMembership";
import { worktreePrStatus } from "@/lib/statusColor";
import { sessionNeedsYou, sessionStatus } from "@/lib/worktreeStatus";
import type { MapAgent, MapGroup, MapLine, MapPlace, MapScene, MapScope } from "./types";

export interface BuildMapSceneInput {
  scope: MapScope;
  projects: Project[];
  worktrees: Worktree[];
  sessions: Session[];
  sessionStates: Record<string, SessionState | undefined>;
  gitByProject: Record<string, ProjectMapGit | undefined>;
  spaces: Space[];
  vibes: Vibe[];
  showMerged: boolean;
  wholeProject?: boolean;
  justMergedWorktreeIds?: Set<string>;
  /** Just merged and still drawn as open, while the map plays the merge. */
  mergingWorktreeIds?: ReadonlySet<string>;
}

/** Derive the map scope and focus from a route `BaseRef`. */
export function scopeForBase(base: BaseRef, worktrees: Pick<Worktree, "id" | "projectId">[]): MapScope {
  if (base.kind === "space") {
    return { key: `space:${base.id}`, kind: "space", id: base.id, focus: null };
  }
  if (base.kind === "vibe") {
    return { key: `vibe:${base.id}`, kind: "vibe", id: base.id, focus: null };
  }
  if (base.kind === "project") {
    return {
      key: `project:${base.id}`,
      kind: "project",
      id: base.id,
      focus: base.dir ? { dir: base.dir } : null,
    };
  }
  const wt = worktrees.find((w) => w.id === base.id);
  const pid = wt?.projectId ?? base.id;
  return {
    key: `project:${pid}`,
    kind: "project",
    id: pid,
    focus: { worktreeId: base.id, ...(base.dir ? { dir: base.dir } : {}) },
  };
}

/** All project ids whose git facts (`GET /projects/:id/map`) are needed by `scope`. */
export function projectsInScope(
  scope: MapScope,
  worktrees: Worktree[],
  sessions: Session[],
  spaces: Space[],
): string[] {
  if (scope.kind === "project") return [scope.id];
  if (scope.kind === "vibe") return [];
  const space = spaces.find((s) => s.id === scope.id);
  if (!space) return [];

  const pids = new Set<string>();
  const wtById = new Map(worktrees.map((w) => [w.id, w]));
  for (const m of space.members) {
    if (m.kind === "worktree" && m.baseId) {
      const wt = wtById.get(m.baseId);
      if (wt) pids.add(wt.projectId);
    } else if (m.kind === "folder" && m.baseId) {
      if (m.baseKind === "worktree") {
        const wt = wtById.get(m.baseId);
        if (wt) pids.add(wt.projectId);
      } else {
        pids.add(m.baseId);
      }
    } else if (m.kind === "session" && m.sessionId) {
      const s = sessions.find((x) => x.id === m.sessionId);
      if (s && !s.supersededBy && !s.archivedAt && !s.vibeId && s.projectId) pids.add(s.projectId);
    }
  }
  return [...pids];
}

function isLiveAgent(s: Session): boolean {
  return s.type === "agent" && !s.supersededBy && !s.archivedAt && s.state !== "drafting";
}

function isLiveTerminal(s: Session): boolean {
  return s.type === "terminal" && !s.supersededBy && !s.archivedAt;
}

function isLiveDraft(s: Session): boolean {
  return s.type === "agent" && !s.supersededBy && !s.archivedAt && s.state === "drafting";
}

export function placeIdForSession(s: Session): string {
  if (s.vibeId) return `vibe:${s.vibeId}`;
  if (s.worktreeId) return s.worktreeId;
  return `main:${s.projectId}`;
}

function makeAgent(
  s: Session,
  placeId: string,
  allSessions: Session[],
  liveIds: Set<string>,
  sessionStates: Record<string, SessionState | undefined>,
): MapAgent {
  const rawParent = s.parentSessionId ? resolveSupersededChain(s.parentSessionId, allSessions) : null;
  const parentId = rawParent && liveIds.has(rawParent) ? rawParent : null;
  const liveState = sessionStates[s.id] ?? s.state;
  return {
    id: s.id,
    name: sessionLabel(s),
    session: s,
    placeId,
    dir: sessionDir(s),
    parentId,
    status: sessionStatus(liveState, s.pendingApprovals, s.stateReason),
    needsYou: sessionNeedsYou(s, sessionStates),
    liveState,
  };
}

function buildWorktreePlace(
  wt: Worktree,
  sessions: Session[],
  git: ProjectMapGit | undefined,
  merging?: ReadonlySet<string>,
): MapPlace {
  const wtSessions = sessions.filter((s) => s.worktreeId === wt.id);
  const pr = worktreePrStatus(wtSessions, wt.branch);
  const merged = pr?.state === "merged";
  const done = wt.hiddenAt != null;
  const finished: "merged" | "done" | null = merging?.has(wt.id) ? null : merged ? "merged" : done ? "done" : null;
  const gitRow = git?.worktrees.find((g) => g.id === wt.id);
  return {
    id: wt.id,
    kind: "worktree",
    name: worktreeLabel(wt),
    projectId: wt.projectId,
    baseId: gitRow?.baseWorktreeId ?? null,
    ahead: gitRow?.ahead ?? 0,
    behind: gitRow?.behind ?? 0,
    pr,
    finished,
    terminals: wtSessions.filter(isLiveTerminal).length,
    drafts: wtSessions.filter(isLiveDraft).length,
    branch: wt.branch,
    gitKnown: typeof gitRow?.behind === "number",
    ...(gitRow?.error ? { gitError: gitRow.error } : {}),
  };
}

function buildMainPlace(
  project: Project | undefined,
  projectId: string,
  git: ProjectMapGit | undefined,
  sessions: Session[],
): MapPlace {
  const directSessions = sessions.filter((s) => s.projectId === projectId && !s.worktreeId && !s.vibeId);
  const noGit = project ? !project.isGit : git ? !git.isGit : false;
  return {
    id: `main:${projectId}`,
    kind: "main",
    name: noGit ? (project?.name ?? projectId) : (git?.mainBranch ?? project?.defaultBranch ?? "main"),
    projectId,
    baseId: null,
    ahead: 0,
    behind: 0,
    pr: null,
    finished: null,
    terminals: directSessions.filter(isLiveTerminal).length,
    drafts: directSessions.filter(isLiveDraft).length,
  };
}

function buildKidIndex(agents: MapAgent[]): Map<string, MapAgent[]> {
  const kids = new Map<string, MapAgent[]>();
  for (const a of agents) {
    if (!a.parentId) continue;
    const list = kids.get(a.parentId);
    if (list) list.push(a);
    else kids.set(a.parentId, [a]);
  }
  return kids;
}

function isLinkedTo(
  a: MapAgent,
  byId: Map<string, MapAgent>,
  kids: Map<string, MapAgent[]>,
  predicate: (other: MapAgent) => boolean,
): boolean {
  if (a.parentId) {
    const p = byId.get(a.parentId);
    if (p && predicate(p)) return true;
  }
  for (const k of kids.get(a.id) ?? []) {
    if (predicate(k)) return true;
  }
  return false;
}

/** Build the pure `MapScene` for the active scope. */
export function buildMapScene(input: BuildMapSceneInput): MapScene {
  const {
    scope,
    projects,
    worktrees,
    sessions,
    sessionStates,
    gitByProject,
    spaces,
    vibes,
    showMerged,
    wholeProject = false,
    justMergedWorktreeIds,
    mergingWorktreeIds,
  } = input;

  const liveSessions = sessions.filter(isLiveAgent);
  const liveIds = new Set(liveSessions.map((s) => s.id));
  const allAgents = liveSessions.map((s) =>
    makeAgent(s, placeIdForSession(s), sessions, liveIds, sessionStates),
  );
  const agentById = new Map(allAgents.map((a) => [a.id, a]));
  const kidsById = buildKidIndex(allAgents);

  if (scope.kind === "space") {
    return buildSpaceScene(scope, projects, worktrees, sessions, gitByProject, spaces, vibes, allAgents, agentById, mergingWorktreeIds);
  }
  if (scope.kind === "vibe") {
    return buildVibeScene(scope, projects, vibes, allAgents, agentById, kidsById);
  }

  // Project scope
  const project = projects.find((p) => p.id === scope.id);
  const git = gitByProject[scope.id];
  const noGit = project ? !project.isGit : git ? !git.isGit : false;
  const mainPlace = buildMainPlace(project, scope.id, git, sessions);
  const allWtPlaces = noGit
    ? []
    : worktrees.filter((w) => w.projectId === scope.id).map((w) => buildWorktreePlace(w, sessions, git, mergingWorktreeIds));
  const finishedCount = allWtPlaces.filter((w) => w.finished !== null).length;

  const focusedWtId = !wholeProject ? scope.focus?.worktreeId : undefined;
  const visibleWts = allWtPlaces.filter((w) => {
    if (showMerged || w.finished === null) return true;
    if (focusedWtId === w.id) return true;
    return allWtPlaces.some((other) => other.baseId === w.id && other.finished === null);
  });
  const visibleWtIds = new Set(visibleWts.map((w) => w.id));
  const openPlaceIds = new Set<string>([
    mainPlace.id,
    ...allWtPlaces.filter((w) => w.finished === null).map((w) => w.id),
  ]);

  const inBranchIds = new Set([mainPlace.id, ...visibleWtIds]);
  const ags = allAgents.filter((a) => a.session.projectId === scope.id && !a.session.vibeId && inBranchIds.has(a.placeId));

  const gonePlaces = allWtPlaces.filter(
    (w) =>
      !visibleWtIds.has(w.id) &&
      (justMergedWorktreeIds?.has(w.id) ||
        allAgents.some(
          (a) =>
            a.placeId === w.id &&
            isLinkedTo(a, agentById, kidsById, (o) => openPlaceIds.has(o.placeId)),
        )),
  );
  const gonePlaceById = new Map(gonePlaces.map((w) => [w.id, w]));
  const goneAgents = allAgents
    .filter((a) => gonePlaceById.has(a.placeId))
    .map((a) => {
      const place = gonePlaceById.get(a.placeId);
      const doneMeta = place
        ? place.pr?.number
          ? `${place.branch ?? place.name} · #${place.pr.number}`
          : (place.branch ?? place.name)
        : undefined;
      return doneMeta ? { ...a, doneMeta } : a;
    });

  const inMapIds = new Set([...ags, ...goneAgents].map((a) => a.id));
  const groups: MapGroup[] = [];

  for (const v of vibes) {
    const vPlaceId = `vibe:${v.id}`;
    const vAgs = allAgents.filter(
      (a) => a.placeId === vPlaceId && isLinkedTo(a, agentById, kidsById, (o) => inMapIds.has(o.id)),
    );
    if (vAgs.length > 0) {
      groups.push({
        id: vPlaceId,
        kind: "vibe",
        name: v.name,
        icon: v.icon,
        projectId: "",
        baseId: null,
        ahead: 0,
        behind: 0,
        pr: null,
        finished: null,
        terminals: 0,
        drafts: 0,
        agents: vAgs,
      });
    }
  }

  for (const p of projects) {
    if (p.id === scope.id) continue;
    const pAgs = allAgents.filter(
      (a) =>
        a.session.projectId === p.id &&
        !a.session.vibeId &&
        isLinkedTo(a, agentById, kidsById, (o) => inMapIds.has(o.id)),
    );
    if (pAgs.length > 0) {
      groups.push({
        id: `x:${p.id}`,
        kind: "project",
        name: p.name,
        projectId: p.id,
        baseId: null,
        ahead: 0,
        behind: 0,
        pr: null,
        finished: null,
        terminals: 0,
        drafts: 0,
        agents: pAgs,
      });
    }
  }

  if (goneAgents.length > 0) {
    groups.push({
      id: "x:done",
      kind: "done",
      name: "Merged and done",
      projectId: scope.id,
      baseId: null,
      ahead: 0,
      behind: 0,
      pr: null,
      finished: "done",
      terminals: 0,
      drafts: 0,
      agents: goneAgents,
    });
  }

  const line: MapLine = {
    projectId: scope.id,
    mainPlaceId: mainPlace.id,
    noGit,
    places: [mainPlace, ...visibleWts],
    agents: ags,
  };

  return {
    lines: [line],
    groups,
    allAgents: [...ags, ...groups.flatMap((g) => g.agents)],
    finishedCount,
  };
}

function buildSpaceScene(
  scope: MapScope,
  projects: Project[],
  worktrees: Worktree[],
  sessions: Session[],
  gitByProject: Record<string, ProjectMapGit | undefined>,
  spaces: Space[],
  vibes: Vibe[],
  allAgents: MapAgent[],
  agentById: Map<string, MapAgent>,
  mergingWorktreeIds: ReadonlySet<string> | undefined,
): MapScene {
  const space = spaces.find((s) => s.id === scope.id);
  if (!space) return { lines: [], groups: [], allAgents: [], finishedCount: 0 };

  const spaceAgentIds = new Set<string>();
  for (const m of space.members) {
    if (m.kind === "session" && m.sessionId && agentById.has(m.sessionId)) {
      spaceAgentIds.add(m.sessionId);
    } else if (m.kind !== "session") {
      for (const a of allAgents) {
        if (ruleCovers(m, a.session)) spaceAgentIds.add(a.id);
      }
    }
  }

  const spaceAgents = allAgents.filter((a) => spaceAgentIds.has(a.id) && !a.session.vibeId);
  const spaceVibeAgents = allAgents.filter((a) => spaceAgentIds.has(a.id) && !!a.session.vibeId);
  const pids = projectsInScope(scope, worktrees, sessions, spaces);

  const lines: MapLine[] = [];

  for (const pid of pids) {
    const project = projects.find((p) => p.id === pid);
    const git = gitByProject[pid];
    const noGit = project ? !project.isGit : git ? !git.isGit : false;
    const mainPlace = buildMainPlace(project, pid, git, sessions);
    const allWtPlaces = noGit
      ? []
      : worktrees.filter((w) => w.projectId === pid).map((w) => buildWorktreePlace(w, sessions, git, mergingWorktreeIds));

    const projectAgents = spaceAgents.filter((a) => a.session.projectId === pid);
    const ruleWtIds = new Set(
      space.members
        .filter((m) => (m.kind === "worktree" || (m.kind === "folder" && m.baseKind === "worktree")) && m.baseId)
        .map((m) => m.baseId!),
    );

    const wts = allWtPlaces.filter(
      (w) => projectAgents.some((a) => a.placeId === w.id) || ruleWtIds.has(w.id),
    );

    const visiblePlaceIds = new Set([mainPlace.id, ...wts.map((w) => w.id)]);
    lines.push({
      projectId: pid,
      mainPlaceId: mainPlace.id,
      noGit,
      places: [mainPlace, ...wts],
      agents: projectAgents.filter((a) => visiblePlaceIds.has(a.placeId)),
    });
  }

  const groups: MapGroup[] = [];
  for (const v of vibes) {
    const vPlaceId = `vibe:${v.id}`;
    const vAgs = spaceVibeAgents.filter((a) => a.placeId === vPlaceId);
    if (vAgs.length > 0) {
      groups.push({
        id: vPlaceId,
        kind: "vibe",
        name: v.name,
        icon: v.icon,
        projectId: "",
        baseId: null,
        ahead: 0,
        behind: 0,
        pr: null,
        finished: null,
        terminals: 0,
        drafts: 0,
        agents: vAgs,
      });
    }
  }

  return {
    lines,
    groups,
    allAgents: [...lines.flatMap((l) => l.agents), ...groups.flatMap((g) => g.agents)],
    finishedCount: 0,
  };
}

function buildVibeScene(
  scope: MapScope,
  projects: Project[],
  vibes: Vibe[],
  allAgents: MapAgent[],
  agentById: Map<string, MapAgent>,
  kidsById: Map<string, MapAgent[]>,
): MapScene {
  const vibe = vibes.find((v) => v.id === scope.id);
  const vibePlaceId = `vibe:${scope.id}`;
  const ags = allAgents.filter((a) => a.placeId === vibePlaceId);

  const ledIds = new Set<string>();
  const walk = (id: string) => {
    for (const k of kidsById.get(id) ?? []) {
      if (!ledIds.has(k.id)) {
        ledIds.add(k.id);
        walk(k.id);
      }
    }
  };
  for (const a of ags) walk(a.id);

  const groups: MapGroup[] = [];
  for (const p of projects) {
    const pAgs = [...ledIds]
      .map((id) => agentById.get(id))
      .filter((a): a is MapAgent => !!a && a.session.projectId === p.id && !a.session.vibeId);
    if (pAgs.length > 0) {
      groups.push({
        id: `x:${p.id}`,
        kind: "project",
        name: p.name,
        projectId: p.id,
        baseId: null,
        ahead: 0,
        behind: 0,
        pr: null,
        finished: null,
        terminals: 0,
        drafts: 0,
        agents: pAgs,
      });
    }
  }

  const vibePlace: MapPlace = {
    id: vibePlaceId,
    kind: "vibe",
    name: vibe?.name ?? "Vibe",
    projectId: "",
    baseId: null,
    ahead: 0,
    behind: 0,
    pr: null,
    finished: null,
    terminals: 0,
    drafts: 0,
  };

  return {
    lines: [
      {
        projectId: "",
        mainPlaceId: vibePlaceId,
        noGit: true,
        places: [vibePlace],
        agents: ags,
      },
    ],
    groups,
    allAgents: [...ags, ...groups.flatMap((g) => g.agents)],
    finishedCount: 0,
  };
}
