import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createClientApi } from "./client";
import { ApiError, isAccountError } from "./errors";
/** Creates a fake WebSocket class that auto-opens and records sent messages. */
function makeFakeWsFactory() {
  const sent: string[] = [];

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0; // CONNECTING initially
    onopen: (() => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;

    constructor(_url: string) {
      // Auto-open in next microtask — matches real WS behavior where handlers
      // are set synchronously after construction, then open fires async.
      Promise.resolve().then(() => {
        this.readyState = 1;
        if (this.onopen) this.onopen();
      });
    }

    send(data: string) {
      sent.push(data);
    }

    close() {
      this.readyState = 3;
    }
  }

  return { FakeWebSocket, sent };
}

// Stub window.location for wsUrl() / baseUrl()
vi.stubGlobal("window", {
  location: { origin: "http://localhost:3000" },
});

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) }));
});

/**
 * Parse sent messages and filter to chat:open or chat:close for a session.
 */
function chatMsgsFor(sent: string[], type: "chat:open" | "chat:close", sessionId: string) {
  return sent
    .map((s) => JSON.parse(s) as Record<string, unknown>)
    .filter((m) => m.type === type && m.sessionId === sessionId);
}

/** Controllable WebSocket: lets a test fire onopen/onclose/onmessage by hand. */
function makeControllableWsFactory() {
  const sent: string[] = [];
  const sockets: Array<{
    readyState: number;
    onopen: (() => void | Promise<void>) | null;
    onclose: ((ev: { code: number }) => void) | null;
    onerror: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    send: (d: string) => void;
    close: (code?: number) => void;
  }> = [];
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    onopen: (() => void | Promise<void>) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    constructor(_url: string) {
      sockets.push(this);
    }
    send(d: string) {
      sent.push(d);
    }
    close(code = 1000) {
      this.readyState = 3;
      this.onclose?.({ code });
    }
  }
  return { FakeWebSocket, sockets, sent };
}

describe("openChat / closeChat refcounting", () => {
  let sent: string[];
  let api: ReturnType<typeof createClientApi>;

  beforeEach(async () => {
    const factory = makeFakeWsFactory();
    vi.stubGlobal("WebSocket", factory.FakeWebSocket);
    sent = factory.sent;
    api = createClientApi();

    // Pre-warm: open a dummy session to establish the WS connection so the
    // onopen replay fires once for "warmup". This ensures subsequent openChat
    // calls hit an already-open WS and we can reason cleanly about counts.
    await api.openChat("__warmup__");
    await api.closeChat("__warmup__");
    // Clear tracking after warmup
    sent.splice(0);
  });

  it("1.T1 — openChat twice for same sessionId: chat:open sent once, second is a no-op on the wire", async () => {
    await api.openChat("sess-a");
    await api.openChat("sess-a"); // refCount 1→2, should NOT send

    const openMsgs = chatMsgsFor(sent, "chat:open", "sess-a");
    expect(openMsgs).toHaveLength(1);
  });

  it("1.T2 — closeChat once after two opens: chat:close not sent, refCount drops to 1", async () => {
    await api.openChat("sess-b");
    await api.openChat("sess-b");
    await api.closeChat("sess-b"); // 2→1, should NOT send close

    const closeMsgs = chatMsgsFor(sent, "chat:close", "sess-b");
    expect(closeMsgs).toHaveLength(0);
  });

  it("1.T3 — closeChat twice after two opens: chat:close sent once on second close", async () => {
    await api.openChat("sess-c");
    await api.openChat("sess-c");
    await api.closeChat("sess-c"); // 2→1, no close
    await api.closeChat("sess-c"); // 1→0, sends close

    const closeMsgs = chatMsgsFor(sent, "chat:close", "sess-c");
    expect(closeMsgs).toHaveLength(1);
  });

  it("reopenChat re-sends chat:open (no sinceSeq) while another subscriber holds the ref, without changing the refcount", async () => {
    await api.openChat("sess-r", 7);
    await api.openChat("sess-r"); // refs 2: a close+open would be a wire no-op
    sent.splice(0);

    await api.reopenChat("sess-r");
    const opens = chatMsgsFor(sent, "chat:open", "sess-r");
    expect(opens).toHaveLength(1);
    expect(opens[0]).not.toHaveProperty("sinceSeq");

    // Refcount unchanged: two closes are still needed before chat:close.
    await api.closeChat("sess-r");
    expect(chatMsgsFor(sent, "chat:close", "sess-r")).toHaveLength(0);
    await api.closeChat("sess-r");
    expect(chatMsgsFor(sent, "chat:close", "sess-r")).toHaveLength(1);
  });

  it("reopenChat with no subscriber falls back to a plain openChat", async () => {
    await api.reopenChat("sess-z");
    expect(chatMsgsFor(sent, "chat:open", "sess-z")).toHaveLength(1);
    await api.closeChat("sess-z");
    expect(chatMsgsFor(sent, "chat:close", "sess-z")).toHaveLength(1);
  });
});

/**
 * REGRESSION — remote socket cycling (see daemon `connection.ts` header).
 * These tests pin the client-side fixes:
 *  - the reconnect `sinceSeq` cursor advances from `chat:replay` (not just live
 *    `session:message`), and the client pages a bounded `chat:replay` toward
 *    the head while `hasMore` is true;
 *  - the reconnect backoff is NOT reset on every `onopen` — only after the
 *    connection has been stable for ~10s.
 */
