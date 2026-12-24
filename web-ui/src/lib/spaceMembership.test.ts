import { describe, expect, it } from "vitest";
import type { Session, SpaceMember } from "@/api/types";
import { canRemoveMember, coveringMember, spaceAgentCount, spaceDropFor, spaceNeedsYou, spaceSessionIds } from "./spaceMembership";
import { vibeRollup } from "@/store/vibesStore";
import { isUnread } from "./unread";

const s = (id: string, over: Partial<Session> = {}) =>
  ({ id, type: "agent", worktreeId: "wt-1", projectId: "p", dir: "", ...over }) as Session;
const member = (over: Partial<SpaceMember>): SpaceMember => ({
  id: "m1",
  kind: "session",
  position: 1,
  addedAt: "",
  ...over,
});
const none = { shift: false, alt: false };

describe("spaceMembership", () => {
  const sessions = [s("a", { dir: "docs/api" }), s("b", { dir: "docsite" }), s("t", { type: "terminal", dir: "docs" })];
  const folder = member({ kind: "folder", baseKind: "worktree", baseId: "wt-1", dir: "docs" });

  it("a folder rule covers agents in the folder and below, not look-alike names or terminals", () => {
    expect(spaceSessionIds({ members: [folder] }, sessions)).toEqual(["a"]);
    expect(coveringMember({ members: [folder] }, { kind: "session", sessionId: "a" }, sessions)).toBe(folder);
    expect(coveringMember({ members: [folder] }, { kind: "session", sessionId: "b" }, sessions)).toBeNull();
  });

  it("counts a Rich Chat approval as needing you, and no archived chat", () => {
    const chats = [
      s("approval", { vibeId: "v", state: "working", pendingApprovals: 1 }),
      s("idle-turn", { vibeId: "v", state: "waiting_for_human" }),
      s("busy", { vibeId: "v", state: "working" }),
      s("old", { vibeId: "v", state: "waiting_for_human", archivedAt: "2026-01-01" }),
    ];
    const members = chats.map((c, i) => member({ id: `m${i}`, sessionId: c.id, position: i }));
    expect(spaceNeedsYou({ members }, chats, {})).toBe(2);
    expect(vibeRollup("v", chats, {}).needsYou).toBe(2);
  });

  it("counts agents only, though a hand-added terminal stays a member", () => {
    const space = { members: [member({ sessionId: "a" }), member({ id: "m2", sessionId: "t", position: 2 })] };
    expect(spaceAgentCount(space, sessions)).toBe(1);
    expect(spaceSessionIds(space, sessions)).toHaveLength(2);
  });

  it("maps drags: shift = whole worktree, alt = just today's agents, projects refused", () => {
    expect(spaceDropFor({ kind: "session", sessionId: "a" }, sessions, { shift: true, alt: false })).toEqual({
      kind: "members",
      members: [{ kind: "worktree", baseKind: "worktree", baseId: "wt-1" }],
    });
    expect(spaceDropFor({ kind: "worktree", worktreeId: "wt-1" }, sessions, { shift: false, alt: true })).toEqual({
      kind: "members",
      members: [
        { kind: "session", sessionId: "a" },
        { kind: "session", sessionId: "b" },
      ],
    });
    expect(spaceDropFor({ kind: "project", projectId: "p" }, sessions, none)).toEqual({
      kind: "refused",
      reason: "project",
    });
  });

  it("unread only when a turn ended after the last view", () => {
    expect(isUnread({ type: "agent", lastTurnEndedAt: null, lastViewedAt: null })).toBe(false);
    expect(isUnread({ type: "agent", lastTurnEndedAt: "2026-01-02T00:00:00Z" })).toBe(true);
    expect(
      isUnread({ type: "agent", lastTurnEndedAt: "2026-01-02T00:00:00Z", lastViewedAt: "2026-01-03T00:00:00Z" }),
    ).toBe(false);
  });
});

describe("canRemoveMember", () => {
  it("refuses an added agent that a rule also covers: removing its row would do nothing", () => {
    const row = member({ sessionId: "a" });
    const rule = member({ id: "m2", kind: "worktree", baseKind: "worktree", baseId: "wt-1" });
    expect(canRemoveMember(row, [row], s("a"))).toBe(true);
    expect(canRemoveMember(row, [row, rule], s("a"))).toBe(false);
    expect(canRemoveMember(rule, [row, rule], s("a"))).toBe(true);
  });
});
