import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { ReviewApiError } from "@/api/errors";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useCommentsListStore } from "../data/useCommentsListStore";
import { useCommentStore } from "../data/useCommentStore";
import { useCommentSend } from "./useCommentSend";

const scope = { scopeKind: "worktree" as const, scopeId: "wt-1" };

beforeEach(() => {
  localStorage.clear();
  useCommentStore.getState().reset();
  useCommentsListStore.setState({ byScope: {} });
  useWorkspaceStore.setState({ activeWorktreeId: "wt-1", sessionStates: {} } as never);
});

/** Three comments attached to the Rich Chat agent `sess-main`; `sess-agent2` is a Terminal agent. */
async function setup() {
  const sessions = await createMockApi().listSessions();
  Object.assign(sessions.find((s) => s.id === "sess-main")!, { channel: "json", state: "idle" });
  Object.assign(sessions.find((s) => s.id === "sess-agent2")!, { channel: "tmux", state: "idle", modeId: "mode-1" });
  const api = createMockApi({ sessions });
  useServerStore.setState({ sessions: await api.listSessions(), worktrees: await api.listWorktrees() } as never);
  for (const id of ["a", "b", "c"]) {
    await api.createCommentThread("wt-1", "worktree", {
      id,
      text: `text ${id}`,
      target: { kind: "text", surface: "file", path: "src/App.tsx", pathKind: "repo", quote: "q", prefix: "", suffix: "", occurrence: 0 },
    });
  }
  const hook = renderHook(() => useCommentSend(api, scope));
  await waitFor(() => expect(hook.result.current.ticks.tickedIds).toEqual(["a", "b", "c"]));
  return { api, hook };
}

