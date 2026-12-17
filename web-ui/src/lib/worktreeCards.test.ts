import { describe, expect, it } from "vitest";
import type { PrStatus, Project, Session, SessionState, Worktree } from "@/api/types";
import {
  bucketCards,
  buildWorktreeCards,
  directAgentsOf,
  needsYouElsewhere,
} from "./worktreeCards";

const project = (o: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Proj",
  path: "/p",
  prefix: "P",
  isGit: true,
  createdAt: "2026-01-01T00:00:00Z",
  hidden: false,
  lspEnabled: false,
  ...o,
});
const worktree = (o: Partial<Worktree> = {}): Worktree => ({
  id: "wt1",
  projectId: "p1",
  branch: "feat/a",
  baseBranch: "main",
  createdAt: "2026-01-01T00:00:00Z",
  pinnedAt: null,
  hiddenAt: null,
  ...o,
  lspEnabled: o.lspEnabled ?? false,
});
const session = (id: string, o: Partial<Session> = {}): Session => ({
  id,
  worktreeId: "wt1",
  projectId: "p1",
  modeId: null,
  type: "agent",
  isMain: false,
  state: "idle",
  lifecycleState: "idle",
  tmuxName: id,
  createdAt: "2026-01-01T00:00:00Z",
  ...o,
});
const openPr = (branch: string): PrStatus => ({
  state: "open",
  number: 7,
  url: "https://example.test/pull/7",
  checkedAt: "2026-01-01T00:00:00Z",
  prBranch: branch,
});

function build(
  sessions: Session[],
  extra: {
    projects?: Project[];
    worktrees?: Worktree[];
    states?: Record<string, SessionState>;
    projectFilter?: string;
  } = {},
) {
  return buildWorktreeCards({
    projects: extra.projects ?? [project()],
    worktrees: extra.worktrees ?? [worktree()],
    sessions,
    sessionStates: extra.states ?? {},
    projectFilter: extra.projectFilter,
  });
}

