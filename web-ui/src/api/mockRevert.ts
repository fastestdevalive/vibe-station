import { ApiError, PlanChangedError } from "./errors";
import type {
  DraftContent,
  ForkBody,
  ForkResult,
  NormalizedEvent,
  ReturnedMessage,
  RevertBody,
  RevertDiff,
  RevertFile,
  RevertPreview,
  RevertResult,
  Session,
  UndoBody,
  UndoPreview,
  UndoResult,
  WSEvent,
} from "./types";

interface Deps {
  emit: (ev: WSEvent) => void;
  sessions: Session[];
  transcripts: Map<string, NormalizedEvent[]>;
  nowIso: () => string;
}

/** One file of every verdict, plus a binary one. */
const FILES: RevertFile[] = [
  { path: "src/app.ts", change: "modified", verdict: "clean", additions: 12, deletions: 3 },
  { path: "src/config.ts", change: "modified", verdict: "keeps_others", additions: 2, deletions: 2 },
  { path: "README.md", change: "modified", verdict: "conflict", additions: 4, deletions: 1 },
  { path: "src/generated.ts", change: "created", verdict: "unknown", additions: 30, deletions: 0 },
  { path: "assets/logo.png", change: "modified", verdict: "clean", additions: 0, deletions: 0, binary: true },
];

interface Reverted {
  revertId: string;
  removed: NormalizedEvent[];
  message: ReturnedMessage;
  replacedDraft?: DraftContent;
}

const turnIds = (events: NormalizedEvent[]) => [...new Set(events.flatMap((e) => (e.turnId ? [e.turnId] : [])))];
const userCount = (events: NormalizedEvent[]) => events.filter((e) => e.kind === "user" && !e.silent).length;

