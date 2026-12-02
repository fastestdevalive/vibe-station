import type { PrStatus, Project, Session, SessionState, Worktree } from "@/api/types";
import { bucketForRollup, type DashboardBucket } from "@/lib/bucketForRollup";
import { sessionActivityAt, sortByActivity } from "@/lib/sessionActivity";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { excludeSuperseded } from "@/lib/sessionVisibility";
import { worktreePrStatus } from "@/lib/statusColor";
import {
  sessionStatus,
  worktreeRolledUpStatus,
  type WorktreeRolledUpStatus,
} from "@/lib/worktreeStatus";

/**
 * Worktrees-grouping dashboard model (Decision 12): one card per worktree plus
 * one per direct agent, pure and React-free. Colour/bucket rules are the
 * existing ones (`worktreeRolledUpStatus` + `worktreePrStatus` ->
 * `bucketForRollup`); this module only decides WHICH agents feed a card.
 */
export type CardBucket = DashboardBucket;

export interface WorktreeCardModel {
  /** `wt:${worktree.id}` | `direct:${session.id}` */
  key: string;
  kind: "worktree" | "direct";
  project: Project;
  worktree?: Worktree;
  /** Worktree name/branch, or the agent label for a direct card. */
  title: string;
  /** "project / branch" for a worktree card, "project" for a direct one. */
  subtitle: string;
  /** Filtered agents, ordered: needs-you, working, then the rest, newest first.
   *  Each carries its LIVE state in `state` (`sessionStates[id] ?? state`), so a
   *  card is self-contained and never needs the live map again. */
  agents: Session[];
  rolled: WorktreeRolledUpStatus;
  /** Branch-guarded PR of the worktree; always null on a direct card. */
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

  const live = excludeSuperseded(i.sessions.filter((s) => s.archivedAt == null)).map((s) => {
    const state = resolvedState(s, i.sessionStates);
    return state === s.state ? s : { ...s, state };
  });
  const keep = (s: Session) =>
    s.type === "agent" && resolvedState(s, i.sessionStates) !== "drafting";

  const cards: WorktreeCardModel[] = [];

  for (const wt of i.worktrees) {
    const project = visibleProject(wt.projectId);
    if (!project) continue;
    const agents = live.filter((s) => s.worktreeId === wt.id && keep(s));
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

  for (const s of live) {
    if (s.worktreeId != null || !keep(s)) continue;
    const project = visibleProject(s.projectId);
    if (!project) continue;
    const rolled = sessionStatus(resolvedState(s, i.sessionStates));
    cards.push({
      key: `direct:${s.id}`,
      kind: "direct",
      project,
      title: sessionLabel(s),
      subtitle: project.name,
      agents: [s],
      rolled,
      pr: null,
      bucket: bucketForRollup(rolled, null),
      activityAt: sessionActivityAt(s),
    });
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
