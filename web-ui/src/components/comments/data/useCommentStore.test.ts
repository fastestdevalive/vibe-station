import { beforeEach, describe, expect, it } from "vitest";
import type { TerminalDelivery } from "@/api/types";
import { countsByPath } from "./commentSelectors";
import { listResponse, makeThread } from "../testThreads";
import { useCommentStore } from "./useCommentStore";

const st = () => useCommentStore.getState();
const scope = () => st().byScope["wt-1"]!;
const at = (id: string, number: number, updatedAt = "2026-01-01T00:00:00.000Z") => makeThread({ id, number, updatedAt });
const delivery: TerminalDelivery = {
  id: "d1",
  scopeKind: "worktree",
  scopeId: "wt-1",
  sessionId: "s",
  state: "timed_out",
  threadIds: [],
  commentCount: 0,
  bytes: 0,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => st().reset());

describe("useCommentStore", () => {
  it("ignores events for a scope nobody requested; one racing the first fetch marks it stale", () => {
    st().applyChanged({ scopeId: "wt-1", upserted: [at("a", 1)], deleted: [] });
    expect(st().byScope["wt-1"]).toBeUndefined();
    st().setLoading("wt-1", "worktree");
    st().applyChanged({ scopeId: "wt-1", upserted: [at("a", 1)], deleted: [] });
    expect(scope()).toMatchObject({ stale: true, threads: [] });
  });

  it("upserts by id in number order, never with an older copy, and removes only what the event deletes", () => {
    st().replace("wt-1", "worktree", listResponse([at("b", 2, "2026-01-02T00:00:00.000Z"), at("a", 1)]));
    st().applyChanged({ scopeId: "wt-1", upserted: [at("c", 3), { ...at("b", 2), key: "older" }], deleted: ["a"] });
    expect(scope().threads.map((t) => t.id)).toEqual(["b", "c"]);
    expect(scope().threads[0]!.key).toBe("src/App.tsx");
    expect(scope().nextNumber).toBe(4);
  });

  it("markAllStale flags loaded scopes, and a refetch keeps a finished delivery the server no longer lists", () => {
    st().replace("wt-1", "worktree", listResponse([]));
    st().applyDelivery(delivery);
    st().markAllStale();
    expect(scope().stale).toBe(true);
    st().replace("wt-1", "worktree", listResponse([]));
    expect(scope().stale).toBe(false);
    expect(scope().deliveries.d1?.state).toBe("timed_out");
  });

  it("counts by path are open threads plus not-finished ones", () => {
    const resolved = { ...at("b", 2), resolvedAt: "2026-01-02T00:00:00.000Z" };
    expect(countsByPath([at("a", 1), resolved], [{ key: "src/App.tsx" }]).get("src/App.tsx")).toBe(2);
  });

  it("counts a file's comments of any target kind, not a web page's", () => {
    const on = (id: string, key: string, pathKind?: "repo") => ({ ...at(id, 1), key, target: { kind: "video" as const, key, pathKind } });
    expect([...countsByPath([on("v", "demo.mp4", "repo"), on("p", "http://x/")], []).keys()]).toEqual(["demo.mp4"]);
  });
});
