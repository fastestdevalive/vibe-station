import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { TerminalDelivery } from "@/api/types";
import { listResponse, makeThread } from "../testThreads";
import { retryDelivery } from "./threadActions";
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