describe("socket-cycling fixes (sinceSeq cursor + backoff)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("advances sinceSeq from a bounded chat:replay, pages while hasMore, and replays the delta on reconnect", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets, sent } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    sockets[0]!.onopen!();
    await api.openChat("sess-x"); // fresh open — no sinceSeq
    sent.splice(0);

    // Server sends a bounded replay page with a forward cursor + hasMore.
    sockets[0]!.onmessage!({
      data: JSON.stringify({
        type: "chat:replay",
        sessionId: "sess-x",
        events: [{ id: "e1", logSeq: 5 }, { id: "e2", logSeq: 7 }],
        nextSeq: 7,
        hasMore: true,
      }),
    });
    // The client immediately pages: re-requests with the advanced cursor.
    const pageReq = sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((m) => m.type === "chat:open" && m.sessionId === "sess-x");
    expect(pageReq?.sinceSeq).toBe(7);

    sent.splice(0);
    // Drop and reconnect — the reconnect must replay the DELTA from seq 7, not
    // the whole tail (otherwise the oversized delta would recur on every drop).
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(2);
    sockets[1]!.readyState = 1;
    await sockets[1]!.onopen!();
    const reOpen = sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((m) => m.type === "chat:open" && m.sessionId === "sess-x");
    expect(reOpen?.sinceSeq).toBe(7);
  });

  it("does NOT reset the reconnect backoff on a reconnect onopen before ~10s stable", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    sockets[0]!.onopen!();

    // First drop: backoff 1000 -> 1700; reconnect waits ~1000ms.
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(sockets.length).toBe(2);
    sockets[1]!.readyState = 1;
    sockets[1]!.onopen!(); // must NOT reset backoff to 1000 (the old bug)

    // Second drop: if backoff had been reset to 1000 on onopen, the reconnect
    // would fire at ~1000ms. With the fix it waits ~1700ms.
    sockets[1]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets.length).toBe(2); // reconnect not fired yet (backoff kept growing)
    await vi.advanceTimersByTimeAsync(700);
    expect(sockets.length).toBe(3); // fired at ~1700ms
  });
});

/**
 * Phase 3 (file-watch-leak fix) — client-side replay maps (`fileWatches` /
 * `treeWatches`) are refcounted so one consumer's `*:unwatch` doesn't drop the
 * replay entry another still-mounted consumer depends on. The daemon loses its
 * per-connection watch state on a drop, so the reconnect replay is the ONLY
 * thing that keeps the other consumer's live updates flowing — deleting the
 * entry early would silently strand it (the bug this pins).
 */
describe("file:watch / tree:watch reconnect-replay refcounting", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function fileWatchMsgs(sent: string[]) {
    return sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .filter((m) => m.type === "file:watch");
  }

  it("one consumer unwatching does not drop the replay entry another still holds; it is dropped only when the count reaches zero", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets, sent } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sent.splice(0);

    // Two consumers watch the same file path.
    await api.send({ type: "file:watch", worktreeId: "wt1", path: "a.rs" });
    await api.send({ type: "file:watch", worktreeId: "wt1", path: "a.rs" });
    // One consumer unwatches — count 2→1, replay entry must SURVIVE.
    await api.send({ type: "file:unwatch", worktreeId: "wt1", path: "a.rs" });

    sent.splice(0);
    // Drop and reconnect — the still-held watch must be replayed.
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(2);
    sockets[1]!.readyState = 1;
    await sockets[1]!.onopen!();
    expect(fileWatchMsgs(sent).filter((m) => m.worktreeId === "wt1" && m.path === "a.rs")).toHaveLength(1);

    // The remaining consumer unwatches — count 1→0, entry dropped. Reconnect
    // must NOT replay it.
    await api.send({ type: "file:unwatch", worktreeId: "wt1", path: "a.rs" });
    sent.splice(0);
    sockets[1]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(3);
    sockets[2]!.readyState = 1;
    await sockets[2]!.onopen!();
    expect(fileWatchMsgs(sent).filter((m) => m.worktreeId === "wt1" && m.path === "a.rs")).toHaveLength(0);
  });

  // Regression: the test above never leaves a key's replay count above 1
  // before a reconnect (it unwatches down to 1 first), so it can't tell the
  // fixed "replay N times" behavior apart from the old "replay once per key
  // regardless of count" bug — both produce exactly one replayed message in
  // that test. This one keeps count at 2 heading into a reconnect and checks
  // the wire directly: the daemon's `retain_file_watcher`/`retain_tree_watcher`
  // only take ONE global ref per (connection, key), and a repeat `*:watch`
  // for a key the (new, post-reconnect) connection already holds locally just
  // bumps ITS OWN local refcount without re-touching the shared registry — so
  // replaying a key exactly as many times as it has local subscribers is what
  // rebuilds the connection's local refcount to match reality. Replay it only
  // once (the bug) and the daemon's post-reconnect local refcount for that key
  // is 1 instead of 2: the first of the two consumers to unwatch releases the
  // connection's only global ref and closes the watcher out from under the
  // second, still-mounted one.
  it("replays a key as many times as it has local subscribers, not once per key — both survive independently after reconnect", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets, sent } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sent.splice(0);

    // Two consumers watch the same file path — count stays at 2, neither
    // ever unwatches before the reconnect.
    await api.send({ type: "file:watch", worktreeId: "wt1", path: "a.rs" });
    await api.send({ type: "file:watch", worktreeId: "wt1", path: "a.rs" });

    sent.splice(0);
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(2);
    sockets[1]!.readyState = 1;
    await sockets[1]!.onopen!();

    // The replay must send the key TWICE — once per local subscriber this
    // client had — not once per distinct key.
    expect(fileWatchMsgs(sent).filter((m) => m.worktreeId === "wt1" && m.path === "a.rs")).toHaveLength(2);

    // Confirm both consumers really are independent post-reconnect: the
    // first one unwatching must not drop the replay entry the second still
    // needs (same invariant the test above pins, now exercised starting
    // from a post-reconnect state instead of a pre-reconnect one).
    await api.send({ type: "file:unwatch", worktreeId: "wt1", path: "a.rs" });
    sent.splice(0);
    sockets[1]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(3);
    sockets[2]!.readyState = 1;
    await sockets[2]!.onopen!();
    expect(fileWatchMsgs(sent).filter((m) => m.worktreeId === "wt1" && m.path === "a.rs")).toHaveLength(1);
  });

  // Phase 1 (direct-session file-git parity) — a project-scope watch registered
  // before a disconnect must be replayed WITH `scope: "project"` on reconnect,
  // not silently dropped to worktree-scope (which the daemon's
  // `#[serde(default)]` would default to). This pins 1.7's replay-path edit:
  // the reconnect replay must reproduce the exact message shape it watched with
  // originally, including the `scope` field when it was present.
  it("replays a project-scope file watch with scope=project on reconnect", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets, sent } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sent.splice(0);

    await api.send({ type: "file:watch", worktreeId: "proj1", path: "a.rs", scope: "project" });

    sent.splice(0);
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(2);
    sockets[1]!.readyState = 1;
    await sockets[1]!.onopen!();

    const replayed = fileWatchMsgs(sent).filter((m) => m.worktreeId === "proj1" && m.path === "a.rs");
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.scope).toBe("project");
  });
});

