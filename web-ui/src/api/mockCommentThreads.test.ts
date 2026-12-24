import { describe, expect, it } from "vitest";
import { createMockCommentThreads, type MockCommentSession } from "./mockComments";
import type { CreateCommentThreadRequest, WSEvent } from "./types";

const chat = (id: string, over: Partial<MockCommentSession> = {}): MockCommentSession => ({
  id,
  type: "agent",
  channel: "json",
  isMain: false,
  ...over,
});

const req = (id: string): CreateCommentThreadRequest => ({
  id,
  text: "rename",
  target: {
    kind: "text",
    surface: "file",
    path: "src/a.rs",
    pathKind: "repo",
    quote: "fn main()",
    prefix: "",
    suffix: "",
    occurrence: 0,
  },
});

function setup() {
  const events: WSEvent[] = [];
  const mock = createMockCommentThreads(
    (e) => events.push(e),
    () => "main",
    () => [chat("other"), chat("main", { isMain: true })],
  );
  return { mock, events };
}

describe("mock comment threads", () => {
  it("creates a draft attached to the main chat, and keeps the row through send and draft reply", async () => {
    const { mock, events } = setup();
    const t = await mock.createCommentThread("wt", "worktree", req("t1"));
    expect(t).toMatchObject({ number: 1, key: "src/a.rs", messages: [{ state: "draft", attachedTo: "main" }] });
    expect(events.at(-1)).toMatchObject({ type: "comment-threads:changed", upserted: [{ id: "t1" }], deleted: [] });

    mock.__commentThreads.send("main", ["t1"], "turn-1");
    await mock.resolveCommentThread("t1");
    const replied = await mock.putCommentDraft("t1", "again");
    expect(replied.resolvedAt).toBeUndefined();
    expect(replied.messages.map((m) => m.state)).toEqual(["sent", "draft"]);
  });

  it("keeps one unsent message per thread", async () => {
    const { mock } = setup();
    await mock.createCommentThread("wt", "worktree", req("t1"));
    expect((await mock.putCommentDraft("t1", "edited")).messages).toMatchObject([{ text: "edited" }]);
    mock.__commentThreads.beginSend("main", ["t1"], "s1");
    await expect(mock.putCommentDraft("t1", "late")).rejects.toMatchObject({ code: "sending" });
    await expect(mock.resolveCommentThread("t1")).rejects.toMatchObject({ code: "has_draft" });
    mock.__commentThreads.cancelSend("s1");
    expect((await mock.getCommentThread("t1")).messages).toMatchObject([{ state: "draft", attachedTo: "main" }]);
  });

  it("attaches and detaches every draft of the scope", async () => {
    const { mock } = setup();
    await mock.createCommentThread("wt", "worktree", req("t1"));
    await mock.createCommentThread("wt", "worktree", { ...req("t2"), attach: false });
    expect(await mock.attachCommentThreads("wt", "worktree", "other")).toEqual({
      attachedTo: "other",
      threadIds: ["t1", "t2"],
    });
    await mock.attachCommentThreads("wt", "worktree", null);
    expect((await mock.listCommentThreads("wt")).attachedTo).toBeNull();
  });

  it("terminal delivery: one in flight per session, cancel gives the drafts back, sent finishes", async () => {
    const { mock } = setup();
    await mock.createCommentThread("wt", "worktree", req("t1"));
    await mock.createCommentThread("wt", "worktree", req("t2"));
    const body = { sessionId: "term", threadIds: ["t1"] };
    await mock.createTerminalDelivery("wt", "worktree", { ...body, terminalDeliveryId: "d1" });
    await expect(
      mock.createTerminalDelivery("wt", "worktree", { ...body, threadIds: ["t2"], terminalDeliveryId: "d2" }),
    ).rejects.toMatchObject({ code: "delivery_in_flight" });
    await mock.cancelTerminalDelivery("d1");
    expect((await mock.getCommentThread("t1")).messages[0]!.state).toBe("draft");
    await mock.createTerminalDelivery("wt", "worktree", { ...body, terminalDeliveryId: "d3" });
    mock.__commentThreads.setDeliveryState("d3", "sent");
    expect((await mock.getCommentThread("t1")).messages[0]!.state).toBe("sent");
  });
});