/** In-memory Fork, Revert and Undo; mirrors `revertClient.ts`. */
export function createMockRevert({ emit, sessions, transcripts, nowIso }: Deps) {
  const reverted = new Map<string, Reverted>();
  let changePlan = false;
  let seq = 0;

  /** The rows of a session and where the turn's user message is in them. */
  const locate = (sessionId: string, turnId: string) => {
    const rows = transcripts.get(sessionId) ?? [];
    const at = rows.findIndex((e) => e.kind === "user" && e.turnId === turnId);
    if (at < 0) throw new ApiError("turn not found", 404, "not_found");
    return { rows, at };
  };
  const returned = (row: NormalizedEvent): ReturnedMessage => ({
    text: row.text ?? "",
    mentions: row.mentions ?? [],
    attachments: row.attachments ?? [],
  });
  const previewOf = (sessionId: string, turnId: string): RevertPreview => {
    const { rows, at } = locate(sessionId, turnId);
    return {
      turnId,
      messageText: rows[at]!.text ?? "",
      messagesRemoved: userCount(rows.slice(at)),
      memory: "exact",
      files: structuredClone(FILES),
    };
  };
  const activeRevert = (sessionId: string) => {
    const record = reverted.get(sessionId);
    if (!record) throw new ApiError("nothing to undo", 409, "undo_expired");
    return record;
  };
  const emitMeta = (sessionId: string, undoRevertId?: string) => {
    const fromSeq = transcripts.get(sessionId)?.find((e) => e.kind === "user")?.logSeq ?? 0;
    emit({
      type: "session:meta",
      sessionId,
      meta: {
        sessionId,
        channel: "json",
        cli: "claude",
        turnState: "idle",
        queueDepth: 0,
        queuedTurnIds: [],
        editingTurnIds: [],
        revert: { fromSeq, ...(undoRevertId ? { undoRevertId } : {}) },
      },
    });
  };
  const diff = (path: string): RevertDiff =>
    FILES.find((f) => f.path === path)?.binary
      ? { omitted: "binary" }
      : { oldText: `// ${path}\nnow\n`, newText: `// ${path}\nafter\n` };

  const api = {
    async forkSession(sessionId: string, body: ForkBody): Promise<ForkResult> {
      const source = sessions.find((s) => s.id === sessionId);
      if (!source) throw new ApiError("session not found", 404, "not_found");
      const { rows, at } = locate(sessionId, body.turnId);
      const through = body.include === "through";
      const end = through ? rows.reduce((last, e, i) => (e.turnId === body.turnId ? i + 1 : last), at) : at;
      const session: Session = {
        ...structuredClone(source),
        id: `${sessionId}-fork-${++seq}`,
        name: `${source.name ?? "agent"} (fork)`,
        isMain: false,
        createdAt: nowIso(),
      };
      sessions.push(session);
      transcripts.set(session.id, rows.slice(0, end).map((e) => ({ ...e, sessionId: session.id })));
      emit({
        type: "session:created",
        sessionId: session.id,
        worktreeId: session.worktreeId,
        projectId: session.projectId,
        sessionType: session.type,
        snapshot: session,
      });
      return { session, memory: "exact", ...(through ? {} : { message: returned(rows[at]!) }) };
    },

    async revertPreview(sessionId: string, turnId: string): Promise<RevertPreview> {
      return previewOf(sessionId, turnId);
    },

    async revertDiff(_sessionId: string, _turnId: string, path: string): Promise<RevertDiff> {
      return diff(path);
    },

    async revertSession(sessionId: string, body: RevertBody): Promise<RevertResult> {
      const { rows, at } = locate(sessionId, body.turnId);
      if (changePlan) {
        changePlan = false;
        const preview = previewOf(sessionId, body.turnId);
        preview.files[0]!.verdict = "conflict";
        throw new PlanChangedError("files changed", 409, preview);
      }
      const removed = rows.slice(at);
      const message = returned(rows[at]!);
      const revertId = `revert-${++seq}`;
      const card: NormalizedEvent = {
        id: revertId,
        sessionId,
        ts: nowIso(),
        provider: "claude",
        kind: "revert",
        ...(rows[at]!.logSeq != null ? { logSeq: rows[at]!.logSeq! + removed.length } : {}),
        revertCard: {
          revertId,
          revertedTo: rows[at]!.ts,
          messagesRemoved: userCount(removed),
          filesReverted: body.files.length,
          memory: "exact",
        },
      };
      reverted.set(sessionId, {
        revertId,
        removed,
        message,
        ...(body.replacedDraft ? { replacedDraft: body.replacedDraft } : {}),
      });
      transcripts.set(sessionId, [...rows.slice(0, at), card]);
      emit({ type: "session:history_changed", sessionId, removedTurnIds: turnIds(removed), reload: false });
      emit({ type: "session:message", sessionId, event: card });
      emitMeta(sessionId, revertId);
      return { revertId, message, memory: "exact", filesReverted: body.files.length };
    },

    async undoPreview(sessionId: string): Promise<UndoPreview> {
      const record = activeRevert(sessionId);
      return {
        revertId: record.revertId,
        messagesRestored: userCount(record.removed),
        files: structuredClone(FILES).map((f) => ({ ...f, verdict: f.verdict === "conflict" ? "edited" : "clean" })),
        message: record.message,
        ...(record.replacedDraft ? { replacedDraft: record.replacedDraft } : {}),
      };
    },

    async undoDiff(_sessionId: string, path: string): Promise<RevertDiff> {
      return diff(path);
    },

    async undoRevert(sessionId: string, body: UndoBody): Promise<UndoResult> {
      const record = activeRevert(sessionId);
      if (record.revertId !== body.revertId) throw new ApiError("undo expired", 409, "undo_expired");
      const rows = transcripts.get(sessionId) ?? [];
      transcripts.set(sessionId, [...rows.filter((e) => e.id !== record.revertId), ...record.removed]);
      reverted.delete(sessionId);
      emit({ type: "session:history_changed", sessionId, removedTurnIds: [], reload: true });
      emitMeta(sessionId);
      return { ok: true };
    },
  };

  return {
    api,
    /** Test hook: the next Revert finds the files changed. */
    changePlanOnNextRevert() {
      changePlan = true;
    },
  };
}