/**
 * Phase 3 (direct-session file-git parity) — the actual client URL-building fix:
 * project-scope git-status / commits calls must route to `/projects/:id/...`
 * instead of `/worktrees/:id/...`. Every component test mocks the API object's
 * methods directly, so nothing pins that `client.ts`'s URL logic itself produces
 * the right path. These stub `fetch` directly and assert the URL.
 */
describe("project-scope URL routing (git-status / commits)", () => {
  let api: ReturnType<typeof createClientApi>;

  beforeEach(() => {
    api = createClientApi();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("listChangedPaths project scope hits /api/projects/<id>/changed-paths", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.listChangedPaths("proj1", "local", undefined, "project");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/projects/proj1/changed-paths");
  });

  it("listChangedPaths default scope (worktree) hits /api/worktrees/<id>/changed-paths", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.listChangedPaths("wt1", "local");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/worktrees/wt1/changed-paths");
  });

  it("resolveRefs vibe scope answers empty without a request (no such route)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.resolveRefs("v1", { shas: ["abc1234"] }, "vibe")).resolves.toEqual({ commits: {}, forge: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("listCommits project scope hits /api/projects/<id>/commits", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ commits: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.listCommits("proj1", 200, "project");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/projects/proj1/commits");
  });

  it("listCommits default scope (worktree) hits /api/worktrees/<id>/commits", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ commits: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.listCommits("wt1");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/worktrees/wt1/commits");
  });

  it("getDiff project scope hits /api/projects/<id>/diff/<path>", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(new Response("a diff", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await api.getDiff("proj1", "a.rs", "local", undefined, "project");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/projects/proj1/diff/a.rs");
  });

  it("getDiff default scope (worktree) hits /api/worktrees/<id>/diff/<path>", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(new Response("a diff", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await api.getDiff("wt1", "a.rs", "local");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/worktrees/wt1/diff/a.rs");
  });

  it("fileSearch project scope hits /api/projects/<id>/file-search", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ files: [], truncated: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.fileSearch("p1", "a b", 50, undefined, "project");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/projects/p1/file-search?q=a+b&limit=50");
  });

  it("fileSearch default scope (worktree) hits /api/worktrees/<id>/file-search", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ files: [], truncated: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.fileSearch("wt1", "a b", 50);
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/worktrees/wt1/file-search?q=a+b&limit=50");
  });

  it("submodule param is appended to getDiff/listChangedPaths/listCommits and omitted otherwise", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn((url: RequestInfo | URL) => {
      const u = String(url);
      calls.push(u);
      // listCommits parses `{commits}`; getDiff/listChangedPaths return arrays/text.
      const body = u.includes("/commits") ? JSON.stringify({ commits: [] }) : "[]";
      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    // present
    await api.getDiff("wt1", "a.rs", "local", undefined, "worktree", "vendor/widget");
    await api.listChangedPaths("wt1", "local", undefined, "worktree", "vendor/widget");
    await api.listCommits("wt1", 200, "worktree", "vendor/widget");
    expect(calls[0]).toContain("submodule=vendor%2Fwidget");
    expect(calls[1]).toContain("submodule=vendor%2Fwidget");
    expect(calls[2]).toContain("submodule=vendor%2Fwidget");

    // absent
    await api.getDiff("wt1", "a.rs", "local");
    await api.listChangedPaths("wt1", "local");
    await api.listCommits("wt1");
    expect(calls[3]).not.toContain("submodule=");
    expect(calls[4]).not.toContain("submodule=");
    expect(calls[5]).not.toContain("submodule=");
  });
});

