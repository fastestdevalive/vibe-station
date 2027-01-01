/**
 * Pure matching of the transcript's spawn commands (`vst agent create` / `vst worktree create`) to the daemon's
 * spawn records. Matches on the record's `spawnedAt`, never on the current parent or a session's `createdAt`.
 */
import type { Session, SpawnRecord, Worktree } from "@/api/types";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { commandOf, spawnKindsOf, type SpawnCommandKinds } from "./spawnCommand";
import type { ToolCallEntry } from "./toolFormat";

export type SpawnRow =
  | {
      kind: "agent";
      /** Stable per call and position, so a spinner and the agent that replaces it are the same element. */
      key: string;
      callId: string;
      record?: SpawnRecord;
      /** The live session (after `supersededBy`), when the store has one. */
      session?: Session;
      ended: boolean;
      /** A `--no-parent` worktree agent: the call created its worktree, and no record says so. */
      newWorktree?: boolean;
    }
  | { kind: "starting" | "approval" | "notStarted" | "failed" | "placeholder"; key: string; callId: string };

export interface FindSpawnsInput {
  /** Top-level tool entries in transcript order (Task `children` are walked). */
  tools: ToolCallEntry[];
  records: SpawnRecord[];
  sessions: Session[];
  /** Dates a new worktree for a `--no-parent` call that reported no output. */
  worktrees?: Worktree[];
  /** Whether the records have been fetched at least once. */
  loaded: boolean;
  /** A session appeared since the records were fetched, so an unmatched call may still get its agent. */
  refreshing?: boolean;
  /** Call ids this mount showed as pending: they stay pending over a refetch that outlives the turn. */
  seenPending?: ReadonlySet<string>;
  turnActive: boolean;
  activeTurnId?: string | undefined;
  /** End time of each finished turn. */
  turnEndTs: ReadonlyMap<string, string>;
  /** `toolCallId`s awaiting an approval answer. */
  pendingApprovals: ReadonlySet<string>;
  /** `toolCallId`s whose approval was denied. */
  denied: ReadonlySet<string>;
}

/** A harness may report a call after it started (Codex: after the daemon recorded the spawn). */
const LATE_REPORT_MS = 2000;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
/** The `vst` CLI's error line: some harnesses report a failed command as completed. */
const CLI_ERROR = /^\s*error:\s/m;

export function flattenTools(tools: ToolCallEntry[]): ToolCallEntry[] {
  return tools.flatMap((t) => (t.children ? [t, ...flattenTools(t.children)] : [t]));
}

const time = (ts: string | undefined): number => (ts ? Date.parse(ts) : NaN);
const hasToken = (text: string, id: string): boolean =>
  new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text);

interface Match {
  record?: SpawnRecord;
  session?: Session;
  ended: boolean;
  at: number;
  newWorktree?: boolean;
}

interface Call {
  tool: ToolCallEntry;
  kinds: SpawnCommandKinds;
  start: number;
  /** Set only at the call's real end (see `ToolCallEntry.resultTs`). */
  end: number | undefined;
  running: boolean;
  finished: boolean;
  errored: boolean;
  denied: boolean;
  awaiting: boolean;
  noParent: boolean;
  matches: Match[];
}

function collectCalls(input: FindSpawnsInput): Call[] {
  const calls: Call[] = [];
  for (const tool of flattenTools(input.tools)) {
    const kinds = spawnKindsOf(tool);
    if (!kinds) continue;
    // Set by `groupEvents` only at the call's real end (Claude and OMP send content while it still runs).
    const finished = !!tool.resultTs;
    const running = !finished && inActiveTurn(tool, input);
    calls.push({
      tool,
      kinds,
      start: time(tool.ts),
      end: finished ? time(tool.resultTs) : undefined,
      running,
      finished,
      errored:
        !!tool.result?.isError ||
        tool.status === "failed" ||
        (finished && CLI_ERROR.test((tool.result?.content ?? "").replace(ANSI, ""))),
      denied: !!tool.toolCallId && input.denied.has(tool.toolCallId),
      awaiting: running && !!tool.toolCallId && input.pendingApprovals.has(tool.toolCallId),
      noParent: /(?:^|\s)--no-parent(?![\w-])/.test(commandOf(tool) ?? ""),
      matches: [],
    });
  }
  return calls;
}

const inActiveTurn = (t: ToolCallEntry, input: FindSpawnsInput): boolean =>
  input.turnActive && (!t.turnId || t.turnId === input.activeTurnId);

