import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import type { LayoutResponse, PutLayoutBody, Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import {
  addTab,
  agentTab,
  groupOfTab,
  hideTab,
  moveTab,
  splitGroup,
  terminalTab,
  visibleTabs,
  type BaseLayoutV1,
  type BaseRef,
} from "@/lib/baseLayout";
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
  fullscreenGroupOf,
  getBaseView,
  getBaseWindow,
  getFocusedTab,
  getFullBaseView,
  useBaseLayoutStore,
} from "./baseLayoutStore";

const REF: BaseRef = { kind: "worktree", id: "w1", dir: "" };
const session = (id: string, extra: Partial<Session> = {}): Session =>
  ({ id, type: "agent", state: "idle", projectId: "p1", worktreeId: "w1", supersededBy: null, ...extra }) as Session;
const shell = (id: string): Session => session(id, { type: "terminal" });
const all = () => [session("a1"), session("a2"), session("a3"), shell("t1"), shell("t2"), shell("t3")];
/** Three shells in one shared group; the agents get their views when it is read. */
const stored = (): BaseLayoutV1 => ({
  version: 1,
  root: { id: "leaf-g_main", type: "leaf", tileId: "g_main" },
  groups: { g_main: { id: "g_main", tabs: ["terminal:t1", "terminal:t2", "terminal:t3"] } },
  tabs: Object.fromEntries(["t1", "t2", "t3"].map((id) => [`terminal:${id}`, terminalTab(id)])),
});

/** The daemon's compare-and-set, one row. */
function fakeDaemon() {
  const d = {
    row: { rev: 0, json: stored() as unknown },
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
      d.row = { rev: d.row.rev + 1, json: op(getFullBaseView(REF)!) };
    },
  };
  return d;
}

const { applyOp, activateTab } = useBaseLayoutStore.getState();
const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const pending = () => useBaseLayoutStore.getState().entries["worktree:w1:"]!.pending.length;
const viewStrip = (l: unknown, view: string, g: string) => (l as BaseLayoutV1).views![view]!.groups[g]!.tabs;
const strip = (l: unknown, g: string) => visibleTabs(l as BaseLayoutV1, g).map((t) => t.id);