describe("buildWorktreeCards", () => {
  it("drops archived, superseded, drafting and terminal sessions, in that spirit", () => {
    const cards = build([
      session("keep", { state: "idle" }),
      session("arch", { archivedAt: "2026-01-02T00:00:00Z", state: "working" }),
      session("old", { supersededBy: "keep", state: "working" }),
      session("draft", { state: "drafting" }),
      session("term", { type: "terminal", state: "working" }),
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.agents.map((a) => a.id)).toEqual(["keep"]);
    expect(cards[0]!.rolled).toBe("idle");
  });

  it("uses the live state map before the record state, and bakes it into the agents", () => {
    const [card] = build([session("a", { state: "idle" })], { states: { a: "working" } });
    expect(card!.rolled).toBe("working");
    expect(card!.bucket).toBe("working");
    expect(card!.agents[0]!.state).toBe("working");
  });

  it("skips a worktree whose agents are all filtered out", () => {
    const cards = build([
      session("t", { type: "terminal" }),
      session("d", { state: "drafting" }),
      session("x", { archivedAt: "2026-01-02T00:00:00Z" }),
    ]);
    expect(cards).toEqual([]);
  });

  it("gives every live direct agent its own card, with no PR", () => {
    const cards = build(
      [
        session("d1", { worktreeId: null, state: "waiting_for_human", name: "Helper" }),
        session("d2", { worktreeId: null, state: "working", isMain: true, pr: openPr("main") }),
        session("d3", { worktreeId: null, state: "drafting" }),
        session("d4", { worktreeId: null, type: "terminal", state: "working" }),
      ],
      { worktrees: [] },
    );
    expect(cards.map((c) => c.key)).toEqual(["agent:d1", "agent:d2"]);
    const [c] = cards;
    expect(c!.kind).toBe("direct");
    expect(c!.title).toBe("Helper");
    expect(c!.pr).toBeNull();
    expect(c!.worktree).toBeUndefined();
    expect(c!.subtitle).toBe("Proj");
    expect(c!.agents.map((a) => a.id)).toEqual(["d1"]);
    expect(cards.map((x) => x.bucket)).toEqual(["needs-you", "working"]);
  });

  it("leaves direct agents out when includeDirectAgents is false", () => {
    const cards = buildWorktreeCards({
      projects: [project()],
      worktrees: [worktree()],
      sessions: [session("a"), session("d", { worktreeId: null })],
      sessionStates: {},
      includeDirectAgents: false,
    });
    expect(cards.map((c) => c.key)).toEqual(["wt:wt1"]);
  });

  it("a direct agent is bucketed by its own state, never into PR", () => {
    const cases: Array<[SessionState, string]> = [
      ["working", "working"],
      ["waiting_for_human", "needs-you"],
      ["idle", "idle"],
      ["not_started", "working"],
      ["done", "finished"],
      ["exited", "finished"],
    ];
    for (const [state, expected] of cases) {
      const [c] = build([session("s", { worktreeId: null, state, isMain: true, pr: openPr("main") })], { worktrees: [] });
      expect(c!.bucket).toBe(expected);
      expect(c!.pr).toBeNull();
    }
    // Project with only drafts/terminals gets no card.
    expect(
      build(
        [
          session("d", { worktreeId: null, state: "drafting" }),
          session("t", { worktreeId: null, type: "terminal", state: "working" }),
        ],
        { worktrees: [] },
      ),
    ).toEqual([]);
  });

  it("orders agents needs-you first, then working, then the rest newest first, beyond a 3-row cap", () => {
    const [card] = build([
      session("i-old", { state: "idle", lastActivityAt: "2026-01-01T01:00:00Z" }),
      session("i-new", { state: "idle", lastActivityAt: "2026-01-01T05:00:00Z" }),
      session("w", { state: "working", lastActivityAt: "2026-01-01T02:00:00Z" }),
      session("n", { state: "waiting_for_human", lastActivityAt: "2026-01-01T00:30:00Z" }),
    ]);
    expect(card!.agents.map((a) => a.id)).toEqual(["n", "w", "i-new", "i-old"]);
    // "working beats needs-you" for the card itself
    expect(card!.bucket).toBe("working");
  });

  it("shows the PR in any bucket, branch-guarded, and buckets an idle open PR as pr", () => {
    const [card] = build([session("m", { isMain: true, state: "idle", pr: openPr("feat/a") })]);
    expect(card!.pr?.number).toBe(7);
    expect(card!.bucket).toBe("pr");

    const [working] = build([session("m", { isMain: true, state: "working", pr: openPr("feat/a") })]);
    expect(working!.pr?.number).toBe(7);
    expect(working!.bucket).toBe("working");

    const [done] = build([session("m", { isMain: true, state: "done", pr: openPr("feat/a") })]);
    expect(done!.pr?.number).toBe(7);
    expect(done!.bucket).toBe("finished");
  });

  it("hides a stale PR after a branch switch", () => {
    const [card] = build([session("m", { isMain: true, state: "idle", pr: openPr("old-branch") })]);
    expect(card!.pr).toBeNull();
    expect(card!.bucket).toBe("idle");
  });

  it("is finished only when every remaining agent is done or exited", () => {
    const [mixed] = build([session("a", { state: "done" }), session("b", { state: "idle" })]);
    expect(mixed!.bucket).toBe("idle");
    const [fin] = build([session("a", { state: "done" }), session("b", { state: "exited" })]);
    expect(fin!.bucket).toBe("finished");
  });

  it("drops hidden projects and honours the project filter", () => {
    const projects = [project(), project({ id: "p2", name: "Other", hidden: true })];
    const worktrees = [worktree(), worktree({ id: "wt2", projectId: "p2" })];
    const sessions = [
      session("a"),
      session("b", { worktreeId: "wt2", projectId: "p2" }),
      session("c", { worktreeId: null, projectId: "p2" }),
    ];
    expect(build(sessions, { projects, worktrees }).map((c) => c.key)).toEqual(["wt:wt1"]);
    const two = [project(), project({ id: "p3", name: "Third" })];
    const wts = [worktree(), worktree({ id: "wt3", projectId: "p3" })];
    const ss = [session("a"), session("z", { worktreeId: "wt3", projectId: "p3" })];
    expect(
      build(ss, { projects: two, worktrees: wts, projectFilter: "p3" }).map((c) => c.key),
    ).toEqual(["wt:wt3"]);
  });

  it("labels worktree cards by name or branch, with the project (no branch) as subtitle", () => {
    const [named] = build([session("a")], { worktrees: [worktree({ name: "Login work" })] });
    expect(named!.title).toBe("Login work");
    expect(named!.subtitle).toBe("Proj");
    const [plain] = build([session("a")]);
    expect(plain!.title).toBe("feat/a");
  });
});

describe("bucketCards / needsYouElsewhere", () => {
  it("groups cards by bucket, newest activity first", () => {
    const projects = [project()];
    const worktrees = [worktree(), worktree({ id: "wt2", branch: "b" })];
    const cards = buildWorktreeCards({
      projects,
      worktrees,
      sessions: [
        session("a", { state: "idle", lastActivityAt: "2026-01-01T01:00:00Z" }),
        session("b", { worktreeId: "wt2", state: "idle", lastActivityAt: "2026-01-01T09:00:00Z" }),
        session("c", { worktreeId: null, state: "done" }),
      ],
      sessionStates: {},
    });
    const by = bucketCards(cards);
    expect(by.idle.map((c) => c.key)).toEqual(["wt:wt2", "wt:wt1"]);
    expect(by.finished.map((c) => c.key)).toEqual(["agent:c"]);
    expect(by.working).toEqual([]);
  });

  it("counts only cards outside the needs-you column that hold a waiting agent", () => {
    const worktrees = [worktree(), worktree({ id: "wt2", branch: "b" }), worktree({ id: "wt3", branch: "c" })];
    const cards = buildWorktreeCards({
      projects: [project()],
      worktrees,
      sessions: [
        // working beats needs-you: this card sits in Working but holds a waiter.
        session("a", { state: "working" }),
        session("a2", { state: "waiting_for_human" }),
        // pure needs-you card: not counted.
        session("b", { worktreeId: "wt2", state: "waiting_for_human" }),
        session("c", { worktreeId: "wt3", state: "idle" }),
      ],
      sessionStates: {},
    });
    expect(needsYouElsewhere(cards)).toBe(1);
    expect(bucketCards(cards)["needs-you"].map((c) => c.key)).toEqual(["wt:wt2"]);
  });

  it("directAgentsOf filters and orders direct agents", () => {
    const ss = [
      session("i", { worktreeId: null, state: "idle", lastActivityAt: "2026-01-01T02:00:00Z" }),
      session("w", { worktreeId: null, state: "working", lastActivityAt: "2026-01-01T01:00:00Z" }),
      session("n", { worktreeId: null, state: "waiting_for_human", lastActivityAt: "2026-01-01T00:00:00Z" }),
      session("draft", { worktreeId: null, state: "drafting" }),
      session("term", { worktreeId: null, type: "terminal", state: "waiting_for_human" }),
    ];
    expect(directAgentsOf(ss, {}, "p1").map((s) => s.id)).toEqual(["n", "w", "i"]);
  });
});