/** The records and sessions still free to match, shared by every pass so no agent is shown twice. */
function createLedger(input: FindSpawnsInput) {
  const { sessions } = input;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const recordById = new Map(input.records.map((r) => [r.sessionId, r]));
  /** The id a child answers to now: `supersededBy` followed through the store and the records. */
  const finalId = (id: string): string => {
    const seen = new Set<string>();
    let cur = id;
    while (!seen.has(cur)) {
      seen.add(cur);
      if (byId.has(cur)) cur = resolveSupersededChain(cur, sessions);
      const next = byId.get(cur)?.supersededBy ?? recordById.get(cur)?.supersededBy;
      if (!next) break;
      cur = next;
    }
    // Stop at the last id that still exists, else at the chain's end.
    if (byId.has(cur)) return cur;
    return [...seen].reverse().find((x) => byId.has(x)) ?? cur;
  };
  // A replacement (reset / switch) is the same agent as the record it replaced, never a new spawn.
  const replacements = new Set(input.records.map((r) => r.supersededBy).filter(Boolean));
  const records = input.records
    .filter((r) => !replacements.has(r.sessionId))
    .sort((a, b) => time(a.spawnedAt) - time(b.spawnedAt));
  const claimed = new Set<string>();
  const usable = (r: SpawnRecord) => !claimed.has(finalId(r.sessionId));
  const claim = (call: Call, record: SpawnRecord) => {
    const id = finalId(record.sessionId);
    claimed.add(id);
    const session = byId.get(id);
    call.matches.push({ record, ...(session ? { session } : {}), ended: !session && !!record.endedAt, at: time(record.spawnedAt) });
  };
  return { byId, recordById, records, claimed, usable, claim };
}

type Ledger = ReturnType<typeof createLedger>;

/** Session ids first, then the ids of worktrees the call created. */
function matchByPrintedId(calls: Call[], { records, usable, claim }: Ledger): void {
  const since = (call: Call, r: SpawnRecord) => time(r.spawnedAt) >= call.start - LATE_REPORT_MS;
  for (const call of calls) {
    const text = call.tool.result?.content;
    if (!text) continue;
    for (const r of records) {
      if (usable(r) && since(call, r) && hasToken(text, r.sessionId)) claim(call, r);
    }
  }
  for (const call of calls) {
    const text = call.tool.result?.content;
    if (!text || !call.kinds.worktree) continue;
    for (const r of records) {
      if (usable(r) && r.createdNewWorktree && r.worktreeId && since(call, r) && hasToken(text, r.worktreeId)) claim(call, r);
    }
  }
}

/**
 * Overlapping windows are dealt one record per call; extras go only to a sole candidate. `allCalls` is every spawn
 * call, `eligible` the ones that may take a record.
 */
function matchByTime(
  allCalls: Call[],
  eligible: Call[],
  turnEndTs: FindSpawnsInput["turnEndTs"],
  { records, usable, claim }: Ledger,
): void {
  const deal = (candidates: Call[], endOf: (c: Call) => number, lead = 0) => {
    for (const r of records) {
      if (!usable(r)) continue;
      const at = time(r.spawnedAt);
      const fits = candidates.filter(
        (c) => at >= c.start - lead && at <= endOf(c) && (r.createdNewWorktree ? c.kinds.worktree : c.kinds.agent),
      );
      const target = fits.find((c) => c.matches.length === 0) ?? (fits.length === 1 ? fits[0] : undefined);
      if (target) claim(target, r);
    }
  };
  const turnEnd = (c: Call) => (c.running ? Infinity : time(turnEndTs.get(c.tool.turnId ?? "")) || Infinity);
  // A call stopped without a result still owns its turn's window. No `turnId` would make that window endless.
  const bounded = (c: Call) => c.running || c.end !== undefined || turnEndTs.has(c.tool.turnId ?? "");
  const windowEnd = (c: Call) => c.end ?? turnEnd(c);
  deal(eligible.filter(bounded), windowEnd);
  // A backgrounded command keeps matching until the next spawn call or the end of its turn.
  const nextStart = (c: Call) => allCalls[allCalls.indexOf(c) + 1]?.start ?? Infinity;
  deal(
    eligible.filter((c) => c.matches.length === 0 && c.finished && !c.errored),
    (c) => Math.min(nextStart(c), turnEnd(c)),
  );
  // Looking backwards comes last, so every call has first taken the records of its own window.
  deal(
    eligible.filter((c) => !c.errored && bounded(c) && (c.matches.length === 0 || !c.tool.result?.content)),
    windowEnd,
    LATE_REPORT_MS,
  );
}

/**
 * `vst worktree create`'s output (`rust/vst-cli/src/commands/worktree/create.rs`): the header, an optional permissions
 * line, then the id alone on its line.
 */
const CREATED_WORKTREE = /Created worktree: [^\n]*\n(?:[ \t]*permissions: [^\n]*\n)?[ \t]*(\S+)[ \t]*$/gm;