describe("listSubmodules", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const json = (body: unknown) =>
    vi.fn((_url: RequestInfo | URL) =>
      Promise.resolve(
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }),
      ),
    );

  it("passes the base-relative fields through unchanged", async () => {
    const api = createClientApi();
    const row = {
      path: "vendor/x",
      sha: "a".repeat(40),
      shortSha: "aaaaaaa",
      branch: "main",
      subject: "s",
      status: "clean",
      headBranch: null,
      recorded: false,
      recordedSha: "b".repeat(40),
      dirty: 2,
      base: { kind: "differs", ahead: 1, behind: 4, pin: "c".repeat(40) },
      probeFailed: false,
    };
    const fetchMock = json({ submodules: [row] });
    vi.stubGlobal("fetch", fetchMock);
    const out = await api.listSubmodules("wt1");
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/api/worktrees/wt1/submodules");
    expect(out).toEqual([row]);
  });

  it("accepts a body from an older daemon without the new fields", async () => {
    const api = createClientApi();
    const row = { path: "vendor/x", sha: null, shortSha: null, branch: null, subject: null, status: "uninitialized" };
    vi.stubGlobal("fetch", json({ submodules: [row] }));
    const out = await api.listSubmodules("wt1");
    expect(out).toEqual([row]);
    expect(out[0]!.base).toBeUndefined();
    expect(out[0]!.dirty).toBeUndefined();
  });
});

describe("pong-liveness timeout (Phase 2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("2.T1 — force-closes the socket if no inbound frame arrives within 2x PING_INTERVAL_MS of a ping", async () => {
    vi.useFakeTimers();
    const { FakeWebSocket, sockets, sent } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sent.splice(0);

    // Advance to trigger the 25s ping
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sent.map((s) => JSON.parse(s))).toContainEqual({ type: "ping" });
    expect(sockets[0]!.readyState).toBe(1);

    // Advance 50s (2 * 25s) with NO inbound message. Socket must be closed locally.
    await vi.advanceTimersByTimeAsync(50_000);
    expect(sockets[0]!.readyState).toBe(3);
  });

  it("2.T2 — does NOT force-close when pong replies (or any frames) arrive in response to pings", async () => {
    vi.useFakeTimers();
    const { FakeWebSocket, sockets, sent } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sent.splice(0);

    // Advance to trigger first ping
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sent.map((s) => JSON.parse(s))).toContainEqual({ type: "ping" });

    // Respond with a pong before the 50s deadline
    await vi.advanceTimersByTimeAsync(10_000);
    sockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) });

    // Advance past the 50s mark from the ping
    await vi.advanceTimersByTimeAsync(45_000);
    // Connection must still be open
    expect(sockets[0]!.readyState).toBe(1);
  });
});

describe("reconnect bounds and disconnected state (Phase 3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("3.T2 — settles at 'disconnected' after exceeding MAX_RECONNECT_ATTEMPTS, and retryConnection() resets and reconnects", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    expect(api.getConnectionState()).toBe("online");

    // Close initial socket
    sockets[0]!.onclose!({ code: 1006 });
    expect(api.getConnectionState()).toBe("offline");

    // Cycle through 8 reconnect attempts (MAX_RECONNECT_ATTEMPTS = 8)
    const delays = [1100, 1800, 3000, 5000, 8500, 14500, 15500, 15500];
    for (let i = 1; i <= 8; i++) {
      await vi.advanceTimersByTimeAsync(delays[i - 1]!);
      expect(sockets.length).toBe(i + 1);
      // Fail this attempt
      sockets[i]!.onclose!({ code: 1006 });
    }

    // After 8 failures, the 9th scheduleReconnect exceeds MAX_RECONNECT_ATTEMPTS
    expect(api.getConnectionState()).toBe("disconnected");

    // A slow retry keeps going, without leaving "disconnected"
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets.length).toBe(10);
    expect(api.getConnectionState()).toBe("disconnected");
    sockets[9]!.onclose!({ code: 1006 });
    expect(api.getConnectionState()).toBe("disconnected");

    // Manual Retry: resets bounds and calls ensureWs() immediately
    api.retryConnection();
    expect(sockets.length).toBe(11);
    expect(api.getConnectionState()).toBe("connecting");

    // When new socket opens successfully, settles back to online
    sockets[10]!.readyState = 1;
    await sockets[10]!.onopen!();
    expect(api.getConnectionState()).toBe("online");
  });
});

describe("reconnect while something else wants the socket", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.stubGlobal("window", { location: { origin: "http://localhost:3000" } });
  });

  it("sends don't dial ahead of the backoff, and the `online` event does", async () => {
    vi.useFakeTimers();
    let online: () => void = () => {};
    vi.stubGlobal("window", {
      location: { origin: "http://localhost:3000" },
      addEventListener: (type: string, fn: () => void) => {
        if (type === "online") online = fn;
      },
    });
    const { FakeWebSocket, sockets } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sockets[0]!.onclose!({ code: 1006 });

    for (let i = 0; i < 20; i++) await api.sendKeystroke("s1", "a");
    expect(sockets.length).toBe(1);
    expect(api.getConnectionState()).toBe("offline");

    online();
    expect(sockets.length).toBe(2);
  });
});

