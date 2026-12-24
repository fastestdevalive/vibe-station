import { beforeEach, describe, expect, it, vi } from "vitest";
import { createClientApi } from "./client";
import { ReviewApiError } from "./errors";

vi.stubGlobal("window", { location: { origin: "http://localhost:3000" } });

let fetchMock: ReturnType<typeof vi.fn>;
type Call = [input: string, init?: RequestInit];

function res(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, statusText: "", headers: new Headers(), json: async () => body, text: async () => text };
}
const body = (n: number) => JSON.parse((fetchMock.mock.calls[n] as Call)[1]!.body as string);

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

describe("comment client routes", () => {
  it("threads, terminal deliveries, readiness and restore hit their routes", async () => {
    fetchMock.mockResolvedValue(res(200, { thread: { id: "t" }, threads: [], delivery: { id: "d" }, readiness: "ready", ok: true, restored: 1 }));
    const api = createClientApi();
    const url = (n: number) => (fetchMock.mock.calls[n] as Call)[0];
    await api.listCommentThreads("w 1", "worktree", { status: "all" });
    expect(url(0)).toBe("/api/worktrees/w%201/comment-threads?status=all");
    await api.attachCommentThreads("p", "project", null);
    expect(url(1)).toBe("/api/projects/p/comment-threads/attach");
    expect(body(1)).toEqual({ sessionId: null });
    await api.restoreTurnComments("s1", "t1");
    expect(url(2)).toBe("/api/sessions/s1/chat/turns/t1/restore-comments");
    await api.createTerminalDelivery("w", "worktree", { terminalDeliveryId: "d", sessionId: "s", threadIds: ["a"] });
    expect(url(3)).toBe("/api/worktrees/w/terminal-deliveries");
    await api.cancelTerminalDelivery("d");
    expect(url(4)).toBe("/api/terminal-deliveries/d");
    expect(await api.terminalReadiness("s")).toBe("ready");
  });

  it("failures are ReviewApiError carrying the daemon's error code and remaining / limit / unit", async () => {
    fetchMock.mockResolvedValueOnce(res(409, { error: "comments_changed", message: "changed", remaining: 2 }));
    const api = createClientApi();
    const err = await api.sendChat("s", "", undefined, true, undefined, ["a", "b", "c"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewApiError);
    expect(err).toMatchObject({ status: 409, code: "comments_changed", info: { remaining: 2 } });
    fetchMock.mockResolvedValueOnce(res(413, { error: "comments_too_large", message: "big", limit: 131072, unit: "bytes" }));
    const err2 = await api.createTerminalDelivery("w", "worktree", { terminalDeliveryId: "d", sessionId: "s", threadIds: ["a"] }).catch((e: unknown) => e);
    expect(err2).toMatchObject({ code: "comments_too_large", info: { limit: 131072, unit: "bytes" } });
  });

  it("send routes carry threadIds only when given; queued edit and draft start pass their fields", async () => {
    fetchMock.mockResolvedValue(res(202, { turnId: "t", id: "i", fireAt: "x", ok: true }));
    const api = createClientApi();
    await api.sendChat("s", "hi");
    expect(body(0)).toEqual({ message: "hi", clientMessageId: expect.any(String) });
    await api.sendChat("s", "", undefined, true, undefined, ["a"]);
    expect(body(1)).toEqual({ message: "", queue: true, threadIds: ["a"], clientMessageId: expect.any(String) });
    await api.scheduleMessage("s", "", "2030-01-01T00:00:00Z", undefined, ["a", "b"]);
    expect(body(2)).toEqual({ message: "", fireAt: "2030-01-01T00:00:00Z", threadIds: ["a", "b"] });
    await api.resubmitQueuedTurn("s", "t", { edited: false, keepComments: false });
    expect(body(3)).toEqual({ edited: false, keepComments: false });
    await api.startDraft("d", { draftPrompt: "", draftConfig: {} as never, threadIds: ["a"] });
    expect(body(4)).toMatchObject({ draftPrompt: "", threadIds: ["a"] });
  });
});
