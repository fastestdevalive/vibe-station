import { describe, expect, it } from "vitest";
import type { Session, SpawnRecord, Worktree } from "@/api/types";
import { spawnCommandKinds } from "./spawnCommand";
import { findSpawns, spawnSummary, type FindSpawnsInput, type SpawnRow } from "./spawnedAgents";
import type { ToolCallEntry } from "./toolFormat";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

function call(id: string, command: string, o: Partial<ToolCallEntry> & { out?: string; start?: number; end?: number } = {}): ToolCallEntry {
  const { out, start = 0, end = 10, ...rest } = o;
  return {
    id,
    toolName: "Bash",
    toolKind: "execute",
    toolInput: { command },
    turnId: "turn1",
    toolCallId: `tc-${id}`,
    ts: at(start),
    ...(out !== undefined ? { result: { content: out }, resultTs: at(end) } : {}),
    ...rest,
  };
}

function rec(sessionId: string, second: number, o: Partial<SpawnRecord> = {}): SpawnRecord {
  return {
    sessionId,
    spawnedBy: "me",
    spawnedAt: at(second),
    name: sessionId,
    nameSource: "user",
    modeIcon: null,
    cli: "claude",
    channel: "json",
    isMain: false,
    projectId: "p",
    vibeId: null,
    worktreeId: "p-1",
    dir: null,
    worktreeName: null,
    branch: null,
    supersededBy: null,
    createdNewWorktree: false,
    endedAt: null,
    ...o,
  };
}

const session = (id: string, o: Partial<Session> = {}) => ({ id, ...o }) as Session;

function run(o: Partial<FindSpawnsInput> & { tools: ToolCallEntry[] }) {
  return findSpawns({
    records: [],
    sessions: [],
    loaded: true,
    turnActive: false,
    turnEndTs: new Map([["turn1", at(100)]]),
    pendingApprovals: new Set(),
    denied: new Set(),
    ...o,
  });
}

/** `callId → ids` of the agent rows; status rows read as their kind. */
const shape = (m: Map<string, SpawnRow[]>) =>
  Object.fromEntries(
    [...m].map(([k, rows]) => [k, rows.map((r) => (r.kind === "agent" ? (r.record?.sessionId ?? r.session!.id) : r.kind))]),
  );

describe("spawnCommandKinds", () => {
  it.each([
    ["vst agent create p-1 --prompt='x'", "agent"],
    ["cd /tmp && VST=1 vst worktree create proj --branch=b", "worktree"],
    ['ID=$(vst agent create p-1) && echo "$ID"', "agent"],
    ["bash -lc 'vst agent create p-1'", "agent"],
    ["for a in 1 2; do vst agent create p-1; done", "agent"],
    ['PROMPT="$(cat p.md)"; vst agent create p-1', "agent"],
    ['SHA="$(git rev-parse HEAD)" && vst agent create p-1', "agent"],
    ["if vst agent create p-1; then echo ok; fi", "agent"],
  ])("%s", (command, kind) => {
    expect(spawnCommandKinds(command)).toEqual({ agent: kind === "agent", worktree: kind === "worktree" });
  });

  it.each([
    "vst agent create --help",
    'echo "run vst agent create p-1"',
    'echo "$(date); vst agent create p-1"',
    "rg 'vst worktree create' docs",
    "vst agent send p-1 'then vst agent create'",
    "cat > a.md <<EOF\nvst agent create p-1\nEOF",
  ])("ignores %s", (command) => {
    expect(spawnCommandKinds(command)).toBeNull();
  });
});

