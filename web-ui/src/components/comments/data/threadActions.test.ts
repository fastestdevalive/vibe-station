import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { CommentTarget, TerminalDelivery } from "@/api/types";
import { useSurfaceComments } from "../surface/useSurfaceComments";
import { listResponse, makeThread } from "../testThreads";
import { createComment, retryDelivery } from "./threadActions";
import { useUnfinishedStore } from "./unfinished";
import { useCommentStore } from "./useCommentStore";

describe("retrying a Terminal send", () => {
  it("is a new delivery of only the comments that are still drafts", async () => {
    useCommentStore.getState().reset();
    const gone = makeThread({ id: "t2", number: 2, messages: [{ id: "m2", author: "user", text: "sent since", state: "sent", createdAt: "x", updatedAt: "x" }] });
    useCommentStore.getState().replace("wt-1", "worktree", listResponse([makeThread(), gone]));
    const api = createMockApi();
    const create = vi.spyOn(api, "createTerminalDelivery").mockResolvedValue({ delivery: { id: "d2", state: "waiting" } as TerminalDelivery });

    await retryDelivery(api, { scopeKind: "worktree", scopeId: "wt-1" }, { id: "d1", sessionId: "s1", threadIds: ["t1", "t2", "t3"] } as TerminalDelivery);

    expect(create.mock.calls[0]![2]).toMatchObject({ sessionId: "s1", threadIds: ["t1"] });
    expect(create.mock.calls[0]![2].terminalDeliveryId).not.toBe("d1");
  });
});

const target: CommentTarget = { kind: "page", key: "localhost:5199/a", size: { w: 10, h: 10 }, region: { x: 0, y: 0 } };

describe("adding a comment again", () => {
  it("writes the new text even when the first one was already sent", async () => {
    const api = createMockApi();
    const sent = makeThread({ id: "n1", messages: [{ id: "m1", author: "user", text: "first", state: "sent", createdAt: "x", updatedAt: "x" }] });
    vi.spyOn(api, "createCommentThread").mockResolvedValue(sent);
    const put = vi.spyOn(api, "putCommentDraft").mockResolvedValue(sent);
    const scope = { scopeKind: "worktree", scopeId: "wt-1" } as const;

    await createComment(api, scope, { id: "n1", target, text: "first" });
    // The daemon strips control characters before storing: this is the same text.
    await createComment(api, scope, { id: "n1", target, text: "fir\u001bst\u0000" });
    expect(put).not.toHaveBeenCalled();
    await createComment(api, scope, { id: "n1", target, text: "first, and more" });
    expect(put).toHaveBeenCalledWith("n1", "first, and more");
  });

  it("keeps text typed after Add, and drops the entry once the box is emptied", async () => {
    const api = createMockApi();
    const { result } = renderHook(() => useSurfaceComments(api, { scopeKind: "worktree", scopeId: "wt-1" }, "page", "localhost:5199/a"));
    const keep = (text: string) => result.current.unfinished.keep({ threadId: "n2", target, picture: null, text });
    const kept = () => useUnfinishedStore.getState().items.map((u) => u.text);

    await act(async () => {
      keep("first");
      const saving = result.current.create({ id: "n2", target, text: "first" });
      keep("first, and more");
      await saving;
    });
    expect(kept()).toEqual(["first, and more"]);
    act(() => keep("  "));
    expect(kept()).toEqual([]);
  });
});
