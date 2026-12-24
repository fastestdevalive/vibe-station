import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import type { LayoutResponse, PutLayoutBody, Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { agentTab, hideTab, moveTab, splitGroup, visibleTabs, type BaseLayoutV1, type BaseRef } from "@/lib/baseLayout";
import { getToast } from "@/lib/toast";
import {
  RETRY_MIN_MS,
  SAVE_DELAY_MS,
  _baseListTicket,
  _bindBaseLayoutApi,
  _holdBaseSaves,
  _releaseBaseSaves,
  _onBaseLayoutEvent,
  _reconnectBaseLayouts,
  _resetBaseLayouts,
  _watchBase,
  getBaseView,
  getFocusedTab,
  useBaseLayoutStore,
} from "./baseLayoutStore";

const REF: BaseRef = { kind: "worktree", id: "w1", dir: "" };
const session = (id: string): Session =>
  ({ id, type: "agent", state: "idle", projectId: "p1", worktreeId: "w1", supersededBy: null }) as Session;

/** The daemon's compare-and-set, one row. */
function fakeDaemon() {
  const d = {
    row: { rev: 0, json: null as unknown },
    offline: false,
    puts: [] as PutLayoutBody[],
    getBaseLayout: async (): Promise<LayoutResponse> => {
      if (d.offline) throw new TypeError("fetch failed");
      return { ...d.row };
    },
    putBaseLayout: async (_k: string, _i: string, _d: string, body: PutLayoutBody): Promise<LayoutResponse> => {
      if (d.offline) throw new TypeError("fetch failed");
      d.puts.push(body);
      if (body.rev !== d.row.rev) throw new ApiError("conflict", 409, "rev_conflict");
      d.row = { rev: d.row.rev + 1, json: JSON.parse(JSON.stringify(body.json)) };
      return { ...d.row };
    },
    /** Another window's edit, straight into the row. */
    otherWindow: (op: (l: BaseLayoutV1) => BaseLayoutV1) => {
      d.row = { rev: d.row.rev + 1, json: op((d.row.json as BaseLayoutV1 | null) ?? getBaseView(REF)!) };
    },
  };
  return d;
}

const { applyOp, activateTab } = useBaseLayoutStore.getState();
const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const pending = () => useBaseLayoutStore.getState().entries["worktree:w1:"]!.pending.length;
const strip = (l: unknown, g: string) => visibleTabs(l as BaseLayoutV1, g).map((t) => t.id);

let daemon: ReturnType<typeof fakeDaemon>;
beforeEach(async () => {
  vi.useFakeTimers();
  sessionStorage.clear();
  _resetBaseLayouts();
  useServerStore.setState({ loaded: true, sessions: [session("a1"), session("a2"), session("a3")] });
  daemon = fakeDaemon();
  _bindBaseLayoutApi(daemon);
  _watchBase(REF);
  await flush();
});
afterEach(() => {
  _bindBaseLayoutApi(null);
  vi.useRealTimers();
});

describe("base layout sync", () => {
  it("retries a failed save with backoff while the connection stays up", async () => {
    daemon.offline = true;
    applyOp(REF, hideTab("agent:a2"));
    await flush(SAVE_DELAY_MS);
    await flush(RETRY_MIN_MS);
    expect(pending()).toBe(1);
    daemon.offline = false;
    // The second wait is twice the first.
    await flush(RETRY_MIN_MS);
    expect(daemon.puts).toHaveLength(0);
    await flush(RETRY_MIN_MS);
    expect(daemon.puts).toHaveLength(1);
    expect(pending()).toBe(0);
  });

  it("writes nothing until the user edits, then one save for a burst", async () => {
    await flush(5000);
    expect(daemon.puts).toHaveLength(0);
    applyOp(REF, moveTab("agent:a3", "g_main", "agent:a1"));
    applyOp(REF, hideTab("agent:a2"));
    expect(strip(getBaseView(REF), "g_main")).toEqual(["agent:a3", "agent:a1"]);
    await flush(SAVE_DELAY_MS);
    expect(daemon.puts).toHaveLength(1);
    expect(strip(daemon.row.json, "g_main")).toEqual(["agent:a3", "agent:a1"]);
    expect(pending()).toBe(0);
  });

  it("replays its edit over another window's on a conflict: both survive", async () => {
    daemon.otherWindow(splitGroup("g_main", "right", agentTab("a3"), "g_theirs"));
    applyOp(REF, hideTab("agent:a1"));
    await flush(SAVE_DELAY_MS + 1000);
    expect(daemon.puts.map((p) => p.rev)).toEqual([0, 1]);
    expect(strip(daemon.row.json, "g_theirs")).toEqual(["agent:a3"]);
    expect(strip(daemon.row.json, "g_main")).toEqual(["agent:a2"]);
    expect(strip(getBaseView(REF), "g_theirs")).toEqual(["agent:a3"]);
  });

  it("gives up after repeated conflicts, undoes the edit and says so", async () => {
    daemon.putBaseLayout = async () => {
      throw new ApiError("conflict", 409, "rev_conflict");
    };
    applyOp(REF, hideTab("agent:a1"));
    await flush(5000);
    expect(pending()).toBe(0);
    expect(strip(getBaseView(REF), "g_main")).toContain("agent:a1");
    expect(getToast()?.text).toMatch(/Couldn't save/);
  });

  it("keeps edits made offline and sends them after the reconnect", async () => {
    daemon.offline = true;
    applyOp(REF, hideTab("agent:a1"));
    await flush(5000);
    expect(pending()).toBe(1);
    daemon.offline = false;
    daemon.otherWindow(hideTab("agent:a3"));
    _reconnectBaseLayouts();
    await flush(1000);
    expect(strip(daemon.row.json, "g_main")).toEqual(["agent:a2"]);
    expect(pending()).toBe(0);
  });

  it("after a reconnect, waits for the fresh session list so another window's new agent keeps its tab", async () => {
    daemon.offline = true;
    _holdBaseSaves("sessions");
    const stale = _baseListTicket("sessions") - 1;
    applyOp(REF, hideTab("agent:a1"));
    await flush(5000);
    daemon.offline = false;
    // Meanwhile another window started a4 and gave it its own split; this window has not heard of it.
    daemon.otherWindow(splitGroup("g_main", "right", agentTab("a4"), "g_theirs"));
    _reconnectBaseLayouts();
    _releaseBaseSaves("sessions", stale); // a read that began before the drop
    await flush(5000);
    expect(daemon.puts).toHaveLength(0);
    useServerStore.setState({ sessions: [session("a1"), session("a2"), session("a3"), session("a4")] });
    _releaseBaseSaves("sessions", _baseListTicket("sessions"));
    await flush(1000);
    expect(strip(daemon.row.json, "g_theirs")).toEqual(["agent:a4"]);
    expect(strip(daemon.row.json, "g_main")).not.toContain("agent:a1");
    expect(pending()).toBe(0);
  });

  it("resends when a save was asked for during a write that then failed", async () => {
    const put = daemon.putBaseLayout;
    let failOldPut!: () => void;
    daemon.putBaseLayout = () => new Promise((_, reject) => (failOldPut = () => reject(new TypeError("fetch failed"))));
    applyOp(REF, hideTab("agent:a1"));
    await flush(SAVE_DELAY_MS);
    _holdBaseSaves("sessions");
    _releaseBaseSaves("sessions", _baseListTicket("sessions"));
    await flush(); // the release asks for a save while the old write still hangs
    daemon.putBaseLayout = put;
    failOldPut();
    await flush(SAVE_DELAY_MS);
    expect(strip(daemon.row.json, "g_main")).not.toContain("agent:a1");
    expect(pending()).toBe(0);
  });

  it("takes another window's save from the event", async () => {
    daemon.otherWindow(hideTab("agent:a2"));
    _onBaseLayoutEvent({ type: "base:layout", baseKind: "worktree", baseId: "w1", dir: "", rev: 1, clientId: "other" });
    await flush();
    expect(strip(getBaseView(REF), "g_main")).toEqual(["agent:a1", "agent:a3"]);
  });

  it("never re-injects dashboard into a worktree-root layout", async () => {
    daemon.row = {
      rev: 1,
      json: {
        version: 1,
        root: { id: "leaf-g_main", type: "leaf", tileId: "g_main" },
        groups: { g_main: { id: "g_main", tabs: ["dashboard", "agent:a1"] } },
        tabs: { dashboard: { id: "dashboard", kind: "dashboard" }, "agent:a1": agentTab("a1") },
      },
    };
    _reconnectBaseLayouts();
    await flush();
    expect(getBaseView(REF)?.tabs.dashboard).toBeUndefined();
    expect(strip(getBaseView(REF), "g_main")).not.toContain("dashboard");
  });

  it("never writes over a layout from a newer version", async () => {
    daemon.row = { rev: 4, json: { version: 2, anything: true } };
    _reconnectBaseLayouts();
    await flush();
    applyOp(REF, hideTab("agent:a1"));
    await flush(5000);
    expect(daemon.puts).toHaveLength(0);
    expect(strip(getBaseView(REF), "g_main")).toContain("agent:a1");
  });
});

describe("per-window state", () => {
  it("activating a tab is local: no save, and it is remembered for this window", async () => {
    activateTab(REF, "agent:a2");
    await flush(5000);
    expect(daemon.puts).toHaveLength(0);
    expect(getFocusedTab(REF)?.id).toBe("agent:a2");
    expect(JSON.parse(sessionStorage.getItem("vst:baseView:worktree:w1:")!)).toMatchObject({
      active: { g_main: "agent:a2" },
      mru: ["g_main"],
    });
  });

  it("follows the active agent through a reset", () => {
    activateTab(REF, "agent:a2");
    useServerStore.setState({ sessions: [session("a1"), { ...session("a2"), supersededBy: "a9" }, session("a9")] });
    expect(getFocusedTab(REF)?.id).toBe("agent:a9");
  });

  it("keeps the same view object while a session event changes nothing in it", () => {
    const before = getBaseView(REF);
    useServerStore.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, state: "working" as const })) }));
    expect(getBaseView(REF)).toBe(before);
  });
});