describe("findSpawns", () => {
  it("reads Claude/OpenCode `command`, Agy `CommandLine` and a command only in the tool name", () => {
    const tools = [
      call("c1", "", { toolInput: { command: "vst agent create a" } }),
      call("c2", "", { toolInput: { CommandLine: "vst agent create a" } }),
      call("c3", "", { toolName: "vst agent create a", toolInput: {} }),
    ];
    expect([...run({ tools }).keys()]).toEqual(["c1", "c2", "c3"]);
  });

  it("matches several ids in one output; a mere mention is no spawn", () => {
    const tools = [
      call("c1", "vst agent create p-1; vst agent create p-1", { out: "Created session: p-1-a-aa\nCreated session: p-1-a-bb" }),
      call("c2", "grep 'vst agent create' x", { out: "" }),
    ];
    const records = [rec("p-1-a-aa", 2), rec("p-1-a-bb", 3)];
    expect(shape(run({ tools, records }))).toEqual({ c1: ["p-1-a-aa", "p-1-a-bb"] });
  });

  it("claims a session id before a worktree id inside it; worktree ids only for worktree create", () => {
    const tools = [
      call("agent", "vst agent create p-1", { out: "p-1-a-aa", start: 0, end: 5 }),
      call("wt", "vst worktree create p", { out: "Created worktree p-2", start: 6, end: 8 }),
    ];
    const records = [rec("p-1-a-aa", 2), rec("p-2-a-cc", 20, { worktreeId: "p-2", createdNewWorktree: true })];
    expect(shape(run({ tools, records }))).toEqual({ agent: ["p-1-a-aa"], wt: ["p-2-a-cc"] });
  });

  it("falls back to the call's time window, filtered by command kind; a backgrounded call keeps matching", () => {
    const tools = [
      call("wt", "vst worktree create p &", { out: "", start: 0, end: 1 }),
      call("ag", "vst agent create p-1 &", { out: "", start: 20, end: 21 }),
    ];
    const records = [
      rec("old", -5),
      rec("new-wt", 5, { createdNewWorktree: true }),
      rec("late", 30),
      rec("after-turn", 200),
    ];
    expect(shape(run({ tools, records }))).toEqual({ wt: ["new-wt"], ag: ["late"] });
  });

  it("deals parallel calls one record each", () => {
    const tools = [call("a", "vst agent create p-1", { out: "" }), call("b", "vst agent create p-1", { out: "" })];
    expect(shape(run({ tools, records: [rec("x", 2), rec("y", 3)] }))).toEqual({ a: ["x"], b: ["y"] });
  });

  it("shows one row for a replaced child and follows supersededBy before 'Ended'", () => {
    const tools = [call("a", "vst agent create p-1", { out: "old new" })];
    const records = [rec("old", 2, { supersededBy: "new", endedAt: at(9) }), rec("new", 8)];
    const rows = run({ tools, records, sessions: [session("new")] }).get("a")!;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "agent", ended: false, session: { id: "new" } });
  });

  it("keeps a detached child and a matched child of an errored call; ended and not-in-store records differ", () => {
    const tools = [call("a", "vst agent create p-1", { out: "d gone away", result: { content: "d gone away", isError: true } })];
    const records = [rec("d", 2), rec("gone", 3, { endedAt: at(9) }), rec("away", 4)];
    const rows = run({ tools, records, sessions: [session("d", { parentSessionId: null })] }).get("a")!;
    expect(rows.map((r) => r.kind === "agent" && [!!r.session, r.ended])).toEqual([
      [true, false],
      [false, true],
      [false, false],
    ]);
    expect(spawnSummary(rows)).toBe("Started 3 vst agents");
  });

  it("names the status of an unmatched call", () => {
    const live = { turnActive: true, activeTurnId: "turn1", turnEndTs: new Map<string, string>() };
    const pending = call("a", "vst agent create p-1");
    expect(shape(run({ tools: [pending], ...live }))).toEqual({ a: ["starting"] });
    expect(shape(run({ tools: [pending], ...live, pendingApprovals: new Set(["tc-a"]) }))).toEqual({ a: ["approval"] });
    expect(shape(run({ tools: [pending] }))).toEqual({ a: ["notStarted"] });
    const failed = call("a", "vst agent create p-1", { out: "boom", result: { content: "boom", isError: true } });
    expect(shape(run({ tools: [failed], records: [rec("later", 50)] }))).toEqual({ a: ["failed"] });
    expect(shape(run({ tools: [failed], denied: new Set(["tc-a"]), records: [rec("x", 2)] }))).toEqual({ a: ["notStarted"] });
    const done = call("a", "vst agent create p-1", { out: "" });
    expect(shape(run({ tools: [done], loaded: false }))).toEqual({ a: ["placeholder"] });
    expect(shape(run({ tools: [done] }))).toEqual({ a: [] });
  });

  it("without a record accepts a store session only from the exact CLI line", () => {
    const tools = [call("a", "vst agent create p-1 --no-parent", { out: "Created session: solo\nsee other" })];
    const sessions = [session("solo"), session("other")];
    expect(shape(run({ tools, sessions }))).toEqual({ a: ["solo"] });
    const parented = [call("a", "vst agent create p-1", { out: "Created session: solo" })];
    expect(shape(run({ tools: parented, sessions }))).toEqual({ a: [] });
  });

  it.each<[string, string, string, string[]]>([
    ["header and id", "--no-parent", "\x1b[32m✓\x1b[0m Created worktree: feat\np-7\n", ["p-7-main"]],
    ["in a code fence with a permissions line and trailing text", "--no-parent", "```\n✓ Created worktree: feat\r\npermissions: ask (kept from the calling agent)\r\np-7\r\n```\nShell cwd was reset to /x", ["p-7-main"]],
    ["id without the header", "--no-parent", "p-7\n", []],
    ["error output", "--no-parent", "error: branch exists\np-7\n", ["failed"]],
    ["no --no-parent", "", "✓ Created worktree: feat\np-7\n", []],
  ])("--no-parent worktree: %s", (_case, flag, out, ids) => {
    const tools = [call("a", `vst worktree create p ${flag}`, { out })];
    const sessions = [session("p-7-main", { isMain: true, worktreeId: "p-7" })];
    const rows = run({ tools, sessions }).get("a")!;
    expect(shape(new Map([["a", rows]])).a).toEqual(ids);
    expect(spawnSummary(rows)).toBe(ids.includes("p-7-main") ? "Started 1 vst agent, 1 in a new worktree" : null);
  });

  it("fails a call whose output is the CLI's error line, even when reported as completed", () => {
    const out = "\x1b[31merror:\x1b[0m Worktree 'nope-99' not found\n\nExited with code 2";
    const tools = [call("a", "vst agent create nope-99", { out, status: "completed", result: { content: out, isError: false } })];
    expect(shape(run({ tools }))).toEqual({ a: ["failed"] });
    const live = { turnActive: true, activeTurnId: "turn1", turnEndTs: new Map<string, string>() };
    expect(shape(run({ tools, ...live, refreshing: true }))).toEqual({ a: ["failed"] });
  });

  it("dates a --no-parent worktree when the call reported no output", () => {
    const silent = (o: Partial<ToolCallEntry> = {}) =>
      call("a", "vst worktree create p --no-parent", {
        status: "completed",
        ts: "2026-01-01T00:00:45.356Z",
        resultTs: at(50),
        ...o,
      });
    const main = (id: string, o: Partial<Session> = {}) => session(`${id}-main`, { isMain: true, worktreeId: id, ...o });
    const wt = (id: string, createdAt = at(45)) => ({ id, createdAt }) as Worktree;
    const rows = run({ tools: [silent()], sessions: [main("p-7")], worktrees: [wt("p-7")] }).get("a")!;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "agent", newWorktree: true, session: { id: "p-7-main" } });

    const none = (o: Partial<FindSpawnsInput>) =>
      expect(shape(run({ tools: [silent()], sessions: [main("p-7")], worktrees: [wt("p-7")], ...o }))).toEqual({ a: [] });
    none({ sessions: [main("p-7"), main("p-8")], worktrees: [wt("p-7"), wt("p-8")] });
    none({ worktrees: [wt("p-7", at(42))] });
    none({ worktrees: [wt("p-7", at(51))] });
    none({ sessions: [main("p-7", { parentSessionId: "x" })] });
    none({ tools: [silent({ result: { content: "p-7" } })] });
  });

  it("shows no row for an unfinished call of a wake turn", () => {
    const tools = [call("a", "vst agent create p-1", { turnId: "notif-1" })];
    expect(shape(run({ tools }))).toEqual({ a: [] });
  });

  it("does not read content as the end while the status is not terminal", () => {
    const live = { turnActive: true, activeTurnId: "turn1", turnEndTs: new Map<string, string>() };
    const tools = [call("a", "vst agent create p-1", { status: "in_progress", result: { content: "desc" } })];
    expect(shape(run({ tools, ...live }))).toEqual({ a: ["starting"] });
    expect(shape(run({ tools, ...live, pendingApprovals: new Set(["tc-a"]) }))).toEqual({ a: ["approval"] });
    expect(shape(run({ tools }))).toEqual({ a: ["notStarted"] });
    expect(shape(run({ tools, records: [rec("x", 2)] }))).toEqual({ a: ["x"] });
  });

  it("claims a record from just before a late-reported call, only after every own window", () => {
    const done = (id: string, start: number, end: number) =>
      call(id, "vst agent create p-1", { status: "completed", start, resultTs: at(end) });
    const atMs = (sessionId: string, ms: number) => rec(sessionId, 0, { spawnedAt: new Date(Date.parse(at(10)) + ms).toISOString() });
    const late = [done("a", 10, 20)];
    expect(shape(run({ tools: late, records: [atMs("x", -44)] }))).toEqual({ a: ["x"] });
    expect(shape(run({ tools: late, records: [atMs("x", -3000)] }))).toEqual({ a: [] });
    const errored = [call("a", "vst agent create p-1", { status: "failed", start: 10, resultTs: at(20) })];
    expect(shape(run({ tools: errored, records: [atMs("x", -1000)] }))).toEqual({ a: ["failed"] });
    expect(shape(run({ tools: [done("a", 0, 10), done("b", 11, 20)], records: [atMs("x", -500)] }))).toEqual({ a: ["x"], b: [] });
    expect(shape(run({ tools: late, records: [atMs("x", -44), atMs("y", 300)] }))).toEqual({ a: ["x", "y"] });
  });

  it("keeps the pending row during a refetch, in the active turn only", () => {
    const tools = [call("a", "vst worktree create p", { out: "" })];
    const live = { turnActive: true, activeTurnId: "turn1", turnEndTs: new Map<string, string>() };
    expect(shape(run({ tools, refreshing: true, ...live }))).toEqual({ a: ["starting"] });
    expect(shape(run({ tools, refreshing: true }))).toEqual({ a: [] });
    // A row already shown as pending outlives its turn, but only while the refetch is in flight.
    const seenPending = new Set(["a"]);
    expect(shape(run({ tools, refreshing: true, seenPending }))).toEqual({ a: ["starting"] });
    expect(shape(run({ tools, seenPending }))).toEqual({ a: [] });
  });

  it("walks Task children", () => {
    const task: ToolCallEntry = { id: "task", toolName: "Task", children: [call("c", "vst agent create p-1", { out: "x" })] };
    expect(shape(run({ tools: [task], records: [rec("x", 2)] }))).toEqual({ c: ["x"] });
  });

  it("counts new worktrees in the summary", () => {
    const tools = [call("a", "vst worktree create p; vst agent create p-1", { out: "x y z" })];
    const records = [rec("x", 1, { createdNewWorktree: true }), rec("y", 2, { createdNewWorktree: true }), rec("z", 3)];
    expect(spawnSummary(run({ tools, records }).get("a")!)).toBe("Started 3 vst agents, 2 in new worktrees");
  });
});
