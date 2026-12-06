import type { PrStatus, Project, Session, SessionState, Worktree } from "@/api/types";
import type { SessionBuckets } from "@/lib/sessionBuckets";
import { bucketForRollup, type DashboardBucket } from "@/lib/bucketForRollup";
import { sessionActivityAt, sortByActivity } from "@/lib/sessionActivity";
import { worktreeLabel } from "@/lib/sessionLabel";
import { excludeSuperseded } from "@/lib/sessionVisibility";
import { worktreePrStatus } from "@/lib/statusColor";
import {
  worktreeRolledUpStatus,
  type WorktreeRolledUpStatus,
} from "@/lib/worktreeStatus";

/**
 * Worktrees-grouping dashboard model: one card per worktree plus one PROJECT
 * card per project with >=1 live direct agent, pure and React-free.
 * Colour/bucket rules are the existing ones (`worktreeRolledUpStatus` +
 * `worktreePrStatus` -> `bucketForRollup`).
 */
export type CardBucket = DashboardBucket;

export interface WorktreeCardModel {
  /** `wt:${worktree.id}` | `proj:${project.id}` */
  key: string;
  kind: "worktree" | "project";
  project: Project;
  worktree?: Worktree;
  /** Worktree name/branch, or the project name for a project card. */
  title: string;
  /** "project / branch" for a worktree card, "project" for a project card. */
  subtitle: string;
  /** Filtered agents, ordered: needs-you, working, then the rest, newest first.
   *  Each carries its LIVE state in `state` (`sessionStates[id] ?? state`), so a
   *  card is self-contained and never needs the live map again. */
  agents: Session[];
  rolled: WorktreeRolledUpStatus;
  /** Branch-guarded PR of the worktree; always null on a project card. */
  pr: PrStatus | null;
  bucket: CardBucket;
  activityAt: string | null;
}

export interface BuildWorktreeCardsInput {
  projects: Project[];
  worktrees: Worktree[];
  sessions: Session[];
  sessionStates: Record<string, SessionState>;
  projectFilter?: string;
  /** Include project cards for direct agents (default true; Overview passes false). */
  includeProjectCards?: boolean;
}

function resolvedState(s: Session, live: Record<string, SessionState>): SessionState {
  return live[s.id] ?? s.state;
}

/** 0 = needs-you, 1 = working/starting, 2 = everything else. */
function agentOrderRank(state: SessionState): number {
  if (state === "waiting_for_human") return 0;
  if (state === "working" || state === "not_started") return 1;
  return 2;
}