/** `--no-parent` agents have no record: the CLI's own lines name them, or else the new worktree's creation time. */
function matchNoParent(
  calls: Call[],
  { byId, recordById, claimed }: Ledger,
  sessions: Session[],
  worktrees: Worktree[],
): void {
  const take = (call: Call, session: Session | undefined, newWorktree?: boolean) => {
    if (!session || recordById.has(session.id) || claimed.has(session.id)) return;
    claimed.add(session.id);
    call.matches.push({ session, ended: false, at: call.start, ...(newWorktree ? { newWorktree } : {}) });
  };
  for (const call of calls) {
    if (!call.noParent) continue;
    const text = (call.tool.result?.content ?? "").replace(ANSI, "").replace(/\r/g, "");
    for (const m of text.matchAll(/^\s*Created session: (\S+)\s*$/gm)) take(call, byId.get(m[1]!));
    if (!call.kinds.worktree) continue;
    for (const m of text.matchAll(CREATED_WORKTREE)) {
      take(call, sessions.find((s) => s.isMain && s.worktreeId === m[1] && !s.supersededBy), true);
    }
  }
  // After every printed id has claimed: a call that reported no output (Codex) takes the sole worktree it can be.
  const createdAt = new Map(worktrees.map((w) => [w.id, time(w.createdAt)]));
  for (const call of calls) {
    if (!call.noParent || !call.kinds.worktree || !call.finished || call.errored) continue;
    if (call.matches.length > 0 || call.tool.result?.content) continue;
    // `Worktree.createdAt` has whole-second precision.
    const from = Math.floor(call.start / 1000) * 1000 - LATE_REPORT_MS;
    const candidates = sessions.filter((s) => {
      if (!s.isMain || !s.worktreeId || s.supersededBy || s.parentSessionId) return false;
      if (recordById.has(s.id) || claimed.has(s.id)) return false;
      const at = createdAt.get(s.worktreeId) ?? NaN;
      return at >= from && at <= call.end!;
    });
    if (candidates.length === 1) take(call, candidates[0], true);
  }
}

/** The row of a call that matched no agent, or null for no row. */
function statusOf(call: Call, input: FindSpawnsInput): Exclude<SpawnRow["kind"], "agent"> | null {
  if (call.awaiting) return "approval";
  if (call.denied) return "notStarted";
  if (call.running) return "starting";
  // A wake turn is never "active", so an unfinished call there says nothing until its result.
  if (!call.finished) return call.tool.turnId?.startsWith("notif-") ? null : "notStarted";
  if (call.errored) return "failed";
  if (!input.loaded) return "placeholder";
  if (input.refreshing && (inActiveTurn(call.tool, input) || input.seenPending?.has(call.tool.id))) return "starting";
  return null;
}

/**
 * The rows of every spawn call, by call id. Matching rules, strongest evidence first; a record is taken once, and a
 * denied or unapproved call takes none:
 * 1. A session id printed by the call: the CLI names exactly what it made.
 * 2. A printed id of a worktree the call created: `vst worktree create` prints the worktree, not the session.
 * 3. A record spawned while the call ran (up to its turn's end without a result): output may be piped away.
 * 4. A record spawned after a successful call returned, before the next spawn call or turn end: backgrounded commands.
 * 5. A record spawned up to 2 s before the call: some harnesses report a call late. Last, so it steals nothing.
 * 6. `--no-parent`: no record exists, so only the printed lines can name the agent: `Created session:`, or the
 *    worktree create header and id. A finished `--no-parent` worktree call with no output at all takes the main agent
 *    of the one parentless worktree created while it ran (from 2 s before), and none if several fit.
 * Rules 1, 2 also allow the 2 s look-back, so an id merely quoted from an older agent does not match.
 */
export function findSpawns(input: FindSpawnsInput): Map<string, SpawnRow[]> {
  const out = new Map<string, SpawnRow[]>();
  const calls = collectCalls(input);
  if (calls.length === 0) return out;

  const ledger = createLedger(input);
  const eligible = calls.filter((c) => !c.denied && !c.awaiting);
  matchByPrintedId(eligible, ledger);
  matchByTime(calls, eligible, input.turnEndTs, ledger);
  if (input.loaded) matchNoParent(eligible, ledger, input.sessions, input.worktrees ?? []);

  for (const call of calls) {
    const callId = call.tool.id;
    const key = (i: number) => `${callId}:${i}`;
    if (call.matches.length > 0) {
      out.set(
        callId,
        call.matches
          .sort((a, b) => a.at - b.at)
          .map(({ record, session, ended, newWorktree }, i) => ({
            kind: "agent",
            key: key(i),
            callId,
            ...(record ? { record } : {}),
            ...(session ? { session } : {}),
            ended,
            ...(newWorktree ? { newWorktree } : {}),
          })),
      );
      continue;
    }
    const kind = statusOf(call, input);
    out.set(callId, kind ? [{ kind, key: key(0), callId }] : []);
  }
  return out;
}

/** "Started 3 vst agents, 2 in new worktrees", or null when no row is a started agent. */
export function spawnSummary(rows: SpawnRow[]): string | null {
  let started = 0;
  let inNew = 0;
  for (const row of rows) {
    if (row.kind !== "agent") continue;
    started++;
    if (row.record?.createdNewWorktree || row.newWorktree) inNew++;
  }
  if (started === 0) return null;
  const tail = inNew === 0 ? "" : inNew === 1 ? ", 1 in a new worktree" : `, ${inNew} in new worktrees`;
  return `Started ${started} vst agent${started === 1 ? "" : "s"}${tail}`;
}
