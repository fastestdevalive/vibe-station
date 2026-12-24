/** Names and lookups shared by the space UI: places, members, the current snapshot of the stores. */
import type { NewSpaceMember, Session, Space, SpaceMember } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { ruleCovers } from "@/lib/spaceMembership";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export const getSessions = (): Session[] => useServerStore.getState().sessions;
export const getSpaceById = (id: string | null | undefined): Space | undefined =>
  useSpacesStore.getState().spaces.find((s) => s.id === id);

/** Sidebar/rail order; spaces the order does not know yet go last. */
export function orderedSpaces(spaces: Space[], order: string[] | undefined): Space[] {
  const rank = (id: string) => {
    const i = order?.indexOf(id) ?? -1;
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return [...spaces].sort((a, b) => rank(a.id) - rank(b.id));
}
export const getOrderedSpaces = (): Space[] =>
  orderedSpaces(useSpacesStore.getState().spaces, useWorkspaceStore.getState().sortOrders.spaces);

export function worktreeName(id: string): string {
  const w = useServerStore.getState().worktrees.find((x) => x.id === id);
  return w ? worktreeLabel(w) : "worktree";
}
export function projectName(id: string | null | undefined): string {
  return useServerStore.getState().projects.find((p) => p.id === id)?.name ?? "project";
}

/** A checkout or folder, short: `/dir`, the worktree's name, or the project's name. */
export function placeName(baseKind: string | undefined, baseId: string | undefined, dir?: string): string {
  if (dir) return `/${dir}`;
  if (!baseId) return "this place";
  return baseKind === "worktree" ? worktreeName(baseId) : projectName(baseId);
}

/** Where a session runs: `project · worktree|project root [/dir]`, or its Vibe. */
export function sessionPlace(s: Session): string {
  if (s.vibeId) return `Vibe · ${useVibesStore.getState().vibes.find((v) => v.id === s.vibeId)?.name ?? "Vibe"}`;
  const where = s.worktreeId ? worktreeName(s.worktreeId) : "project root";
  return `${projectName(s.projectId)} · ${where}${s.dir ? ` /${s.dir}` : ""}`;
}

export function agentName(id: string): string {
  const s = getSessions().find((x) => x.id === id);
  return s ? sessionLabel(s) : "Agent";
}

export function memberName(m: SpaceMember | NewSpaceMember): string {
  if (m.kind === "session") return agentName(m.sessionId ?? "");
  if (m.kind === "worktree") return worktreeName(m.baseId ?? "");
  return placeName(m.baseKind, m.baseId, m.dir);
}

/** Current agents a worktree/folder rule covers. */
export function ruleAgentIds(rule: NewSpaceMember, sessions: Session[] = getSessions()): string[] {
  return sessions
    .filter((s) => s.type === "agent" && !s.supersededBy && !s.archivedAt)
    .filter((s) => ruleCovers(rule as Parameters<typeof ruleCovers>[0], s))
    .map((s) => s.id);
}

/** The direct (removable) member row that provides a session: its own, else the rule covering it. */
export function providingMember(space: Space, sessionId: string): SpaceMember | undefined {
  const rows = space.members.filter((m) => !m.id.startsWith("rule:"));
  const own = rows.find((m) => m.kind === "session" && m.sessionId === sessionId);
  if (own) return own;
  const s = getSessions().find((x) => x.id === sessionId);
  return s ? rows.find((m) => ruleCovers(m, s)) : undefined;
}
