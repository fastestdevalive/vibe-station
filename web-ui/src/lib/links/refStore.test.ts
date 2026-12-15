import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import { DEFAULT_WORKTREE_LAYOUT, useWorkspaceStore } from "../../hooks/useStore";
import { openEntityLink } from "./openEntityLink";
import { confirmedCommit, REF_BATCH_MS, REF_MISS_TTL_MS, requestRefs, resetRefStore, useRefStore } from "./refStore";
import type { LinkContext } from "./types";

const FULL = "a".repeat(40);

function makeApi(impl?: (id: string, body: { shas: string[] }) => unknown) {
  const resolveRefs = vi.fn(async (id: string, body: { shas: string[] }) => {
    if (impl) return impl(id, body);
    return { commits: Object.fromEntries(body.shas.filter((s) => s === "abc1234").map((s) => [s, FULL])), forge: null };
  });
  return { api: { resolveRefs } as unknown as ApiInstance, resolveRefs };
}

describe("refStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRefStore();
  });
  afterEach(() => vi.useRealTimers());

  it("7.T4 batches many mentions into one call and dedupes in-flight requests", async () => {
    const { api, resolveRefs } = makeApi();
    requestRefs(api, "w1", "worktree", ["abc1234", "def5678"]);
    requestRefs(api, "w1", "worktree", ["abc1234", "0123abc"]);
    await vi.advanceTimersByTimeAsync(REF_BATCH_MS + 1);
    expect(resolveRefs).toHaveBeenCalledTimes(1);
    expect(resolveRefs.mock.calls[0]?.[1].shas.sort()).toEqual(["0123abc", "abc1234", "def5678"]);
    expect(confirmedCommit("worktree", "w1", "abc1234")).toBe(FULL);
    expect(confirmedCommit("worktree", "w1", "def5678")).toBeUndefined();
  });

  it("splits more than 20 shas into several calls", async () => {
    const { api, resolveRefs } = makeApi();
    const shas = Array.from({ length: 45 }, (_, i) => `abc${String(1000 + i)}`);
    requestRefs(api, "w1", "worktree", shas);
    await vi.advanceTimersByTimeAsync(REF_BATCH_MS + 1);
    expect(resolveRefs.mock.calls.map((c) => c[1].shas.length)).toEqual([20, 20, 5]);
  });

  it("7.T4 a miss is cached for 30 s, then asked again; a hit is cached for good", async () => {
    const { api, resolveRefs } = makeApi();
    requestRefs(api, "w1", "worktree", ["abc1234", "def5678"]);
    await vi.advanceTimersByTimeAsync(REF_BATCH_MS + 1);
    requestRefs(api, "w1", "worktree", ["abc1234", "def5678"]);
    await vi.advanceTimersByTimeAsync(REF_BATCH_MS + 1);
    expect(resolveRefs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REF_MISS_TTL_MS);
    requestRefs(api, "w1", "worktree", ["abc1234", "def5678"]);
    await vi.advanceTimersByTimeAsync(REF_BATCH_MS + 1);
    expect(resolveRefs).toHaveBeenCalledTimes(2);
    expect(resolveRefs.mock.calls[1]?.[1].shas).toEqual(["def5678"]);
  });

  it("7.T4 a failed request leaves the sha unconfirmed (plain text)", async () => {
    const { api } = makeApi(() => {
      throw new Error("boom");
    });
    requestRefs(api, "w1", "worktree", ["abc1234"]);
    await vi.advanceTimersByTimeAsync(REF_BATCH_MS + 1);
    expect(confirmedCommit("worktree", "w1", "abc1234")).toBeUndefined();
    expect(useRefStore.getState().commits["worktree:w1:abc1234"]?.full).toBeNull();
  });

  it("requests the forge once per context, even with no shas", async () => {
    const { api, resolveRefs } = makeApi(() => ({ commits: {}, forge: { provider: "github", webUrl: "https://github.com/acme/demo" } }));
    requestRefs(api, "w1", "worktree", [], { forge: true });
    requestRefs(api, "w1", "worktree", [], { forge: true });
    await vi.advanceTimersByTimeAsync(REF_BATCH_MS + 1);
    expect(resolveRefs).toHaveBeenCalledTimes(1);
    expect(useRefStore.getState().forges["worktree:w1"]?.forge?.webUrl).toBe("https://github.com/acme/demo");
  });
});

describe("openEntityLink commit", () => {
  const ctx: LinkContext = { api: null, contextId: "w1", scope: "worktree", sessionId: "s1" };
  beforeEach(() => {
    resetRefStore();
    window.history.pushState({}, "", "/worktree/w1/s1");
    useWorkspaceStore.setState({
      activeWorktreeId: "w1",
      layoutByWorktree: { w1: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelVisible: false, toolPanelTab: "files" } },
      vcsSelectedCommitByWorktree: {},
    });
  });
  afterEach(() => window.history.pushState({}, "", "/"));

  it("7.T4 a commit tap selects it and reveals the VCS tab", async () => {
    openEntityLink({ kind: "commit", sha: FULL }, ctx);
    await Promise.resolve();
    const st = useWorkspaceStore.getState();
    expect(st.vcsSelectedCommitByWorktree["w1"]?.sha).toBe(FULL);
    expect(st.layoutByWorktree["w1"]?.toolPanelVisible).toBe(true);
    expect(st.layoutByWorktree["w1"]?.toolPanelTab).toBe("vcs");
  });
});