describe("reconnect auth gate (Phase 4)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("4.T1 — on reconnect with a 401 from checkAuthStatus(), closes with 4401, emits auth:expired, never flips to online or emits ws:open", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    const authExpiredSpy = vi.fn();
    const wsOpenSpy = vi.fn();
    api.on("auth:expired", authExpiredSpy);
    api.on("ws:open", wsOpenSpy);

    // Initial connection succeeds
    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    expect(api.getConnectionState()).toBe("online");
    expect(wsOpenSpy).toHaveBeenCalledTimes(1);

    // Disconnect
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(2);

    // Daemon restarted: the auth check now fails (401)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));

    sockets[1]!.readyState = 1;
    await sockets[1]!.onopen!();

    // Must NOT emit ws:open or flip to online
    expect(wsOpenSpy).toHaveBeenCalledTimes(1); // still only the initial one
    expect(api.getConnectionState()).not.toBe("online");
    // Must close with 4401 and trigger auth:expired
    expect(sockets[1]!.readyState).toBe(3);
    expect(authExpiredSpy).toHaveBeenCalledTimes(1);
  });

  it("4.T2 — on reconnect with a valid checkAuthStatus(), flips to online and emits ws:open exactly once", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();

    const wsOpenSpy = vi.fn();
    api.on("ws:open", wsOpenSpy);

    // Initial connection
    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    expect(wsOpenSpy).toHaveBeenCalledTimes(1);

    // Disconnect
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(2);

    // Valid auth on reconnect
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    sockets[1]!.readyState = 1;
    await sockets[1]!.onopen!();

    expect(wsOpenSpy).toHaveBeenCalledTimes(2);
    expect(api.getConnectionState()).toBe("online");
  });

  it("1.T2 — on reconnect with unreachable auth check, closes with 4000, no auth:expired, no ws:open, reconnects after backoff", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();
    const authExpiredSpy = vi.fn();
    const wsOpenSpy = vi.fn();
    api.on("auth:expired", authExpiredSpy);
    api.on("ws:open", wsOpenSpy);

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBe(2);

    for (const failing of [
      vi.fn().mockRejectedValue(new TypeError("net")),
      vi.fn().mockResolvedValue({ ok: false, status: 500 }),
    ]) {
      vi.stubGlobal("fetch", failing);
      const idx = sockets.length - 1;
      sockets[idx]!.readyState = 1;
      const closeSpy = vi.spyOn(sockets[idx]!, "close");
      await sockets[idx]!.onopen!();
      expect(closeSpy).toHaveBeenCalledWith(4000);
      expect(authExpiredSpy).not.toHaveBeenCalled();
      expect(wsOpenSpy).toHaveBeenCalledTimes(1);
      expect(api.getConnectionState()).not.toBe("online");
      await vi.advanceTimersByTimeAsync(10_000); // under the dial limit
      expect(sockets.length).toBe(idx + 2); // new socket after backoff
    }
  });

  it("1.T3 — repeated unreachable across reconnects eventually settles 'disconnected' (never auth:expired)", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets } = makeControllableWsFactory();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const api = createClientApi();
    const authExpiredSpy = vi.fn();
    api.on("auth:expired", authExpiredSpy);

    api.startConnection();
    sockets[0]!.readyState = 1;
    await sockets[0]!.onopen!();
    sockets[0]!.onclose!({ code: 1006 });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("net")));

    for (let i = 0; i < 20 && api.getConnectionState() !== "disconnected"; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      const s = sockets[sockets.length - 1]!;
      if (s.readyState === 0) {
        s.readyState = 1;
        await s.onopen!();
      }
    }
    expect(api.getConnectionState()).toBe("disconnected");
    expect(authExpiredSpy).not.toHaveBeenCalled();
  });
});

describe("checkAuthStatus (1.T1/1.T5)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const res = (status: number, json: () => Promise<unknown>) =>
    ({ ok: status >= 200 && status < 300, status, json }) as unknown as Response;

  const cases: Array<[string, () => Promise<Response>, string]> = [
    ["200 {ok:true}", async () => res(200, async () => ({ ok: true })), "authed"],
    ["200 html (json rejects)", async () => res(200, async () => { throw new SyntaxError("x"); }), "unreachable"],
    ["200 {}", async () => res(200, async () => ({})), "unreachable"],
    ["401", async () => res(401, async () => ({})), "unauthenticated"],
    ["403", async () => res(403, async () => ({})), "unauthenticated"],
    ["500", async () => res(500, async () => ({})), "unreachable"],
    ["530", async () => res(530, async () => ({})), "unreachable"],
    ["502", async () => res(502, async () => ({})), "unreachable"],
    ["TypeError", async () => { throw new TypeError("Failed to fetch"); }, "unreachable"],
    ["AbortError", async () => { throw new DOMException("aborted", "AbortError"); }, "unreachable"],
  ];
  it.each(cases)("%s -> %s", async (_n, impl, expected) => {
    vi.stubGlobal("fetch", vi.fn(impl));
    expect(await createClientApi().checkAuthStatus()).toBe(expected);
  });

  it("1.T5 — hung check aborts at 8000ms -> unreachable, no timers left", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) =>
        new Promise((_r, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
      ),
    );
    const api = createClientApi(); // registers its own long-lived interval
    const baseline = vi.getTimerCount();
    const p = api.checkAuthStatus();
    expect(vi.getTimerCount()).toBe(baseline + 1);
    let settled: string | null = null;
    void p.then((v) => { settled = v; });
    await vi.advanceTimersByTimeAsync(7999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toBe("unreachable");
    expect(vi.getTimerCount()).toBe(baseline);
  });
});