describe("comment ticks", () => {
  it("sends only the ticked comments to a Rich Chat agent", async () => {
    const { api, hook } = await setup();
    const send = vi.spyOn(api, "sendChat");
    act(() => hook.result.current.ticks.toggle("b"));
    await waitFor(() => expect(hook.result.current.ticks.tickedIds).toEqual(["a", "c"]));
    act(() => hook.result.current.onSend());
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls[0]![5]).toEqual(["a", "c"]);
  });

  it("sends only the ticked comments to a Terminal agent, without attaching", async () => {
    const { api, hook } = await setup();
    const some = vi.spyOn(api, "attachSomeCommentThreads");
    const send = vi.spyOn(api, "createTerminalDelivery");
    await waitFor(() => expect(hook.result.current.agents.find((a) => a.id === "sess-agent2")?.disabled).toBe(false));
    act(() => hook.result.current.onPick("sess-agent2"));
    expect(hook.result.current.ticks.mode).toBe("terminal");
    act(() => hook.result.current.ticks.toggle("a"));
    await waitFor(() => expect(hook.result.current.target?.canSend).toBe(true));
    act(() => hook.result.current.onSend());
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls[0]![2].threadIds).toEqual(["b", "c"]);
    expect(some).not.toHaveBeenCalled();
  });

  it("keeps a comment left out of a Terminal send out when switching back to a Rich Chat agent", async () => {
    const { api, hook } = await setup();
    const send = vi.spyOn(api, "sendChat");
    await waitFor(() => expect(hook.result.current.agents.find((a) => a.id === "sess-agent2")?.disabled).toBe(false));
    act(() => hook.result.current.onPick("sess-agent2"));
    act(() => hook.result.current.ticks.toggle("a"));
    act(() => hook.result.current.onPick("sess-main"));
    await waitFor(() => expect(hook.result.current.ticks.mode).toBe("attach"));
    await waitFor(() => expect(hook.result.current.ticks.tickedIds).toEqual(["b", "c"]));
    await waitFor(() => expect(hook.result.current.busy).toBe(false));
    act(() => hook.result.current.onSend());
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls[0]![5]).toEqual(["b", "c"]);
  });

  it("unticking the last leaves nothing ticked, and ticking again returns to the same agent", async () => {
    const { api, hook } = await setup();
    for (const id of ["a", "b", "c"]) act(() => hook.result.current.ticks.toggle(id));
    await waitFor(() => expect(useCommentsListStore.getState().byScope["wt-1"]?.pendingTicks).toEqual({}));
    expect(hook.result.current.ticks.tickedIds).toEqual([]);
    expect(hook.result.current.ticks.target?.id).toBe("sess-main");
    const some = vi.spyOn(api, "attachSomeCommentThreads");
    act(() => hook.result.current.ticks.toggle("b"));
    await waitFor(() => expect(some).toHaveBeenCalledWith("wt-1", "worktree", "sess-main", ["b"]));
  });

  it("writes quick toggles in order, and Send waits for them", async () => {
    const { api, hook } = await setup();
    const real = api.attachSomeCommentThreads.bind(api);
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.spyOn(api, "attachSomeCommentThreads").mockImplementation(async (...args) => {
      order.push(args[3].join());
      if (order.length === 1) await held;
      return real(...args);
    });
    const send = vi.spyOn(api, "sendChat");
    act(() => hook.result.current.ticks.toggle("a"));
    act(() => hook.result.current.ticks.toggle("b"));
    act(() => hook.result.current.onSend());
    expect(order).toEqual(["a"]);
    expect(send).not.toHaveBeenCalled();
    act(() => release());
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(order).toEqual(["a", "b"]);
    expect(send.mock.calls[0]![5]).toEqual(["c"]);
  });

  it("never falls back to attaching everything when the daemon has no attach-some", async () => {
    const { api, hook } = await setup();
    vi.spyOn(api, "attachSomeCommentThreads").mockRejectedValue(new ReviewApiError("Not Found", 404, undefined));
    const all = vi.spyOn(api, "attachCommentThreads");
    act(() => hook.result.current.ticks.toggle("a"));
    await waitFor(() => expect(hook.result.current.error).toBe("Restart vibe-station to tick single comments"));
    expect(hook.result.current.ticks.supported).toBe(false);
    expect(all).not.toHaveBeenCalled();
  });

  it("reads the list again before picking an agent after a reconnect, so unticked comments stay out", async () => {
    const { api, hook } = await setup();
    act(() => hook.result.current.ticks.toggle("b"));
    await waitFor(() => expect(hook.result.current.ticks.tickedIds).toEqual(["a", "c"]));
    await waitFor(() => expect(useCommentsListStore.getState().byScope["wt-1"]?.pendingTicks).toEqual({}));
    act(() => useCommentStore.getState().markOffline());
    const all = vi.spyOn(api, "attachCommentThreads");
    const some = vi.spyOn(api, "attachSomeCommentThreads");
    act(() => hook.result.current.onPick("sess-main"));
    await waitFor(() => expect(some).toHaveBeenCalledWith("wt-1", "worktree", "sess-main", ["a", "c"]));
    expect(all).not.toHaveBeenCalled();
  });

  it("attaches nothing when the daemon it reconnects to can't leave the unticked out", async () => {
    const { api, hook } = await setup();
    act(() => hook.result.current.ticks.toggle("b"));
    await waitFor(() => expect(hook.result.current.ticks.tickedIds).toEqual(["a", "c"]));
    await waitFor(() => expect(useCommentsListStore.getState().byScope["wt-1"]?.pendingTicks).toEqual({}));
    const list = api.listCommentThreads.bind(api);
    vi.spyOn(api, "listCommentThreads").mockImplementation(async (...args) => ({ ...(await list(...args)), attachByThreadIds: false }));
    act(() => useCommentStore.getState().markOffline());
    const all = vi.spyOn(api, "attachCommentThreads");
    act(() => hook.result.current.onPick("sess-main"));
    await waitFor(() => expect(hook.result.current.error).toBe("Restart vibe-station to tick single comments"));
    expect(all).not.toHaveBeenCalled();
  });

  it("detaches a comment attached elsewhere while offline, instead of taking it along", async () => {
    const { api, hook } = await setup();
    act(() => hook.result.current.ticks.toggle("b"));
    await waitFor(() => expect(hook.result.current.ticks.tickedIds).toEqual(["a", "c"]));
    await waitFor(() => expect(useCommentsListStore.getState().byScope["wt-1"]?.pendingTicks).toEqual({}));
    act(() => useCommentStore.getState().markOffline());
    // Another window attaches `b` again; this one only learns of it from the refetch.
    await api.attachSomeCommentThreads("wt-1", "worktree", "sess-main", ["b"]);
    const some = vi.spyOn(api, "attachSomeCommentThreads");
    act(() => hook.result.current.onPick("sess-main"));
    await waitFor(() => expect(some).toHaveBeenCalledWith("wt-1", "worktree", "sess-main", ["a", "c"]));
    expect(some).toHaveBeenCalledWith("wt-1", "worktree", null, ["b"]);
  });

  it("starts no agent when the only ticked comment is gone after a reconnect", async () => {
    const { api, hook } = await setup();
    act(() => hook.result.current.ticks.toggle("b"));
    act(() => hook.result.current.ticks.toggle("c"));
    await waitFor(() => expect(hook.result.current.ticks.tickedIds).toEqual(["a"]));
    await waitFor(() => expect(useCommentsListStore.getState().byScope["wt-1"]?.pendingTicks).toEqual({}));
    act(() => useCommentStore.getState().markOffline());
    await api.deleteCommentDraft("a");
    const create = vi.spyOn(api, "createDraftSession");
    const all = vi.spyOn(api, "attachCommentThreads");
    act(() => hook.result.current.onNewAgent());
    await waitFor(() => expect(hook.result.current.error).toBe("Some comments changed, review and send again."));
    expect(create).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
  });
});