let daemon: ReturnType<typeof fakeDaemon>;
beforeEach(async () => {
  vi.useFakeTimers();
  sessionStorage.clear();
  _resetBaseLayouts();
  useServerStore.setState({ loaded: true, sessions: all() });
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
    applyOp(REF, hideTab("terminal:t2"));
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
    applyOp(REF, moveTab("terminal:t3", "g_main", "terminal:t1"));
    applyOp(REF, hideTab("terminal:t2"));
    expect(strip(getBaseView(REF), "g_main")).toEqual(["terminal:t3", "terminal:t1"]);
    await flush(SAVE_DELAY_MS);
    expect(daemon.puts).toHaveLength(1);
    expect(strip(daemon.row.json, "g_main")).toEqual(["terminal:t3", "terminal:t1"]);
    expect(pending()).toBe(0);
  });

  it("replays its edit over another window's on a conflict: both survive", async () => {
    daemon.otherWindow(splitGroup("g_main", "right", terminalTab("t3"), "g_theirs"));
    applyOp(REF, hideTab("terminal:t1"));
    await flush(SAVE_DELAY_MS + 1000);
    expect(daemon.puts.map((p) => p.rev)).toEqual([0, 1]);
    expect(strip(daemon.row.json, "g_theirs")).toEqual(["terminal:t3"]);
    expect(strip(daemon.row.json, "g_main")).toEqual(["terminal:t2"]);
    expect(strip(getBaseView(REF), "g_theirs")).toEqual(["terminal:t3"]);
  });

  it("gives up after repeated conflicts, undoes the edit and says so", async () => {
    daemon.putBaseLayout = async () => {
      throw new ApiError("conflict", 409, "rev_conflict");
    };
    applyOp(REF, hideTab("terminal:t1"));
    await flush(5000);
    expect(pending()).toBe(0);
    expect(strip(getBaseView(REF), "g_main")).toContain("terminal:t1");
    expect(getToast()?.text).toMatch(/Couldn't save/);
  });

  it("keeps edits made offline and sends them after the reconnect", async () => {
    daemon.offline = true;
    applyOp(REF, hideTab("terminal:t1"));
    await flush(5000);
    expect(pending()).toBe(1);
    daemon.offline = false;
    daemon.otherWindow(hideTab("terminal:t3"));
    _reconnectBaseLayouts();
    await flush(1000);
    expect(strip(daemon.row.json, "g_main")).toEqual(["terminal:t2"]);
    expect(pending()).toBe(0);
  });

  it("after a reconnect, waits for the fresh session list so another window's new agent keeps its tab", async () => {
    daemon.offline = true;
    _holdBaseSaves("sessions");
    const stale = _baseListTicket("sessions") - 1;
    applyOp(REF, hideTab("terminal:t1"));
    await flush(5000);
    daemon.offline = false;
    // Meanwhile another window started a4 and gave it its own split; this window has not heard of it.
    daemon.otherWindow(splitGroup("g_v_a1", "right", agentTab("a4"), "g_theirs"));
    _reconnectBaseLayouts();
    _releaseBaseSaves("sessions", stale); // a read that began before the drop
    await flush(5000);
    expect(daemon.puts).toHaveLength(0);
    useServerStore.setState({ sessions: [...all(), session("a4")] });
    _releaseBaseSaves("sessions", _baseListTicket("sessions"));
    await flush(1000);
    expect(viewStrip(daemon.row.json, "v:a1", "g_theirs")).toEqual(["agent:a4"]);
    expect(strip(daemon.row.json, "g_main")).not.toContain("terminal:t1");
    expect(pending()).toBe(0);
  });

  it("resends when a save was asked for during a write that then failed", async () => {
    const put = daemon.putBaseLayout;
    let failOldPut!: () => void;
    daemon.putBaseLayout = () => new Promise((_, reject) => (failOldPut = () => reject(new TypeError("fetch failed"))));
    applyOp(REF, hideTab("terminal:t1"));
    await flush(SAVE_DELAY_MS);
    _holdBaseSaves("sessions");
    _releaseBaseSaves("sessions", _baseListTicket("sessions"));
    await flush(); // the release asks for a save while the old write still hangs
    daemon.putBaseLayout = put;
    failOldPut();
    await flush(SAVE_DELAY_MS);
    expect(strip(daemon.row.json, "g_main")).not.toContain("terminal:t1");
    expect(pending()).toBe(0);
  });

  it("takes another window's save from the event", async () => {
    daemon.otherWindow(hideTab("terminal:t2"));
    _onBaseLayoutEvent({ type: "base:layout", baseKind: "worktree", baseId: "w1", dir: "", rev: 1, clientId: "other" });
    await flush();
    expect(strip(getBaseView(REF), "g_main")).toEqual(["terminal:t1", "terminal:t3"]);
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
    expect(groupOfTab(getFullBaseView(REF)!, "dashboard")).toBeNull();
  });

  it("never writes over a layout from a newer version", async () => {
    daemon.row = { rev: 4, json: { version: 2, anything: true } };
    _reconnectBaseLayouts();
    await flush();
    applyOp(REF, addTab(terminalTab("t1")));
    await flush(5000);
    expect(daemon.puts).toHaveLength(0);
    expect(getBaseView(REF)!.tabs["terminal:t1"]).toHaveProperty("hidden", true);
  });
});

