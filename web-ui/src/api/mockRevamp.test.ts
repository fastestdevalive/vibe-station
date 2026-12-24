import { describe, expect, it, vi } from "vitest";
import { createClientApi } from "./client";
import { createMockApi } from "./mock";
import type { WSEvent } from "./types";

describe("mock Spaces / Vibes / folders / layouts", () => {
  it("a rule-joined agent shows in the space as viaRule and cannot be removed directly", async () => {
    const api = createMockApi();
    const space = await api.createSpace({
      name: "s",
      members: [{ kind: "folder", baseKind: "worktree", baseId: "wt-1", dir: "src" }],
    });
    const sess = await api.createSession({ worktreeId: "wt-1", modeId: null, type: "agent", dir: "src" });
    const members = (await api.getSpace(space.id)).members;
    const joined = members.find((m) => m.sessionId === sess.id)!;
    expect(joined.viaRule).toBe(true);
    await expect(api.removeSpaceMember(space.id, joined.id)).rejects.toMatchObject({ status: 409 });
    expect((await api.listWorktreeFolders("wt-1")).map((f) => [f.dir, f.sessionCount])).toEqual([["src", 1]]);
  });

  it("vibe chats are sessions of the vibe, and deleting the vibe removes them", async () => {
    const api = createMockApi();
    const events: string[] = [];
    api.on("vibe:deleted", (e: WSEvent) => events.push(e.type));
    const vibe = await api.createVibe({ name: "R", defaultCli: "claude" });
    const chat = await api.createVibeChat({ vibeId: vibe.id });
    expect(chat).toMatchObject({ vibeId: vibe.id, projectId: null });
    expect((await api.getVibe(vibe.id)).chatCount).toBe(1);
    await api.deleteVibe(vibe.id);
    expect((await api.listSessions()).some((s) => s.id === chat.id)).toBe(false);
    expect(events).toEqual(["vibe:deleted"]);
  });

  it("a stale layout rev is a 409 rev_conflict", async () => {
    const api = createMockApi();
    await api.putBaseLayout("worktree", "wt-1", "", { rev: 0, clientId: "a", json: { version: 1 } });
    await expect(
      api.putBaseLayout("worktree", "wt-1", "", { rev: 0, clientId: "b", json: { version: 1 } }),
    ).rejects.toMatchObject({ status: 409, code: "rev_conflict" });
  });
});

describe("client Vibe request shapes", () => {
  it("sends the bodies and methods the daemon accepts", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const api = createClientApi();
      await api.putVibeAbout("v", "x");
      await api.putVibeTopic("v", "t", "x");
      await api.patchVibePermissions("v", "ask");
      await api.replaceVibeMemory("v", "e", "x");
      const sent = (fetchSpy.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => [
        init.method,
        JSON.parse(init.body as string),
      ]);
      expect(sent).toEqual([
        ["PUT", { text: "x" }],
        ["PUT", { text: "x" }],
        ["PATCH", { permissionChoice: "ask" }],
        ["PATCH", { text: "x" }],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
