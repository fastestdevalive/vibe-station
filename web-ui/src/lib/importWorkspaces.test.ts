import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/api/types";
import { useWorkspaceStore, type WorkspaceDoc } from "@/hooks/useStore";
import { importWorkspaces, planWorkspaceImport } from "./importWorkspaces";

const session = (id: string, type = "agent") => ({ id, type, state: "idle" }) as Session;
const doc = (id: string, sessionIds: string[]): WorkspaceDoc => ({
  id,
  name: id,
  contextKey: "wt",
  mode: "free",
  tiles: sessionIds.map((sessionId) => ({ id: `tile-${sessionId}`, kind: sessionId[0] === "t" ? "terminal" : "agent", sessionId })),
  tree: null,
  freeRects: {},
});

describe("importWorkspaces", () => {
  beforeEach(() => useWorkspaceStore.setState({ workspaceDocs: {}, workspaceOrder: {} }));

  it("makes agents members, keeps terminals as layout tabs and skips dead sessions", () => {
    const body = planWorkspaceImport(doc("w", ["a", "t1", "gone"]), [session("a"), session("t1", "terminal")])!;
    expect(body).toMatchObject({ name: "w", importKey: "w", members: [{ kind: "session", sessionId: "a" }] });
    const layout = body.layout as { tabs: Record<string, unknown> };
    expect(Object.keys(layout.tabs).sort()).toEqual(["agent:a", "dashboard", "terminal:t1"]);
  });

  it("removes a doc only once its space exists, and keeps a doc whose sessions are all unknown", async () => {
    useWorkspaceStore.setState({
      workspaceDocs: { ok: doc("ok", ["a"]), fails: doc("fails", ["a"]), unknown: doc("unknown", ["gone"]) },
    });
    const createSpace = vi.fn(async (body: { name: string }) => {
      if (body.name === "fails") throw new Error("offline");
      return { id: `sp-${body.name}` };
    });
    const api = {
      createSpace,
      getOrderedList: vi.fn(async () => ({ scopeKey: "spaces", itemIds: [], updatedAt: null })),
      setOrderedList: vi.fn(async () => ({ ok: true })),
    };
    await importWorkspaces(api as never, [session("a")]);
    expect(Object.keys(useWorkspaceStore.getState().workspaceDocs).sort()).toEqual(["fails", "unknown"]);
    expect(api.setOrderedList).toHaveBeenCalledWith("spaces", ["sp-ok"]);
  });
});