function orderAgents(agents: Session[], live: Record<string, SessionState>): Session[] {
  const newest = sortByActivity(agents, sessionActivityAt);
  return newest
    .map((s, i) => ({ s, i, r: agentOrderRank(resolvedState(s, live)) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.s);
}

function newestActivity(agents: Session[]): string | null {
  const top = sortByActivity(agents, sessionActivityAt)[0];
  return top ? sessionActivityAt(top) : null;
}

function liveAgents(sessions: Session[], sessionStates: Record<string, SessionState>): Session[] {
  return excludeSuperseded(sessions.filter((s) => s.archivedAt == null))
    .map((s) => {
      const state = resolvedState(s, sessionStates);
      return state === s.state ? s : { ...s, state };
    })
    .filter((s) => s.type === "agent" && resolvedState(s, sessionStates) !== "drafting");
}

/**
 * Live direct (worktree-less) agents for one project, ordered needs-you,
 * working, newest. Drafts, terminals, archived and superseded sessions are
 * excluded.
 */
export function directAgentsOf(
  sessions: Session[],
  sessionStates: Record<string, SessionState>,
  projectId: string,
): Session[] {
  const agents = liveAgents(sessions, sessionStates).filter(
    (s) => s.worktreeId == null && s.projectId === projectId,
  );
  return orderAgents(agents, sessionStates);
}

/**
 * Filter order (docs/STATUS-INDICATORS.md): archived -> superseded -> drafts ->
 * terminals -> hidden projects (-> project filter). A card with no agent left
 * is skipped.
 */
export function buildWorktreeCards(i: BuildWorktreeCardsInput): WorktreeCardModel[] {
  const projectById = new Map(i.projects.map((p) => [p.id, p]));
  const visibleProject = (id: string | null | undefined): Project | undefined => {
    if (!id) return undefined;
    const p = projectById.get(id);
    if (!p || p.hidden) return undefined;
    if (i.projectFilter != null && p.id !== i.projectFilter) return undefined;
    return p;
  };

  const live = liveAgents(i.sessions, i.sessionStates);
  const cards: WorktreeCardModel[] = [];

  for (const wt of i.worktrees) {
    const project = visibleProject(wt.projectId);
    if (!project) continue;
    const agents = live.filter((s) => s.worktreeId === wt.id);
    if (agents.length === 0) continue;
    const rolled = worktreeRolledUpStatus(agents, i.sessionStates);
    // PR is read off the worktree's isMain session, which may be archived or
    // not an agent; resolve it from every session of the worktree.
    const pr = worktreePrStatus(
      i.sessions.filter((s) => s.worktreeId === wt.id),
      wt.branch,
    );
    cards.push({
      key: `wt:${wt.id}`,
      kind: "worktree",
      project,
      worktree: wt,
      title: worktreeLabel(wt),
      subtitle: `${project.name} / ${wt.branch}`,
      agents: orderAgents(agents, i.sessionStates),
      rolled,
      pr,
      bucket: bucketForRollup(rolled, pr),
      activityAt: newestActivity(agents),
    });
  }

  if (i.includeProjectCards !== false) {
    const directByProject = new Map<string, Session[]>();
    for (const s of live) {
      if (s.worktreeId != null || !s.projectId) continue;
      if (!visibleProject(s.projectId)) continue;
      const list = directByProject.get(s.projectId) ?? [];
      list.push(s);
      directByProject.set(s.projectId, list);
    }
    for (const [projectId, projAgents] of directByProject) {
      const project = projectById.get(projectId)!;
      const ordered = orderAgents(projAgents, i.sessionStates);
      const rolled = worktreeRolledUpStatus(ordered, i.sessionStates);
      cards.push({
        key: `proj:${project.id}`,
        kind: "project",
        project,
        title: project.name,
        subtitle: project.name,
        agents: ordered,
        rolled,
        pr: null,
        bucket: bucketForRollup(rolled, null),
        activityAt: newestActivity(ordered),
      });
    }
  }

  return cards;
}

/** Cards per bucket, each list newest-activity first. */
export function bucketCards(cards: WorktreeCardModel[]): Record<CardBucket, WorktreeCardModel[]> {
  const out: Record<CardBucket, WorktreeCardModel[]> = {
    working: [],
    "needs-you": [],
    idle: [],
    pr: [],
    finished: [],
  };
  for (const c of cards) out[c.bucket].push(c);
  for (const k of Object.keys(out) as CardBucket[]) {
    out[k] = sortByActivity(out[k], (c) => c.activityAt);
  }
  return out;
}

/** A card NOT in the needs-you bucket that still holds an agent waiting on the user. */
export function isNeedsYouElsewhere(card: WorktreeCardModel): boolean {
  return card.bucket !== "needs-you" && card.agents.some((a) => a.state === "waiting_for_human");
}

/** Cards NOT in the needs-you bucket that still hold an agent waiting on the user. */
export function needsYouElsewhere(cards: WorktreeCardModel[]): number {
  return cards.filter(isNeedsYouElsewhere).length;
}

/** Agents-mode count of `waiting_for_human` agents sitting in columns other than `needsYou`
 *  (PR created / Working / Idle, and Finished only when `showFinished` is on). */
export function needsYouElsewhereAgents(
  buckets: SessionBuckets,
  sessionStates: Record<string, SessionState>,
  showFinished: boolean,
): number {
  const others = showFinished
    ? [...buckets.working, ...buckets.idle, ...buckets.pr, ...buckets.finished]
    : [...buckets.working, ...buckets.idle, ...buckets.pr];
  return others.filter((s) => (sessionStates[s.id] ?? s.state) === "waiting_for_human").length;
}