/**
 * Phase 3 (OOBE onboarding) — REST client methods for the onboarding flow.
 * `baseUrl()` resolves to "/api" because `window` is stubbed without
 * `__VST_PORT__`, so requests are correctly `/api`-prefixed.
 */
describe("OOBE client methods (3.T1)", () => {
  function jsonResponse(body: unknown, status = 200): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("getOobeState() issues GET /api/oobe/state and parses OobeState", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        completed: false,
        currentStep: 1,
        defaultProjectsDir: "/home/user/projects",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = createClientApi();
    const state = await api.getOobeState();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("/api/oobe/state");
    expect(state).toEqual({
      completed: false,
      currentStep: 1,
      defaultProjectsDir: "/home/user/projects",
    });
  });

  it("createStarterBundle('claude') issues POST /api/modes/claude/starter-bundle and parses StarterBundleResult", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        created: [{ id: "m1", name: "Bugfix", cli: "claude", context: "" }],
        alreadyPresent: [],
        skipped: [],
        usedFallback: false,
        alreadyComplete: false,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = createClientApi();
    const result = await api.createStarterBundle("claude");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/modes/claude/starter-bundle");
    expect(init.method).toBe("POST");
    expect(result).toEqual({
      created: [{ id: "m1", name: "Bugfix", cli: "claude", context: "" }],
      alreadyPresent: [],
      skipped: [],
      usedFallback: false,
      alreadyComplete: false,
    });
  });

  it.each(["claude", "codex", "pi", "cursor", "opencode", "agy"] as const)(
    "createStarterBundle('%s') issues POST /api/modes/%s/starter-bundle",
    async (cli) => {
      const fetchMock = vi.fn().mockResolvedValue(
        jsonResponse({
          created: [{ id: `m-${cli}`, name: `${cli}-default`, cli, context: "" }],
          alreadyPresent: [],
          skipped: [],
          usedFallback: false,
          alreadyComplete: false,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const api = createClientApi();
      const result = await api.createStarterBundle(cli);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`/api/modes/${cli}/starter-bundle`);
      expect(init.method).toBe("POST");
      expect(result.created).toEqual([
        { id: `m-${cli}`, name: `${cli}-default`, cli, context: "" },
      ]);
    },
  );
});

/**
 * `statPath` (Details popup): in-root relative paths hit `/stat/*path`, project scope its twin,
 * artifacts their own route even for absolute paths, and absolute in-root paths never reach the network.
 */
describe("statPath", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const statJson = {
    path: "web-ui/a.ts",
    absolutePath: "/repo/web-ui/a.ts",
    kind: "file",
    size: 10,
    modifiedMs: 1,
    lineCount: 3,
    inRoot: true,
  };

  it("worktree scope requests /api/worktrees/<id>/stat/<relative path>", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(statJson), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = createClientApi();
    const stat = await api.statPath("wt1", "web-ui/a.ts");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/worktrees/wt1/stat/web-ui/a.ts");
    expect(stat.inRoot).toBe(true);
  });

  it("project scope requests /api/projects/<id>/stat/...", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(statJson), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = createClientApi();
    await api.statPath("p1", "web-ui/a.ts", "project");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/projects/p1/stat/web-ui/a.ts");
  });

  it("with artifactId requests the artifact stat route even for an absolute path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ...statJson, inRoot: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = createClientApi();
    await api.statPath("wt1", "/Users/x/a.html", "worktree", "a1");
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/api/worktrees/wt1/artifacts/a1/stat");
  });

  it("an absolute path without artifactId rejects locally with 403 and makes no request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = createClientApi();
    await expect(api.statPath("wt1", "/etc/passwd")).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a 403 response rejects with ApiError.status 403", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "denied" }), { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = createClientApi();
    const err = await api.statPath("wt1", "../secret").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
  });
});

/**
 * Accounts (plan B1.T4) — every method hits the exact path + verb + body from
 * the REST contract, with `encodeURIComponent` on each path segment.
 * `baseUrl()` resolves to "/api" (the stubbed `window` has no `__VST_PORT__`).
 */
