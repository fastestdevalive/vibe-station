import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { CreateCommentThreadRequest } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { listResponse, makeThread } from "../testThreads";
import { useCommentsSync } from "./useCommentsSync";
import { useCommentStore } from "./useCommentStore";

const req = (id: string): CreateCommentThreadRequest => ({
  id,
  text: "hello",
  target: { kind: "text", surface: "file", path: "src/App.tsx", pathKind: "repo", quote: "q", prefix: "", suffix: "", occurrence: 0 },
});
const ids = () => useCommentStore.getState().byScope["wt-1"]!.threads.map((t) => t.id);

function Harness({ api }: { api: ReturnType<typeof createMockApi> }) {
  useCommentsSync(api);
  return null;
}

describe("useCommentsSync", () => {
  beforeEach(() => {
    useCommentStore.getState().reset();
    useWorkspaceStore.setState({ activeWorktreeId: "wt-1" });
  });

  it("loads the active scope on mount and applies comment-threads:changed", async () => {
    const api = createMockApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    await act(async () => void (await api.createCommentThread("wt-1", "worktree", req("n1"))));
    expect(ids()).toEqual(["n1"]);
    await act(async () => void (await api.deleteCommentDraft("n1")));
    expect(ids()).toEqual([]);
  });

  it("refetches every loaded scope on ws:resync and on ws:open", async () => {
    const api = createMockApi();
    const spy = vi.spyOn(api, "listCommentThreads");
    render(<Harness api={api} />);
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    expect(spy).toHaveBeenCalledTimes(1);
    // a comment appears that no event told us about (a dropped broadcast)
    await api.createCommentThread("wt-1", "worktree", req("late"));
    useCommentStore.getState().reset();
    useCommentStore.getState().replace("wt-1", "worktree", listResponse([]));
    act(() => api.__test.emit({ type: "ws:resync" }));
    await waitFor(() => expect(ids()).toEqual(["late"]));
    expect(spy).toHaveBeenCalledTimes(2);
    act(() => api.__test.emit({ type: "ws:open" } as never));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(3));
  });

  it("applies terminal-delivery:updated to a loaded scope", async () => {
    const api = createMockApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    act(() => api.__test.emit({ type: "terminal-delivery:updated", delivery: { id: "d", scopeKind: "worktree", scopeId: "wt-1", sessionId: "s", state: "pasting", threadIds: [], commentCount: 0, bytes: 0, updatedAt: "x" } }));
    expect(useCommentStore.getState().byScope["wt-1"]!.deliveries.d?.state).toBe("pasting");
  });

  it("a scope that is deleted is dropped", async () => {
    const api = createMockApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    useCommentStore.getState().upsertThread(makeThread());
    act(() => api.__test.emit({ type: "worktree:deleted", worktreeId: "wt-1" } as never));
    expect(useCommentStore.getState().byScope["wt-1"]).toBeUndefined();
  });

  it("a refetch merges a comment-threads:changed that arrived while it was in flight (review 8)", async () => {
    const api = createMockApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    const oldResp = listResponse([]);
    const fresh = makeThread({ id: "restored" });
    let release!: (v: typeof oldResp) => void;
    const spy = vi
      .spyOn(api, "listCommentThreads")
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockResolvedValue(listResponse([fresh]));
    act(() => api.__test.emit({ type: "ws:open" } as never)); // reconnect: GET #1 starts (held)
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    act(() =>
      api.__test.emit({ type: "comment-threads:changed", scopeId: "wt-1", upserted: [fresh], deleted: [] } as never),
    );
    expect(useCommentStore.getState().byScope["wt-1"]!.threads.map((c) => c.id)).toEqual(["restored"]);
    await act(async () => release(oldResp)); // the OLDER response lands afterwards
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2)); // superseded + refetched once
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]!.stale).toBe(false));
    expect(useCommentStore.getState().byScope["wt-1"]!.threads.map((c) => c.id)).toEqual(["restored"]);
  });

  it("W2-06 — a burst of events during a refetch does not restart it: one follow-up after the response lands", async () => {
    const api = createMockApi();
    render(<Harness api={api} />);
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    let release!: (v: ReturnType<typeof listResponse>) => void;
    const spy = vi
      .spyOn(api, "listCommentThreads")
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockResolvedValue(listResponse([]));
    act(() => api.__test.emit({ type: "ws:open" } as never));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 3; i++) {
      const c = makeThread({ id: `burst${i}`, number: i + 1 });
      act(() => api.__test.emit({ type: "comment-threads:changed", scopeId: "wt-1", upserted: [c], deleted: [] } as never));
    }
    expect(spy).toHaveBeenCalledTimes(1);
    await act(async () => release(listResponse([])));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]!.stale).toBe(false));
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
