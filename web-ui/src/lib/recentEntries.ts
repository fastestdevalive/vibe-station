import type { Session, SessionState } from "@/api/types";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionNeedsYou } from "@/lib/worktreeStatus";

/**
 * The sidebar's Recent list, grouped as the phone app's Home: one entry per worktree, per folder outside a
 * worktree, per direct agent thread (subagents included) and per Vibe. An agent in a worktree is never an entry.
 */
export type RecentKind = "worktree" | "folder" | "direct" | "vibe";

export interface RecentEntry {
  /** `wt:<id>` | `folder:<projectId>:<dir>` | `agent:<rootSessionId>` | `vibe:<id>` */
  id: string;
  kind: RecentKind;
  /** Worktree id, folder dir, root session id or Vibe id. */
  ref: string;
  /** The project of a worktree, folder or direct entry. */
  projectId: string | null;
  agents: Session[];
  /** The agent the entry opens: the most urgent, then the newest. */
  lead: Session;
  /** 0 needs you, 1 working, 2 the rest. */
  rank: number;
  at: number;
}

export interface RecentEntriesInput {
  /** Agents already filtered for the list (no drafts, done, archived, hidden or superseded). */
  agents: Session[];
  sessionStates: Record<string, SessionState>;
  parentOf: (s: Session) => string | null;
  /** The project a worktree belongs to. */
  worktreeProject: (worktreeId: string) => string | null;
}

const activity = (s: Session) => Date.parse(sessionActivityAt(s) ?? s.createdAt) || 0;

export function buildRecentEntries({ agents, sessionStates, parentOf, worktreeProject }: RecentEntriesInput): RecentEntry[] {
  const byId = new Map(agents.map((s) => [s.id, s]));
  const state = (s: Session) => sessionStates[s.id] ?? s.state;
  const needsYou = (s: Session) => sessionNeedsYou(s, { [s.id]: state(s) });
  const working = (s: Session) => state(s) === "working" || state(s) === "not_started";
  const urgency = (s: Session) =>
    needsYou(s) ? 0 : working(s) ? 1 : state(s) === "done" || state(s) === "exited" ? 3 : 2;

  // A direct agent: outside any worktree, Vibe and folder.
  const isDirect = (s: Session) => !s.vibeId && !s.worktreeId && !s.dir;
  const rootOf = (s: Session) => {
    let cur = s;
    const seen = new Set<string>();
    while (!seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = byId.get(parentOf(cur) ?? "");
      if (!parent || !isDirect(parent)) break;
      cur = parent;
    }
    return cur;
  };

  const groups = new Map<string, Pick<RecentEntry, "id" | "kind" | "ref" | "projectId" | "agents">>();
  const add = (kind: RecentKind, key: string, ref: string, projectId: string | null, s: Session) => {
    const id = `${key}:${ref}`;
    const group = groups.get(id);
    if (group) group.agents.push(s);
    else groups.set(id, { id, kind, ref, projectId, agents: [s] });
  };
  for (const s of agents) {
    if (s.vibeId) add("vibe", "vibe", s.vibeId, null, s);
    else if (s.worktreeId) add("worktree", "wt", s.worktreeId, worktreeProject(s.worktreeId), s);
    else if (s.dir) add("folder", `folder:${s.projectId}`, s.dir, s.projectId ?? null, s);
    else add("direct", "agent", rootOf(s).id, s.projectId ?? null, s);
  }

  return [...groups.values()].map((g) => ({
    ...g,
    lead: [...g.agents].sort((a, b) => urgency(a) - urgency(b) || activity(b) - activity(a))[0]!,
    rank: g.agents.some(needsYou) ? 0 : g.agents.some(working) ? 1 : 2,
    at: Math.max(...g.agents.map(activity)),
  }));
}