describe("Accounts client methods (B1.T4)", () => {
  function jsonResponse(body: unknown, status = 200): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  }

  function fetchStub(body: unknown = { ok: true }) {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(body));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  const lastCall = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.at(-1) as [string, RequestInit | undefined];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const summary = {
    id: "acc_1a2b3c4d",
    cli: "claude",
    label: "Work",
    displayName: "Work",
    email: "gaurav@acme.io",
    plan: "Team",
    method: "sign_in",
    auth: "signed_in",
    isDefault: false,
    limited: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  it("getAccounts GETs /api/accounts and unwraps `accounts`", async () => {
    const fetchMock = fetchStub({ accounts: [summary] });
    const accounts = await createClientApi().getAccounts();
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts");
    expect(init?.method).toBeUndefined();
    expect(accounts).toEqual([summary]);
  });

  it("createApiKeyAccount POSTs /api/accounts with method api_key", async () => {
    const fetchMock = fetchStub(summary);
    const body = { cli: "claude", method: "api_key" as const, apiKey: "sk-test", label: "Work" };
    const acct = await createClientApi().createApiKeyAccount(body);
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(body);
    expect(acct).toEqual(summary);
  });

  it("startAccountSignIn POSTs /api/accounts/sign-in", async () => {
    const response = { attemptId: "att_1", accountId: "acc_9f9f9f9f", sessionId: "sess-signin-1" };
    const fetchMock = fetchStub(response);
    const started = await createClientApi().startAccountSignIn({ cli: "claude", worktreeId: "wt-1" });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/sign-in");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ cli: "claude", worktreeId: "wt-1" });
    expect(started).toEqual(response);
  });

  it("finishAccountSignIn POSTs /api/accounts/sign-in/<attemptId>/finish", async () => {
    const fetchMock = fetchStub(summary);
    await createClientApi().finishAccountSignIn("att_1", { label: "Work" });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/sign-in/att_1/finish");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ label: "Work" });
  });

  it("cancelAccountSignIn DELETEs /api/accounts/sign-in/<attemptId>", async () => {
    const fetchMock = fetchStub({ ok: true });
    const res = await createClientApi().cancelAccountSignIn("att_1");
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/sign-in/att_1");
    expect(init?.method).toBe("DELETE");
    expect(res).toEqual({ ok: true });
  });

  it("restartAccountSignIn POSTs /api/accounts/<cli>/<id>/sign-in with the worktree", async () => {
    const response = { attemptId: "att_2", accountId: "acc_1a2b3c4d", sessionId: "sess-signin-2" };
    const fetchMock = fetchStub(response);
    await createClientApi().restartAccountSignIn("claude", "acc_1a2b3c4d", "wt-1");
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/claude/acc_1a2b3c4d/sign-in");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ worktreeId: "wt-1" });
  });

  it("renameAccount PATCHes /api/accounts/<cli>/<id> with the label", async () => {
    const fetchMock = fetchStub(summary);
    await createClientApi().renameAccount("claude", "acc_1a2b3c4d", "Work");
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/claude/acc_1a2b3c4d");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ label: "Work" });

    // null clears the label.
    const fetchMock2 = fetchStub({ ...summary, label: null });
    await createClientApi().renameAccount("claude", "acc_1a2b3c4d", null);
    const [, init2] = lastCall(fetchMock2);
    expect(JSON.parse(String(init2?.body))).toEqual({ label: null });
  });

  it("setDefaultAccount PUTs /api/accounts/<cli>/default and returns that CLI's rows", async () => {
    const fetchMock = fetchStub({ accounts: [summary] });
    const rows = await createClientApi().setDefaultAccount("claude", "system");
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/claude/default");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({ accountId: "system" });
    expect(rows).toEqual([summary]);
  });

  it("getAccountUsage GETs /api/accounts/<cli>/<id>/usage", async () => {
    const usage = { running: [{ id: "sess-1", name: "Fix login" }], pastCount: 3 };
    const fetchMock = fetchStub(usage);
    const res = await createClientApi().getAccountUsage("claude", "acc_1a2b3c4d");
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/claude/acc_1a2b3c4d/usage");
    expect(init?.method).toBeUndefined();
    expect(res).toEqual(usage);
  });

  it("refreshAccount POSTs /api/accounts/<cli>/<id>/refresh", async () => {
    const fetchMock = fetchStub(summary);
    await createClientApi().refreshAccount("claude", "acc_1a2b3c4d");
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/claude/acc_1a2b3c4d/refresh");
    expect(init?.method).toBe("POST");
  });

  it("removeAccount DELETEs /api/accounts/<cli>/<id>", async () => {
    const fetchMock = fetchStub({ ok: true, stoppedSessionIds: ["sess-1"] });
    const res = await createClientApi().removeAccount("claude", "acc_1a2b3c4d");
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/claude/acc_1a2b3c4d");
    expect(init?.method).toBe("DELETE");
    expect(res).toEqual({ ok: true, stoppedSessionIds: ["sess-1"] });
  });

  it("validateAccountPath_posts_body_and_parses", async () => {
    const check = { dir: "~/.claude-work", exists: true, isEmpty: false, looksValid: true };
    const fetchMock = fetchStub(check);
    const body = { cli: "claude", mode: "choose" as const, dir: "~/.claude-work" };
    const res = await createClientApi().validateAccountPath(body);
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/validate-path");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(body);
    expect(res).toEqual(check);
  });

  it("addFolderAccount_posts_and_maps_error_code", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ error: "Already added as gb@side.dev.", code: "folder_duplicate", accountId: "acc_2b3c4d5e" }, 409),
      );
    vi.stubGlobal("fetch", fetchMock);
    const body = { cli: "claude", mode: "choose" as const, dir: "~/.claude-side" };
    await expect(createClientApi().addFolderAccount(body)).rejects.toMatchObject({
      status: 409,
      code: "folder_duplicate",
      accountId: "acc_2b3c4d5e",
    });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/folder");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(body);
  });

  it("switchSessionAccount POSTs the reset route with accountId + opts", async () => {
    const reset = {
      ok: true,
      archivedSessionId: "sess-1",
      newSessionId: "sess-2",
      carryOver: "transcript",
      breakKind: "switch",
      accountSwitch: { fromAccountId: "acc_1a2b3c4d", toAccountId: null, handover: "transcript" },
    };
    const fetchMock = fetchStub(reset);
    const res = await createClientApi().switchSessionAccount("sess-1", "system", { modeId: "mode-2" });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/sessions/sess-1/reset");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ modeId: "mode-2", accountId: "system" });
    expect(res).toEqual(reset);
  });

  it("createWorktree POSTs /api/worktrees with the accountId it was given", async () => {
    const fetchMock = fetchStub({ id: "wt-1", projectId: "proj-1", branch: "b", baseBranch: "main" });
    await createClientApi().createWorktree({
      projectId: "proj-1",
      modeId: "mode-1",
      accountId: "acc_1a2b3c4d",
    });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("/api/worktrees");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      projectId: "proj-1",
      modeId: "mode-1",
      accountId: "acc_1a2b3c4d",
    });
  });

  it("encodes every path segment (ids and CLI ids with spaces)", async () => {
    const fetchMock = fetchStub({ ...summary, label: null });
    await createClientApi().renameAccount("cla ude", "acc id with space", null);
    const [url] = lastCall(fetchMock);
    expect(url).toBe("/api/accounts/cla%20ude/acc%20id%20with%20space");

    const fetchMock2 = fetchStub({ ok: true, archivedSessionId: "s", newSessionId: "n", carryOver: "none" });
    await createClientApi().switchSessionAccount("sess 1", "system");
    const [url2] = lastCall(fetchMock2);
    expect(url2).toBe("/api/sessions/sess%201/reset");
  });

  it("isAccountError matches the machine-readable code, never the message", () => {
    const e = new ApiError(JSON.stringify({ error: "That name is taken", code: "label_taken" }), 409, "label_taken");
    expect(isAccountError(e, "label_taken")).toBe(true);
    expect(isAccountError(e, "account_not_found")).toBe(false);
    // A bare message mentioning the code is not a code.
    expect(isAccountError(new ApiError("label_taken", 409), "label_taken")).toBe(false);
    expect(isAccountError(new Error("label_taken"), "label_taken")).toBe(false);
  });
});

