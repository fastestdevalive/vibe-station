/**
 * Pure Space membership rules, mirroring `rust/vst-spaces/src/membership.rs`: what a rule covers, who is
 * in a space, and what a drag would add. Used by the spaces UI, its drop handlers and the mock.
 */
import type { NewSpaceMember, Session, SessionState, Space, SpaceMember } from "@/api/types";
import type { DragSource, DropModifiers } from "@/components/dnd/types";
import { sessionNeedsYou } from "@/lib/worktreeStatus";

type MemberLike = Pick<SpaceMember, "kind" | "sessionId" | "baseKind" | "baseId" | "dir">;

/** True when `dir` is `rule` or a subfolder of it (`rule === ""` matches everything). */
export function dirMatchesPrefix(dir: string, rule: string): boolean {
  return rule === "" || dir === rule || dir.startsWith(`${rule}/`);
}

/** Whether a worktree/folder rule member covers a session (session members cover nothing). */
export function ruleCovers(rule: MemberLike, s: Session): boolean {
  if (rule.kind === "worktree") return !!rule.baseId && s.worktreeId === rule.baseId;
  if (rule.kind !== "folder" || !rule.baseId) return false;
  const inBase =
    rule.baseKind === "worktree" ? s.worktreeId === rule.baseId : !s.worktreeId && s.projectId === rule.baseId;
  return inBase && dirMatchesPrefix(s.dir ?? "", rule.dir ?? "");
}

const isCurrent = (s: Session) => !s.supersededBy && !s.archivedAt;

/** Ids of every session in a space (direct rows plus rule-covered), in member order, without duplicates. */
export function spaceSessionIds(space: Pick<Space, "members">, sessions: Session[]): string[] {
  const out = new Set<string>();
  const members = [...space.members].sort((a, b) => a.position - b.position);
  for (const m of members) if (m.kind === "session" && m.sessionId) out.add(m.sessionId);
  // Rules are re-evaluated here so a session created before the next `space:members` still counts.
  for (const m of members) {
    if (m.kind === "session") continue;
    for (const s of sessions) if (s.type === "agent" && isCurrent(s) && ruleCovers(m, s)) out.add(s.id);
  }
  return [...out];
}

/** How many of a space's members are agents (terminals are members, not agents). */
export function spaceAgentCount(space: Pick<Space, "members">, sessions: Session[]): number {
  const ids = new Set(spaceSessionIds(space, sessions));
  return sessions.filter((s) => ids.has(s.id) && s.type === "agent" && isCurrent(s)).length;
}

/** Members of a space waiting for the user (badge count; live states win over the row's). */
export function spaceNeedsYou(
  space: Pick<Space, "members">,
  sessions: Session[],
  sessionStates: Record<string, SessionState>,
): number {
  const ids = new Set(spaceSessionIds(space, sessions));
  return sessions.filter((s) => ids.has(s.id) && isCurrent(s) && sessionNeedsYou(s, sessionStates)).length;
}

/**
 * The member that already provides `candidate` (the exact row, or a rule covering it); null when adding
 * would change the space.
 */
export function coveringMember(
  space: Pick<Space, "members">,
  candidate: NewSpaceMember,
  sessions: Session[],
): SpaceMember | null {
  const rows = space.members.filter((m) => !m.id.startsWith("rule:"));
  if (candidate.kind === "session") {
    const exact = rows.find((m) => m.kind === "session" && m.sessionId === candidate.sessionId);
    if (exact) return exact;
    const s = sessions.find((x) => x.id === candidate.sessionId);
    return (s && rows.find((m) => ruleCovers(m, s))) || null;
  }
  return (
    rows.find((m) => {
      if (m.kind === "worktree") return m.baseId === candidate.baseId;
      if (m.kind !== "folder" || candidate.kind !== "folder") return false;
      return (
        m.baseKind === candidate.baseKind &&
        m.baseId === candidate.baseId &&
        dirMatchesPrefix(candidate.dir ?? "", m.dir ?? "")
      );
    }) ?? null
  );
}

/**
 * A rule-joined session has no row of its own, so it cannot be removed (`409 member_via_rule`). One with a row that a
 * worktree or folder rule also covers would stay after removal, so it cannot either.
 */
export function canRemoveMember(m: SpaceMember, members: SpaceMember[] = [], session?: Session): boolean {
  if (m.kind !== "session") return true;
  return !m.id.startsWith("rule:") && !(session && members.some((r) => ruleCovers(r, session)));
}

/** What dropping something on a space does. */
export type SpaceDrop =
  | { kind: "members"; members: NewSpaceMember[] }
  /** A terminal/file/diff tab joins the space's layout only, never as a member. */
  | { kind: "layout" }
  | { kind: "refused"; reason: "project" | "dashboard" | "not-addable" };

/**
 * Map a drag source to a space drop. ⇧ on an agent = its whole worktree; ⌥ on a worktree or folder =
 * just today's agents.
 */
export function spaceDropFor(source: DragSource, sessions: Session[], mods: DropModifiers): SpaceDrop {
  const sessionMember = (id: string): NewSpaceMember => ({ kind: "session", sessionId: id });
  const agentsOf = (rule: NewSpaceMember): SpaceDrop => ({
    kind: "members",
    members: sessions
      .filter((s) => s.type === "agent" && isCurrent(s) && ruleCovers(rule as MemberLike, s))
      .map((s) => sessionMember(s.id)),
  });
  const agent = (id: string): SpaceDrop => {
    const wt = sessions.find((s) => s.id === id)?.worktreeId;
    return {
      kind: "members",
      members: [mods.shift && wt ? { kind: "worktree", baseKind: "worktree", baseId: wt } : sessionMember(id)],
    };
  };
  switch (source.kind) {
    case "session":
      return agent(source.sessionId);
    case "worktree": {
      const rule: NewSpaceMember = { kind: "worktree", baseKind: "worktree", baseId: source.worktreeId };
      return mods.alt ? agentsOf(rule) : { kind: "members", members: [rule] };
    }
    case "folder": {
      const rule: NewSpaceMember = { kind: "folder", baseKind: source.baseKind, baseId: source.baseId, dir: source.dir };
      return mods.alt ? agentsOf(rule) : { kind: "members", members: [rule] };
    }
    case "tab":
      if (source.tab.kind === "agent") return agent(source.tab.sessionId as string);
      if (source.tab.kind === "dashboard" || source.tab.kind === "new-tab") {
        return { kind: "refused", reason: "dashboard" };
      }
      return { kind: "layout" };
    case "project":
      return { kind: "refused", reason: "project" };
    case "rail-tile":
      return { kind: "refused", reason: source.tile === "project" ? "project" : "not-addable" };
    default:
      return { kind: "refused", reason: "not-addable" };
  }
}

/** Initials for a space without an icon: first letters of two words, else the first two letters. */
export function spaceInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const s = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? "").slice(0, 2);
  return s.toUpperCase();
}
