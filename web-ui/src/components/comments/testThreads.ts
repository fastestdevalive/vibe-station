import type { CommentThread, CommentThreadListResponse, TextTarget } from "@/api/types";
import type { RowComment } from "./text/rowComment";

const AT = "2026-01-01T00:00:00.000Z";

/** A row comment for the pure row / mark tests. */
export function makeRow(over: Partial<RowComment> = {}): RowComment {
  return {
    id: "c1",
    pin: 1,
    state: "open",
    surface: "file",
    lineStart: 1,
    lineEnd: 1,
    quote: "x",
    prefix: "",
    suffix: "",
    occurrence: 0,
    anchor: "anchored",
    text: "note",
    ...over,
  };
}

/** A text thread holding one unsent comment. */
export function makeThread(over: Partial<Omit<CommentThread, "target">> & { target?: Partial<TextTarget> } = {}): CommentThread {
  const { target, ...rest } = over;
  const path = target?.path ?? "src/App.tsx";
  return {
    id: "t1",
    scopeKind: "worktree",
    scopeId: "wt-1",
    number: 1,
    key: path,
    target: { kind: "text", surface: "file", path, pathKind: "repo", quote: "x", prefix: "", suffix: "", occurrence: 0, ...target },
    anchor: { state: "anchored" },
    messages: [{ id: "m1", author: "user", text: "note", state: "draft", createdAt: AT, updatedAt: AT }],
    createdAt: AT,
    updatedAt: AT,
    ...rest,
  };
}

export const listResponse = (threads: CommentThread[]): CommentThreadListResponse => ({
  threads,
  nextNumber: Math.max(0, ...threads.map((t) => t.number)) + 1,
  resolvedCount: threads.filter((t) => t.resolvedAt).length,
  attachedTo: null,
  terminalDeliveries: [],
});
