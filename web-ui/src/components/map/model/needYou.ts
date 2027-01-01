/** The agents on the map that wait for the user, grouped as the "need you" menu lists them. */
import type { PrStatus, Vibe, Project, Session, Worktree } from "@/api/types";
import { worktreeLabel } from "@/lib/sessionLabel";
import { worktreePrStatus } from "@/lib/statusColor";
import type { MapAgent } from "./types";

export type NeedGroup =
  | { kind: "worktree"; id: string; title: string; pr: PrStatus | null; agents: MapAgent[] }
  | { kind: "direct"; id: string; title: string; agents: MapAgent[] }
  | { kind: "vibe"; id: string; title: string; vibe: Pick<Vibe, "name" | "icon">; agents: MapAgent[] };

const ORDER = { worktree: 0, direct: 1, vibe: 2 } as const;

/**
 * Only agents drawn on this map are passed in, with `needsYou` already decided by the one rule (`sessionNeedsYou`).
 * Worktrees first, then direct agents (per project and folder), then Vibes.
 */
export function groupNeedYou(
  agents: MapAgent[],
  data: { worktrees: Worktree[]; projects: Project[]; vibes: Vibe[]; sessions: Session[] },
): NeedGroup[] {
  const waiting = agents.filter((a) => a.needsYou);
  // With more than one project on the map, "Direct agents" says whose.
  const projectIds = new Set(agents.filter((a) => !a.session.vibeId).map((a) => a.session.projectId));
  const groups = new Map<string, NeedGroup>();
  for (const agent of waiting) {
    const s = agent.session;
    let group: NeedGroup;
    if (s.vibeId) {
      const vibe = data.vibes.find((v) => v.id === s.vibeId) ?? { name: "Vibe", icon: "" };
      group = { kind: "vibe", id: `vibe:${s.vibeId}`, title: vibe.name, vibe, agents: [] };
    } else if (s.worktreeId) {
      const wt = data.worktrees.find((w) => w.id === s.worktreeId);
      const own = data.sessions.filter((x) => x.worktreeId === s.worktreeId);
      group = {
        kind: "worktree",
        id: s.worktreeId,
        title: wt ? worktreeLabel(wt) : s.worktreeId,
        pr: wt ? worktreePrStatus(own, wt.branch) : null,
        agents: [],
      };
    } else {
      const project = projectIds.size > 1 ? data.projects.find((p) => p.id === s.projectId)?.name : undefined;
      const title = ["Direct agents", project, agent.dir ? `/${agent.dir}` : undefined].filter(Boolean).join(" · ");
      group = { kind: "direct", id: `direct:${s.projectId}:${agent.dir}`, title, agents: [] };
    }
    const existing = groups.get(group.id) ?? group;
    existing.agents.push(agent);
    groups.set(existing.id, existing);
  }
  return [...groups.values()].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}