describe("per-window state", () => {
  it("activating a tab is local: no save, and it is remembered for this window", async () => {
    activateTab(REF, "agent:a2");
    await flush(5000);
    expect(daemon.puts).toHaveLength(0);
    expect(getFocusedTab(REF)?.id).toBe("agent:a2");
    expect(JSON.parse(sessionStorage.getItem("vst:baseView:worktree:w1:")!)).toMatchObject({
      active: { g_v_a2: "agent:a2" },
      mru: ["g_v_a2"],
      selected: "agent:a2",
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

describe("agent views", () => {
  const shownArea = () => getBaseView(REF)!.area;

  it("draws one view at a time and saves all of them", async () => {
    activateTab(REF, "agent:a2");
    expect(shownArea()).toEqual(["g_v_a2"]);
    expect(strip(getBaseView(REF), "g_main")).toHaveLength(3);
    applyOp(REF, hideTab("terminal:t2"));
    await flush(SAVE_DELAY_MS);
    const saved = daemon.row.json as BaseLayoutV1;
    expect(Object.keys(saved.views!).sort()).toEqual(["v:a1", "v:a2", "v:a3"]);
    expect(saved.views!["v:a2"]!.groups.g_v_a2!.lastActive).toBe("agent:a2");
    expect(saved.lastAgent).toBe("agent:a2");
  });

  it("a folder window that selected nothing follows its agent through a reset", async () => {
    const folder: BaseRef = { kind: "worktree", id: "w1", dir: "docs" };
    const doc = (id: string, extra: Partial<Session> = {}) => session(id, { dir: "docs", ...extra });
    useServerStore.setState({ sessions: [doc("d1"), doc("d2", { isMain: true })] });
    _watchBase(folder);
    await flush();
    const shown = () => {
      const view = getBaseView(folder)!;
      return view.groups[view.area![0]!]!.tabs;
    };
    expect(shown()).toEqual(["agent:d2"]);
    useServerStore.setState({ sessions: [doc("d1"), doc("d2", { supersededBy: "d9" }), doc("d9")] });
    expect(shown()).toEqual(["agent:d9"]);
  });

  it("changes the view, the active tab and the focus in one update", () => {
    const seen: (string | undefined)[] = [];
    const off = useBaseLayoutStore.subscribe(() => seen.push(getFocusedTab(REF)?.id));
    activateTab(REF, "agent:a3");
    off();
    expect(seen).toEqual(["agent:a3"]);
  });

  it("keeps the agent area fullscreen across agents; showing a shared tab leaves it", () => {
    activateTab(REF, "agent:a1");
    useBaseLayoutStore.getState().setFullscreenGroup(REF, "g_v_a1");
    activateTab(REF, "agent:a2");
    expect(fullscreenGroupOf(getBaseView(REF)!, getBaseWindow(REF))).toBe("g_v_a2");
    activateTab(REF, "terminal:t1");
    expect(fullscreenGroupOf(getBaseView(REF)!, getBaseWindow(REF))).toBeNull();
    expect(shownArea()).toEqual(["g_v_a2"]);
  });

  it("when the shown agent ends: another agent of its view, else its parent, else the one shown before", () => {
    const end = (id: string) => useServerStore.setState((s) => ({ sessions: s.sessions.filter((x) => x.id !== id) }));
    useServerStore.setState({
      sessions: [session("a1"), session("a2"), session("a3", { parentSessionId: "a1" }), session("a4"), session("a5")],
    });
    applyOp(REF, splitGroup("g_v_a3", "right", agentTab("a4"), "g_beside"));
    activateTab(REF, "agent:a2");
    activateTab(REF, "agent:a4");
    end("a4");
    expect(getFocusedTab(REF)?.id).toBe("agent:a3");
    activateTab(REF, "agent:a5");
    activateTab(REF, "agent:a3");
    end("a3");
    expect(getFocusedTab(REF)?.id).toBe("agent:a1");
    activateTab(REF, "agent:a2");
    activateTab(REF, "agent:a5");
    end("a5");
    expect(getFocusedTab(REF)?.id).toBe("agent:a2");
  });
});