describe("compare base query", () => {
  it("sends base=default only when asked, and only for branch views", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({ commits: [], submodules: [], added: [], deleted: [], modified: [] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const api = createClientApi();
    const lastUrl = () => String(fetchMock.mock.lastCall?.[0]);
    const calls: Array<(base?: "base" | "default") => Promise<unknown>> = [
      (b) => api.getDiff("wt-1", "a.ts", "branch", undefined, "worktree", undefined, b),
      (b) => api.listChangedPaths("wt-1", "branch", undefined, "worktree", undefined, b),
      (b) => api.getGutter("wt-1", "a.ts", undefined, "worktree", "branch", b),
      (b) => api.listCommits("wt-1", 50, "worktree", undefined, b),
      (b) => api.listSubmodules("wt-1", "worktree", b),
    ];
    for (const call of calls) {
      await call("default");
      expect(lastUrl()).toContain("base=default");
      await call("base");
      expect(lastUrl()).not.toContain("base=");
      await call();
      expect(lastUrl()).not.toContain("base=");
    }
    await api.listChangedPaths("wt-1", "local", undefined, "worktree", undefined, "default");
    expect(lastUrl()).not.toContain("base=");
  });
});

describe("socket lifecycle: stale sockets, hung dials and the auth window", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Like a half-open socket: close() stays in CLOSING and no close event arrives until the test fires it. */
  function setup() {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { FakeWebSocket, sockets, sent } = makeControllableWsFactory();
    class HalfOpen extends FakeWebSocket {
      override close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal("WebSocket", HalfOpen);
    const api = createClientApi();
    const open = async (i: number) => {
      sockets[i]!.readyState = 1;
      await sockets[i]!.onopen!();
    };
    const opens = () => sent.filter((s) => s.includes('"session:open"')).length;
    return { api, sockets, open, opens };
  }

  /** Online, then silent until the heartbeat gives up and the retry dials. */
  async function missHeartbeat(t: ReturnType<typeof setup>) {
    t.api.startConnection();
    await t.open(0);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(t.api.getConnectionState()).toBe("offline");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.sockets).toHaveLength(2);
  }

  it.each(["CONNECTING", "OPEN"])("ignores the old socket closing while the new one is %s", async (when) => {
    const t = setup();
    await missHeartbeat(t);
    if (when === "OPEN") await t.open(1);
    t.sockets[0]!.onclose!({ code: 1006 });
    expect(t.api.getConnectionState()).toBe(when === "OPEN" ? "online" : "connecting");
    const sending = t.api.openSession("s1", 80, 24);
    if (when === "CONNECTING") await t.open(1);
    await expect(sending).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sockets).toHaveLength(2);
    expect(t.opens()).toBe(1);
  });

  it("does not dial when an old socket closes after a 4401", async () => {
    const t = setup();
    await missHeartbeat(t);
    t.sockets[1]!.onclose!({ code: 4401 });
    t.sockets[0]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sockets).toHaveLength(2);
    expect(t.api.getConnectionState()).toBe("offline");
  });

  it("drops a hung dial after the limit, then backs off and retries", async () => {
    const t = setup();
    const sending = t.api.openSession("s1", 80, 24);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(sending).resolves.toBe(false);
    expect(t.api.getConnectionState()).toBe("offline");
    expect(t.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.sockets).toHaveLength(2);
  });

  it("holds sends until the reconnect auth check passes", async () => {
    const t = setup();
    await missHeartbeat(t);
    let authed: (v: unknown) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise((r) => { authed = r; })));
    const opening = t.open(1);
    const sending = t.api.openSession("s1", 80, 24);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.opens()).toBe(0);
    authed({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await opening;
    await expect(sending).resolves.toBe(true);
    expect(t.opens()).toBe(1);
  });
});
