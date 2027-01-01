/** Who an agent's lead is and where, in the words shown on lines, signs and labels. */
import type { Project, Session, Vibe, Worktree } from "@/api/types";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { sessionDir } from "@/lib/sessionDir";
import { placeIdForSession } from "../model/scope";

export interface Lead {
  /** null when the lead is archived, so there is nothing to go to. */
  id: string | null;
  name: string;
  /** Where the lead is, in words, seen from the agent. */
  where: string;
  /** Both work in the same place. */
  same: boolean;
}

export interface LeadContext {
  sessions: Session[];
  projects: Pick<Project, "id" | "name" | "isGit">[];
  worktrees: Pick<Worktree, "id" | "name" | "branch">[];
  vibes: Pick<Vibe, "id" | "name">[];
}

/** Where an agent is, in words, seen from another one. */
function whereIs(of: Session, from: Session, ctx: LeadContext): string {
  if (of.vibeId) return `in ${ctx.vibes.find((v) => v.id === of.vibeId)?.name ?? "a Vibe"}`;
  const project = ctx.projects.find((p) => p.id === of.projectId);
  const projectName = project?.name ?? of.projectId ?? "another project";
  if (of.projectId !== from.projectId) return `in ${projectName}`;
  if (of.worktreeId) {
    const wt = ctx.worktrees.find((w) => w.id === of.worktreeId);
    return `in ${wt ? worktreeLabel(wt) : of.worktreeId}`;
  }
  const dir = sessionDir(of);
  if (dir) return `in ${dir}`;
  return project && !project.isGit ? `in ${projectName}` : "on main";
}

const placeKey = (s: Session): string => `${placeIdForSession(s)}|${s.worktreeId ? "" : sessionDir(s)}`;

/** The lead of an agent, also when the map does not show it. */
export function leadOf(agent: Session, ctx: LeadContext): Lead | null {
  if (!agent.parentSessionId) return null;
  const id = resolveSupersededChain(agent.parentSessionId, ctx.sessions);
  const lead = ctx.sessions.find((s) => s.id === id);
  if (!lead || lead.id === agent.id || lead.state === "drafting") return null;
  const same = placeKey(lead) === placeKey(agent);
  if (lead.archivedAt || lead.supersededBy) return { id: null, name: sessionLabel(lead), where: "archived", same };
  return { id: lead.id, name: sessionLabel(lead), where: whereIs(lead, agent, ctx), same };
}

export const reportsText = (name: string, lead: Lead | null): string =>
  lead ? `${name} reports to ${lead.name}${lead.same ? "" : `, ${lead.where}`}` : `${name} reports to nobody`;

export const signText = (lead: Lead): string =>
  lead.where === "archived" ? `Lead: ${lead.name} (archived)` : `Lead: ${lead.name}, ${lead.where}`;
