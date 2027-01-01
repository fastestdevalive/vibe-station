/*
 * What just happened, read from two drawings of the same map: a worktree grew, an agent appeared, an agent got
 * a lead, a commit landed, a PR was merged. The first drawing only fills the memory, so nothing moves on open.
 */
import type { MapScene } from "../model/types";
import type { Relation } from "../routing/arrows";

export type Change =
  | { kind: "grow"; placeId: string }
  | { kind: "appear"; agentId: string; placeId: string }
  | { kind: "lead"; agentId: string }
  | { kind: "commit"; placeId: string }
  | { kind: "behind"; placeId: string }
  | { kind: "merged"; placeId: string };

/** A PR that can still turn merged: "ready" and "merge" may both happen between two checks of a draft. */
export const isOpenPr = (state: string | null | undefined): boolean => state === "open" || state === "draft";

export interface SceneMemory {
  /** Ids that are not news: shown before, or already there when the map opened. */
  seen: Set<string>;
  pr: Map<string, string | null>;
  ahead: Map<string, number>;
  behind: Map<string, number>;
  lead: Map<string, string | null>;
}

/**
 * @param known every worktree and agent id the app knows of now; only read for the first drawing, so that
 * what a filter reveals later is not taken for new.
 */
export function sceneChanges(
  memory: SceneMemory | null,
  scene: MapScene,
  relations: Relation[],
  known: Iterable<string> = [],
): { memory: SceneMemory; changes: Change[] } {
  const next: SceneMemory = memory
    ? { seen: new Set(memory.seen), pr: new Map(memory.pr), ahead: new Map(memory.ahead), behind: new Map(memory.behind), lead: new Map(memory.lead) }
    : { seen: new Set(known), pr: new Map(), ahead: new Map(), behind: new Map(), lead: new Map() };
  const changes: Change[] = [];
  const fresh = (id: string) => !!memory && !next.seen.has(id);

  for (const place of scene.lines.flatMap((l) => l.places)) {
    if (place.kind !== "worktree") continue;
    if (fresh(place.id)) changes.push({ kind: "grow", placeId: place.id });
    const state = place.pr?.state ?? null;
    if (isOpenPr(next.pr.get(place.id)) && state === "merged") changes.push({ kind: "merged", placeId: place.id });
    next.pr.set(place.id, state);
    // Until git has answered, 0 commits is only a guess.
    if (place.gitKnown !== false) {
      const before = next.ahead.get(place.id);
      if (memory && before !== undefined && place.ahead > before) changes.push({ kind: "commit", placeId: place.id });
      next.ahead.set(place.id, place.ahead);
      const was = next.behind.get(place.id);
      if (memory && was !== undefined && place.behind > was) changes.push({ kind: "behind", placeId: place.id });
      next.behind.set(place.id, place.behind);
    }
    next.seen.add(place.id);
  }

  const leads = new Map(relations.map((r) => [r.childId, r.lead.id ?? r.lead.name]));
  for (const agent of scene.allAgents) {
    const lead = leads.get(agent.id) ?? null;
    const isNew = fresh(agent.id);
    if (isNew) changes.push({ kind: "appear", agentId: agent.id, placeId: agent.placeId });
    const had = next.lead.get(agent.id);
    if (memory && lead && (isNew || (had !== undefined && had !== lead))) changes.push({ kind: "lead", agentId: agent.id });
    next.lead.set(agent.id, lead);
    next.seen.add(agent.id);
  }
  return { memory: next, changes };
}
