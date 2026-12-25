/**
 * Where an agent works, relative to the chat that shows it. One pure rule set, formatted by the agent chips
 * (`useLocationHint`) and drawn by the spawned-agents tree, so the two cannot disagree.
 */
import type { Project, Session, Worktree } from "@/api/types";
import type { Vibe } from "@/api/types";

export interface AgentPlace {
  worktreeId: string | null;
  projectId: string | null;
  vibeId?: string | null;
  dir?: string | null;
  /** Snapshot fallbacks (a spawn record) for a worktree that is gone. */
  branch?: string | null;
  worktreeName?: string | null;
}

export interface LocationContext {
  worktrees: Worktree[];
  projects: Project[];
  vibes: Vibe[];
}

export type LocationPart =
  /** `direct`: the agent is known to work in the project itself, in no worktree. */
  | { kind: "project"; projectId: string; text: string; direct?: boolean }
  | { kind: "worktree"; text: string }
  | { kind: "folder"; text: string }
  | { kind: "vibe"; text: string };

/** The one label of a worktree wherever a location is shown: its branch, else its name. */
function worktreeText(target: AgentPlace, ctx: LocationContext): string | null {
  const w = ctx.worktrees.find((x) => x.id === target.worktreeId);
  return (w ? w.branch || w.name : target.branch || target.worktreeName) || null;
}

/** Empty when the target is in the same place. A project or Vibe that no longer resolves is left out. */
export function agentLocation(target: AgentPlace, self: AgentPlace, ctx: LocationContext): LocationPart[] {
  const sameVibe = (target.vibeId ?? null) === (self.vibeId ?? null);
  if (sameVibe && target.worktreeId === self.worktreeId && target.projectId === self.projectId) {
    return (target.dir ?? "") === (self.dir ?? "") ? [] : [{ kind: "folder", text: target.dir || "root" }];
  }
  const projectPart = (direct?: boolean): LocationPart[] => {
    const p = ctx.projects.find((x) => x.id === target.projectId);
    return p ? [{ kind: "project", projectId: p.id, text: p.name, ...(direct ? { direct } : {}) }] : [];
  };
  if (target.worktreeId) {
    const text = worktreeText(target, ctx);
    const project = target.projectId !== self.projectId ? projectPart() : [];
    return text ? [...project, { kind: "worktree", text }] : project;
  }
  if (target.vibeId) {
    const vibe = ctx.vibes.find((v) => v.id === target.vibeId);
    return vibe ? [{ kind: "vibe", text: vibe.name }] : [];
  }
  return projectPart(true);
}

/** The one-line text the agent chips show. */
export function formatLocation(parts: LocationPart[]): string | null {
  if (parts.length === 0) return null;
  const [first] = parts;
  if (first!.kind === "project" && first!.direct) return `Direct agent, ${first!.text}`;
  return parts.map((p) => (p.kind === "vibe" ? `Vibe, ${p.text}` : p.text)).join(", ");
}

export interface SpawnedPlace extends AgentPlace {
  name: string | null;
  nameSource?: Session["nameSource"];
  isMain: boolean;
  createdNewWorktree?: boolean;
}

/**
 * The name and location of one spawned agent's row. `name` null means the location alone labels the row (an unnamed
 * main agent would otherwise read "main" next to its branch).
 */
export function spawnedAgentDisplay(
  target: SpawnedPlace,
  agentName: string,
  self: AgentPlace,
  ctx: LocationContext,
): { name: string | null; location: LocationPart[] } {
  const location = agentLocation(target, self, ctx);
  if (!location.some((p) => p.kind === "worktree")) return { name: agentName, location };
  if (target.createdNewWorktree) {
    const w = ctx.worktrees.find((x) => x.id === target.worktreeId);
    const custom = w ? w.name : target.worktreeName;
    const branch = w ? w.branch : target.branch;
    if (custom && custom !== branch) return { name: custom, location };
  }
  const unnamedMain = target.isMain && (!target.name || !target.nameSource || target.nameSource === "auto");
  return { name: unnamedMain ? null : agentName, location };
}
