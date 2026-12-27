import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Session } from "@/api/types";
import { api } from "@/api";
import {
  useWorkspaceStore,
  insertTileIntoCanvas,
  removeTileFromCanvas,
  findWorkspacesTilingSession,
  relinkSessionInCanvas,
  removeTilesForSessionInCanvas,
  resolveSupersededChains,
  DEFAULT_WORKTREE_LAYOUT,
  type CanvasGeometry,
} from "@/hooks/useStore";

const P1 = "project-1";
const W1 = "wt-1";
const W2 = "wt-2";

const mockSessions = (worktreeId: string): Session[] => [
  {
    id: `${worktreeId}-main`,
    worktreeId,
    projectId: P1,
    modeId: null,
    type: "agent",
    state: "working",
    lifecycleState: "working",
    isMain: true,
    tmuxName: "main",
    createdAt: new Date().toISOString(),
  },
  {
    id: `${worktreeId}-alt`,
    worktreeId,
    projectId: P1,
    modeId: null,
    type: "agent",
    state: "idle",
    lifecycleState: "idle",
    isMain: false,
    tmuxName: "alt",
    createdAt: new Date().toISOString(),
  },
];

describe("useWorkspaceStore - setActiveWorktree", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeProjectId: null,
      activeWorktreeId: null,
      activeSessionId: null,
      lastSessionByWorktree: {},
    });
  });

  it("picks main slot when sessions are provided", () => {
    const sessions = mockSessions(W1);
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeProjectId).toBe(P1);
    expect(state.activeWorktreeId).toBe(W1);
    expect(state.activeSessionId).toBe(`${W1}-main`);
  });

  it("prefers lastSessionByWorktree if it's still in the session list", () => {
    const sessions = mockSessions(W1);
    useWorkspaceStore.setState({
      lastSessionByWorktree: { [W1]: `${W1}-alt` },
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe(`${W1}-alt`);
  });

  it("falls back to main slot if lastSessionByWorktree is not in the list", () => {
    const sessions = mockSessions(W1);
    useWorkspaceStore.setState({
      lastSessionByWorktree: { [W1]: "nonexistent" },
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe(`${W1}-main`);
  });

  it("picks first session if no main slot exists", () => {
    const allSessions = mockSessions(W1);
    const sessions: Session[] = [allSessions[1]!]; // only the alt session
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe(`${W1}-alt`);
  });

  it("sets activeSessionId to null if no sessions provided", () => {
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, []);
    const state = useWorkspaceStore.getState();
    expect(state.activeWorktreeId).toBe(W1);
    expect(state.activeSessionId).toBeNull();
  });

  it("is idempotent on re-tap with active session", () => {
    const sessions = mockSessions(W1);
    useWorkspaceStore.setState({
      activeProjectId: P1,
      activeWorktreeId: W1,
      activeSessionId: `${W1}-main`,
    });
    const beforeState = useWorkspaceStore.getState();
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const afterState = useWorkspaceStore.getState();
    expect(beforeState).toBe(afterState);
  });

  it("activates session when switching from null to non-null", () => {
    const sessions = mockSessions(W1);
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeSessionId: null,
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe(`${W1}-main`);
  });

  it("changes worktree even if session is active in previous worktree", () => {
    const sessionsW1 = mockSessions(W1);
    const sessionsW2 = mockSessions(W2);
    useWorkspaceStore.setState({
      activeProjectId: P1,
      activeWorktreeId: W1,
      activeSessionId: `${W1}-main`,
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W2, sessionsW2);
    const state = useWorkspaceStore.getState();
    expect(state.activeWorktreeId).toBe(W2);
    expect(state.activeSessionId).toBe(`${W2}-main`);
  });

  it("clears activeFilePath when switching worktree", () => {
    const sessions = mockSessions(W1);
    useWorkspaceStore.setState({
      activeFilePath: "/some/file.ts",
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeFilePath).toBeNull();
  });

  it("Requirement 4a — a last-known agent session that's now exited falls back to main, not the dead session", () => {
    const sessions = mockSessions(W1);
    sessions[1]!.state = "exited"; // the "-alt" session died naturally, never explicitly deleted
    useWorkspaceStore.setState({
      lastSessionByWorktree: { [W1]: `${W1}-alt` },
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe(`${W1}-main`);
  });

  it("Requirement 4a (negative) — a last-known agent session that's still alive still wins the fallback", () => {
    const sessions = mockSessions(W1); // "-alt" is state: "idle" — alive
    useWorkspaceStore.setState({
      lastSessionByWorktree: { [W1]: `${W1}-alt` },
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe(`${W1}-alt`);
  });

  it("Requirement 4b — a last-known terminal session that's now exited falls back to the first terminal, same bug class as 4a", () => {
    // `term-live` listed first — the fallback (once the dead last-known id
    // is correctly rejected) is "first terminal in the list", same
    // unfiltered semantics as the existing agent fallback chain (Requirement
    // 4a's "falls through to mainSlot → agents[0] → null" shape) — only the
    // last-known-id check itself gains the `state !== "exited"` guard.
    const sessions: Session[] = [
      ...mockSessions(W1),
      {
        id: `${W1}-term-live`,
        worktreeId: W1,
        projectId: P1,
        modeId: null,
        type: "terminal",
        state: "idle",
        lifecycleState: "idle",
        isMain: false,
        tmuxName: "term-live",
        createdAt: new Date().toISOString(),
      },
      {
        id: `${W1}-term-old`,
        worktreeId: W1,
        projectId: P1,
        modeId: null,
        type: "terminal",
        state: "exited",
        lifecycleState: "exited",
        isMain: false,
        tmuxName: "term-old",
        createdAt: new Date().toISOString(),
      },
    ];
    useWorkspaceStore.setState({
      lastTerminalByWorktree: { [W1]: `${W1}-term-old` },
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    // The exited last-known id is rejected, not carried through — it falls
    // back to the first terminal, not the dead one.
    expect(state.activeTerminalSessionId).toBe(`${W1}-term-live`);
  });

  it("Phase 1 — a superseded last-known agent falls back to main, not the hidden session", () => {
    const sessions = mockSessions(W1);
    sessions[1] = { ...sessions[1]!, supersededBy: `${W1}-main` }; // "-alt" hidden from tabs
    useWorkspaceStore.setState({
      lastSessionByWorktree: { [W1]: `${W1}-alt` },
    });
    useWorkspaceStore.getState().setActiveWorktree(P1, W1, sessions);
    const state = useWorkspaceStore.getState();
    // "-alt" is not tab-visible (superseded) → pickWorktreeAgent falls to main.
    expect(state.activeSessionId).toBe(`${W1}-main`);
  });
});

/**
 * A direct session has no worktree — activeWorktreeId is always null and the
 * context key is the project id (layoutKey = activeWorktreeId ?? activeDirectContextId).
 * setActiveFile used to key on activeWorktreeId directly, so a direct session's
 * open file was never remembered and could never be restored.
 */
describe("useWorkspaceStore - file memory per context", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeProjectId: null,
      activeWorktreeId: null,
      activeDirectContextId: null,
      activeSessionId: null,
      activeFilePath: null,
      lastFileByWorktree: {},
    });
  });

  it("remembers a direct session's open file under the project key", () => {
    useWorkspaceStore.getState().setActiveDirectContext(P1);
    useWorkspaceStore.getState().setActiveFile("/docs/plan.md");

    expect(useWorkspaceStore.getState().lastFileByWorktree[P1]).toBe("/docs/plan.md");
  });

  it("restores a direct session's last file on re-entering the context", () => {
    useWorkspaceStore.getState().setActiveDirectContext(P1);
    useWorkspaceStore.getState().setActiveFile("/docs/plan.md");

    // Leave the direct context, then come back.
    useWorkspaceStore.getState().setActiveDirectContext(null);
    useWorkspaceStore.setState({ activeFilePath: null });
    useWorkspaceStore.getState().setActiveDirectContext(P1);

    expect(useWorkspaceStore.getState().activeFilePath).toBe("/docs/plan.md");
  });

  it("still keys worktree sessions by worktree id", () => {
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().setActiveFile("/src/index.ts");

    expect(useWorkspaceStore.getState().lastFileByWorktree[W1]).toBe("/src/index.ts");
  });

  it("keeps worktree and direct file memory in separate keys", () => {
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().setActiveFile("/src/index.ts");

    useWorkspaceStore.setState({ activeWorktreeId: null });
    useWorkspaceStore.getState().setActiveDirectContext(P1);
    useWorkspaceStore.getState().setActiveFile("/docs/plan.md");

    const { lastFileByWorktree } = useWorkspaceStore.getState();
    expect(lastFileByWorktree[W1]).toBe("/src/index.ts");
    expect(lastFileByWorktree[P1]).toBe("/docs/plan.md");
  });

  it("does not record a file when there is no active context", () => {
    useWorkspaceStore.getState().setActiveFile("/orphan.ts");
    expect(useWorkspaceStore.getState().lastFileByWorktree).toEqual({});
    expect(useWorkspaceStore.getState().activeFilePath).toBe("/orphan.ts");
  });
});

// --- v14 -> v15 migration: workspace detachment (agent-interaction-workspaces/
// 04-workspaces Phase 3a, Decision 5/Risk #7) ---
describe("useWorkspaceStore - v14 -> v15 migration (workspace detachment)", () => {
  const STORAGE_KEY = "vibestation:workspace";

  const doc = {
    id: "doc-1",
    name: "Review Sprint",
    contextKey: W1,
    mode: "free" as const,
    tiles: [{ id: "tile-1", kind: "agent" as const, sessionId: "sess-1" }],
    tree: null,
    freeRects: { "tile-1": { x: 0, y: 0, w: 40, h: 40 } },
  };

  function v14Layout(activeWorkspaceId: string | null) {
    return {
      toolPanelVisible: true,
      toolPanelTab: "files",
      terminalDockVisible: false,
      toolSplitOrientation: "horizontal",
      layoutMode: "workspace",
      activeWorkspaceId,
      scratchCanvas: null,
    };
  }

  beforeEach(async () => {
    localStorage.clear();
    await useWorkspaceStore.persist.clearStorage?.();
  });

  it("3a.T1 — a saved WorkspaceDoc survives the migration with no data loss", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          workspaceDocs: { [doc.id]: doc },
          layoutByWorktree: { [W1]: v14Layout(doc.id) },
        },
        version: 14,
      }),
    );

    await useWorkspaceStore.persist.rehydrate();

    const state = useWorkspaceStore.getState();
    expect(state.workspaceDocs[doc.id]).toEqual(doc);
  });

  it("3a.T2 — clears layoutByWorktree[wtId].activeWorkspaceId when it pointed at a saved doc (Risk #7)", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          workspaceDocs: { [doc.id]: doc },
          layoutByWorktree: { [W1]: v14Layout(doc.id) },
        },
        version: 14,
      }),
    );

    await useWorkspaceStore.persist.rehydrate();

    const state = useWorkspaceStore.getState();
    expect(state.layoutByWorktree[W1]?.activeWorkspaceId).toBeNull();
    // Everything else on the entry is preserved, only the pointer is cleared.
    expect(state.layoutByWorktree[W1]?.toolPanelVisible).toBe(true);
    expect(state.layoutByWorktree[W1]?.layoutMode).toBe("workspace");
  });

  it("leaves activeWorkspaceId alone when it's null or points at nothing (no-op case)", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          workspaceDocs: {},
          layoutByWorktree: { [W2]: v14Layout(null) },
        },
        version: 14,
      }),
    );

    await useWorkspaceStore.persist.rehydrate();

    const state = useWorkspaceStore.getState();
    expect(state.layoutByWorktree[W2]?.activeWorkspaceId).toBeNull();
  });
});

// --- insertTileIntoCanvas / findWorkspacesTilingSession (agent-interaction-
// workspaces/04-workspaces Phase 4c, Decision 8) ---
describe("insertTileIntoCanvas", () => {
  it("appends a free-mode tile with a cascading rect and no worktreeId when it matches sameWorktreeId", () => {
    const canvas: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const next = insertTileIntoCanvas(canvas, "agent", "sess-1", W1, W1);
    expect(next.tiles).toHaveLength(1);
    expect(next.tiles[0]).toMatchObject({ kind: "agent", sessionId: "sess-1" });
    expect(next.tiles[0]!.worktreeId).toBeUndefined();
    expect(next.freeRects[next.tiles[0]!.id]).toBeDefined();
  });

  it("stamps worktreeId on the tile when it differs from sameWorktreeId (cross-context tile)", () => {
    const canvas: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const next = insertTileIntoCanvas(canvas, "agent", "sess-1", W2, W1);
    expect(next.tiles[0]!.worktreeId).toBe(W2);
  });

  it("builds a fresh tree when inserting the first tile in tiled mode", () => {
    const canvas: CanvasGeometry = { mode: "tiled", tiles: [], tree: null, freeRects: {} };
    const next = insertTileIntoCanvas(canvas, "agent", "sess-1");
    expect(next.tree).not.toBeNull();
    expect(next.tree!.type).toBe("leaf");
  });

  it("splits off the tree's last tile when inserting a second tile in tiled mode", () => {
    const canvas: CanvasGeometry = { mode: "tiled", tiles: [], tree: null, freeRects: {} };
    const withOne = insertTileIntoCanvas(canvas, "agent", "sess-1");
    const withTwo = insertTileIntoCanvas(withOne, "agent", "sess-2");
    expect(withTwo.tiles).toHaveLength(2);
    expect(withTwo.tree!.type).toBe("split");
  });

  it("never mutates the input canvas", () => {
    const canvas: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    insertTileIntoCanvas(canvas, "agent", "sess-1");
    expect(canvas.tiles).toHaveLength(0);
  });
});

describe("findWorkspacesTilingSession", () => {
  const doc = (id: string, sessionIds: string[]) => ({
    id,
    name: id,
    contextKey: W1,
    mode: "free" as const,
    tiles: sessionIds.map((sid, i) => ({ id: `tile-${i}`, kind: "agent" as const, sessionId: sid })),
    tree: null,
    freeRects: {},
  });

  it("returns every doc that tiles the given sessionId", () => {
    const docs = {
      a: doc("a", ["sess-1"]),
      b: doc("b", ["sess-2"]),
      c: doc("c", ["sess-1", "sess-3"]),
    };
    const matches = findWorkspacesTilingSession("sess-1", docs);
    expect(matches.map((d) => d.id).sort()).toEqual(["a", "c"]);
  });

  it("returns an empty array when no doc tiles the session", () => {
    const docs = { a: doc("a", ["sess-1"]) };
    expect(findWorkspacesTilingSession("sess-nobody", docs)).toEqual([]);
  });
});

describe("removeTileFromCanvas", () => {
  it("drops the tile from `tiles` and its free-mode rect", () => {
    const empty: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const withTile = insertTileIntoCanvas(empty, "agent", "sess-1");
    const tileId = withTile.tiles[0]!.id;
    const next = removeTileFromCanvas(withTile, tileId);
    expect(next.tiles).toHaveLength(0);
    expect(next.freeRects[tileId]).toBeUndefined();
  });

  it("collapses the tiled-mode tree around the removed leaf", () => {
    const empty: CanvasGeometry = { mode: "tiled", tiles: [], tree: null, freeRects: {} };
    const withOne = insertTileIntoCanvas(empty, "agent", "sess-1");
    const withTwo = insertTileIntoCanvas(withOne, "agent", "sess-2");
    const firstTileId = withTwo.tiles[0]!.id;
    const next = removeTileFromCanvas(withTwo, firstTileId);
    expect(next.tiles).toHaveLength(1);
    expect(next.tree!.type).toBe("leaf");
  });

  it("never mutates the input canvas", () => {
    const empty: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const withTile = insertTileIntoCanvas(empty, "agent", "sess-1");
    const tileId = withTile.tiles[0]!.id;
    removeTileFromCanvas(withTile, tileId);
    expect(withTile.tiles).toHaveLength(1);
  });

  it("is a no-op (returns tiles unchanged) for an unknown tile id", () => {
    const empty: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const withTile = insertTileIntoCanvas(empty, "agent", "sess-1");
    const next = removeTileFromCanvas(withTile, "nonexistent");
    expect(next.tiles).toHaveLength(1);
  });
});

// --- relinkSessionInCanvas / relinkSessionTiles / resolveSupersededChains
// (present-tickmark-replacement/02-reset-relink) ---
describe("relinkSessionInCanvas", () => {
  it("repoints a matching tile's sessionId, keeping the same tile id", () => {
    const empty: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const withTile = insertTileIntoCanvas(empty, "agent", "sess-old");
    const tileId = withTile.tiles[0]!.id;
    const next = relinkSessionInCanvas(withTile, "sess-old", "sess-new");
    expect(next.tiles).toHaveLength(1);
    expect(next.tiles[0]!.id).toBe(tileId);
    expect(next.tiles[0]!.sessionId).toBe("sess-new");
  });

  it("returns the SAME canvas reference when no tile matches", () => {
    const empty: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const withTile = insertTileIntoCanvas(empty, "agent", "sess-other");
    const next = relinkSessionInCanvas(withTile, "sess-old", "sess-new");
    expect(next).toBe(withTile);
  });
});

describe("useWorkspaceStore - relinkSessionTiles selection", () => {
  it("follows activeSessionId to the replacement", () => {
    useWorkspaceStore.setState({ activeSessionId: "sess-old" });
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new");
    expect(useWorkspaceStore.getState().activeSessionId).toBe("sess-new");
  });

  it("followSelection:false (reconnect refresh) leaves the user's selection alone", () => {
    useWorkspaceStore.setState({
      activeSessionId: "sess-old",
      lastSessionByWorktree: { w: "sess-old" },
    });
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new", { followSelection: false });
    const st = useWorkspaceStore.getState();
    expect(st.activeSessionId).toBe("sess-old");
    expect(st.lastSessionByWorktree.w).toBe("sess-old");
  });

  it("repoints lastSessionByWorktree when following", () => {
    useWorkspaceStore.setState({ lastSessionByWorktree: { w: "sess-old", x: "other" } });
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new");
    expect(useWorkspaceStore.getState().lastSessionByWorktree).toEqual({ w: "sess-new", x: "other" });
  });

  it("leaves an unrelated active session alone", () => {
    useWorkspaceStore.setState({ activeSessionId: "a" });
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new");
    expect(useWorkspaceStore.getState().activeSessionId).toBe("a");
  });
});

describe("useWorkspaceStore - relinkSessionTiles", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      layoutByWorktree: {},
      workspaceDocs: {},
    });
  });

  it("repoints a scratch-canvas tile referencing the old session to the new session", () => {
    const scratch = insertTileIntoCanvas(
      { mode: "free", tiles: [], tree: null, freeRects: {} },
      "agent",
      "sess-old",
    );
    useWorkspaceStore.setState({
      layoutByWorktree: { [W1]: { ...DEFAULT_WORKTREE_LAYOUT, scratchCanvas: scratch } },
    });
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new");
    const tiles = useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!.tiles;
    expect(tiles[0]!.sessionId).toBe("sess-new");
  });

  it("repoints a tile in a saved workspace doc", () => {
    const doc = {
      id: "doc-1",
      name: "doc-1",
      contextKey: W1,
      mode: "free" as const,
      tiles: [{ id: "tile-1", kind: "agent" as const, sessionId: "sess-old" }],
      tree: null,
      freeRects: {},
    };
    useWorkspaceStore.setState({ workspaceDocs: { "doc-1": doc } });
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new");
    expect(useWorkspaceStore.getState().workspaceDocs["doc-1"]!.tiles[0]!.sessionId).toBe("sess-new");
  });

  it("repoints a tile present in TWO saved docs at once, in the same call", () => {
    const mkDoc = (id: string) => ({
      id,
      name: id,
      contextKey: W1,
      mode: "free" as const,
      tiles: [{ id: `${id}-tile`, kind: "agent" as const, sessionId: "sess-old" }],
      tree: null,
      freeRects: {},
    });
    useWorkspaceStore.setState({ workspaceDocs: { a: mkDoc("a"), b: mkDoc("b") } });
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new");
    const docs = useWorkspaceStore.getState().workspaceDocs;
    expect(docs.a!.tiles[0]!.sessionId).toBe("sess-new");
    expect(docs.b!.tiles[0]!.sessionId).toBe("sess-new");
  });

  it("is a no-op (no state churn) when nothing matches", () => {
    const doc = {
      id: "doc-1",
      name: "doc-1",
      contextKey: W1,
      mode: "free" as const,
      tiles: [{ id: "tile-1", kind: "agent" as const, sessionId: "sess-other" }],
      tree: null,
      freeRects: {},
    };
    useWorkspaceStore.setState({ workspaceDocs: { "doc-1": doc } });
    const before = useWorkspaceStore.getState().workspaceDocs;
    useWorkspaceStore.getState().relinkSessionTiles("sess-old", "sess-new");
    expect(useWorkspaceStore.getState().workspaceDocs).toBe(before);
  });
});

describe("removeTilesForSessionInCanvas", () => {
  it("removes a matching tile, leaving unrelated tiles untouched", () => {
    const empty: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const withOne = insertTileIntoCanvas(empty, "agent", "sess-doomed");
    const withTwo = insertTileIntoCanvas(withOne, "agent", "sess-keep");
    const next = removeTilesForSessionInCanvas(withTwo, "sess-doomed");
    expect(next.tiles).toHaveLength(1);
    expect(next.tiles[0]!.sessionId).toBe("sess-keep");
  });

  it("returns the SAME canvas reference when no tile matches", () => {
    const empty: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    const withTile = insertTileIntoCanvas(empty, "agent", "sess-other");
    const next = removeTilesForSessionInCanvas(withTile, "sess-doomed");
    expect(next).toBe(withTile);
  });
});

describe("useWorkspaceStore - removeTilesForSession", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      activeSessionId: null,
      activeTerminalSessionId: null,
      layoutByWorktree: {},
      workspaceDocs: {},
      lastSessionByWorktree: {},
      lastTerminalByWorktree: {},
    });
  });

  it("Requirement 5a — removes a scratch-canvas tile referencing the deleted session", () => {
    const scratch = insertTileIntoCanvas(
      { mode: "free", tiles: [], tree: null, freeRects: {} },
      "agent",
      "sess-doomed",
    );
    useWorkspaceStore.setState({
      layoutByWorktree: { [W1]: { ...DEFAULT_WORKTREE_LAYOUT, scratchCanvas: scratch } },
    });
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed");
    expect(useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!.tiles).toHaveLength(0);
  });

  it("Requirement 5a — removes a tile from a saved workspace doc", () => {
    const doc = {
      id: "doc-1",
      name: "doc-1",
      contextKey: W1,
      mode: "free" as const,
      tiles: [{ id: "tile-1", kind: "agent" as const, sessionId: "sess-doomed" }],
      tree: null,
      freeRects: {},
    };
    useWorkspaceStore.setState({ workspaceDocs: { "doc-1": doc } });
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed");
    expect(useWorkspaceStore.getState().workspaceDocs["doc-1"]!.tiles).toHaveLength(0);
  });

  it("Requirement 5c — is a no-op (same reference) when nothing matched", () => {
    const doc = {
      id: "doc-1",
      name: "doc-1",
      contextKey: W1,
      mode: "free" as const,
      tiles: [{ id: "tile-1", kind: "agent" as const, sessionId: "sess-other" }],
      tree: null,
      freeRects: {},
    };
    useWorkspaceStore.setState({ workspaceDocs: { "doc-1": doc } });
    const beforeDocs = useWorkspaceStore.getState().workspaceDocs;
    const beforeState = useWorkspaceStore.getState();
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed");
    expect(useWorkspaceStore.getState().workspaceDocs).toBe(beforeDocs);
    expect(useWorkspaceStore.getState()).toBe(beforeState);
  });

  it("Requirement 5d — clears activeSessionId/activeTerminalSessionId when they equal the deleted id", () => {
    useWorkspaceStore.setState({
      activeSessionId: "sess-doomed",
      activeTerminalSessionId: "term-doomed",
    });
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed");
    expect(useWorkspaceStore.getState().activeSessionId).toBeNull();
    // Different id — untouched by this call.
    expect(useWorkspaceStore.getState().activeTerminalSessionId).toBe("term-doomed");
  });

  it("Regression — falls back to the worktree's main-slot session when the deleted session was active, given the worktree's remaining sessions", () => {
    const [main, alt] = mockSessions(W1);
    useWorkspaceStore.setState({ activeSessionId: alt!.id });
    // `alt` was deleted — the caller passes the worktree's remaining
    // sessions (post-deletion), which still contains the main-slot session.
    useWorkspaceStore.getState().removeTilesForSession(alt!.id, [main!]);
    expect(useWorkspaceStore.getState().activeSessionId).toBe(main!.id);
  });

  it("Regression — falls back to null (not left dangling on the deleted id) when no remaining sessions are passed", () => {
    useWorkspaceStore.setState({ activeSessionId: "sess-doomed" });
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed");
    expect(useWorkspaceStore.getState().activeSessionId).toBeNull();
  });

  it("Phase 1 — falls back to the first tab-visible agent (not main-only) when the remaining sessions have no main slot", () => {
    const [, alt] = mockSessions(W1);
    useWorkspaceStore.setState({ activeSessionId: "sess-doomed" });
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed", [alt!]);
    // `alt` is a tab-visible agent → pickWorktreeAgent picks it (no main present).
    expect(useWorkspaceStore.getState().activeSessionId).toBe(alt!.id);
  });

  it("Phase 1 — skips superseded remaining agents when re-picking after a deletion", () => {
    const [main, alt] = mockSessions(W1);
    const superseded = { ...alt!, supersededBy: main!.id };
    useWorkspaceStore.setState({ activeSessionId: "sess-doomed" });
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed", [main!, superseded]);
    // superseded `alt` is hidden from tabs → main is the pick.
    expect(useWorkspaceStore.getState().activeSessionId).toBe(main!.id);
  });

  it("Requirement 5d — deletes lastSessionByWorktree/lastTerminalByWorktree entries pointing at the deleted id", () => {
    useWorkspaceStore.setState({
      lastSessionByWorktree: { [W1]: "sess-doomed", [W2]: "sess-other" },
      lastTerminalByWorktree: { [W1]: "sess-doomed" },
    });
    useWorkspaceStore.getState().removeTilesForSession("sess-doomed");
    const state = useWorkspaceStore.getState();
    expect(state.lastSessionByWorktree).toEqual({ [W2]: "sess-other" });
    expect(state.lastTerminalByWorktree).toEqual({});
  });

  it("Phase 2 — a deleted DIRECT agent re-selects the neighbor (before in tab order), not main", () => {
    const direct = (id: string, sortOrder: number): Session => ({
      id,
      worktreeId: null,
      projectId: P1,
      modeId: "mode-1",
      type: "agent",
      isMain: false,
      state: "idle",
      lifecycleState: "idle",
      tmuxName: id,
      sortOrder,
      createdAt: new Date().toISOString(),
    });
    useWorkspaceStore.setState({
      activeWorktreeId: null,
      activeDirectContextId: P1,
      activeSessionId: "s2",
    });
    const remaining = [direct("s1", 1), direct("s3", 3)];
    useWorkspaceStore.getState().removeTilesForSession("s2", remaining, direct("s2", 2));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("s1");
  });

  it("Phase 2 — deleting the last direct agent falls back to null (project home)", () => {
    useWorkspaceStore.setState({
      activeWorktreeId: null,
      activeDirectContextId: P1,
      activeSessionId: "s1",
    });
    const only = {
      id: "s1",
      worktreeId: null as string | null,
      projectId: P1,
      modeId: "mode-1",
      type: "agent" as const,
      isMain: false,
      state: "idle" as const,
      lifecycleState: "idle",
      tmuxName: "s1",
      createdAt: new Date().toISOString(),
    } as Session;
    useWorkspaceStore.getState().removeTilesForSession("s1", [], only);
    expect(useWorkspaceStore.getState().activeSessionId).toBeNull();
  });

  it("Phase 2 — a deleted direct agent with no closed Session degrades to the first remaining tab", () => {
    const direct = (id: string, sortOrder: number): Session => ({
      id,
      worktreeId: null,
      projectId: P1,
      modeId: "mode-1",
      type: "agent",
      isMain: false,
      state: "idle",
      lifecycleState: "idle",
      tmuxName: id,
      sortOrder,
      createdAt: new Date().toISOString(),
    });
    useWorkspaceStore.setState({
      activeWorktreeId: null,
      activeDirectContextId: P1,
      activeSessionId: "s2",
    });
    // No `closed` session passed (reconnect safety-net call) → first tab.
    useWorkspaceStore.getState().removeTilesForSession("s2", [direct("s1", 1), direct("s3", 3)]);
    expect(useWorkspaceStore.getState().activeSessionId).toBe("s1");
  });
});

describe("resolveSupersededChains", () => {
  it("resolves a multi-hop chain to the FINAL live id, not the intermediate hop", () => {
    const sessions = [
      { id: "A", supersededBy: "B" },
      { id: "B", supersededBy: "C" },
      { id: "C", supersededBy: null },
    ];
    const pairs = resolveSupersededChains(sessions);
    // A must resolve all the way to C, never stopping at the intermediate B.
    expect(pairs).toContainEqual({ oldId: "A", finalId: "C" });
    expect(pairs.find((p) => p.oldId === "A")!.finalId).not.toBe("B");
  });

  it("produces no pair for a session with no supersededBy", () => {
    const sessions = [{ id: "A", supersededBy: null }];
    expect(resolveSupersededChains(sessions)).toEqual([]);
  });

  it("terminates instead of looping forever on a cyclic chain", () => {
    const sessions = [
      { id: "A", supersededBy: "B" },
      { id: "B", supersededBy: "A" },
    ];
    expect(() => resolveSupersededChains(sessions)).not.toThrow();
  });
});

// --- toggleWorktreeToolsTile / toggleCanvasToolbar (canvas-mode top-bar
// rework: the Tools button adds/removes a canvas tile instead of toggling
// content visibility; the new chevron discloses/hides the canvas toolbar) ---
describe("useWorkspaceStore - toggleWorktreeToolsTile", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      layoutByWorktree: {},
      workspaceDocs: {},
    });
  });

  it("is a no-op when no canvas (scratch or saved) exists yet for the active worktree", () => {
    const before = useWorkspaceStore.getState();
    useWorkspaceStore.getState().toggleWorktreeToolsTile();
    const after = useWorkspaceStore.getState();
    expect(after).toBe(before);
    expect(after.layoutByWorktree[W1]).toBeUndefined();
  });

  it("adds a Tools tile to the scratch canvas when none exists, then removes it on a second toggle", () => {
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: { ...DEFAULT_WORKTREE_LAYOUT, scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} } },
      },
    });
    useWorkspaceStore.getState().toggleWorktreeToolsTile();
    const afterAdd = useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!;
    expect(afterAdd.tiles).toHaveLength(1);
    expect(afterAdd.tiles[0]).toMatchObject({ kind: "tools" });

    useWorkspaceStore.getState().toggleWorktreeToolsTile();
    const afterRemove = useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!;
    expect(afterRemove.tiles).toHaveLength(0);
  });

  it("does not add a second Tools tile sharing the same pane key (regression: worktreeId-fallback mismatch)", () => {
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: { ...DEFAULT_WORKTREE_LAYOUT, scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} } },
      },
    });
    useWorkspaceStore.getState().toggleWorktreeToolsTile();
    useWorkspaceStore.getState().toggleWorktreeToolsTile();
    useWorkspaceStore.getState().toggleWorktreeToolsTile();
    const canvas = useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!;
    const toolsTiles = canvas.tiles.filter((t) => t.kind === "tools");
    expect(toolsTiles).toHaveLength(1);
  });

  it("always targets the scratch canvas, ignoring a stale activeWorkspaceId (a worktree never binds to a saved doc)", () => {
    const docId = "doc-1";
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          activeWorkspaceId: docId,
          scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} },
        },
      },
      workspaceDocs: {
        [docId]: { id: docId, name: "Doc", contextKey: W1, mode: "free", tiles: [], tree: null, freeRects: {} },
      },
    });
    useWorkspaceStore.getState().toggleWorktreeToolsTile();
    const state = useWorkspaceStore.getState();
    expect(state.layoutByWorktree[W1]!.scratchCanvas!.tiles).toHaveLength(1);
    // The doc is untouched — it's never a target for this action.
    expect(state.workspaceDocs[docId]!.tiles).toHaveLength(0);
  });
});

describe("useWorkspaceStore - toggleCanvasToolbar", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      layoutByWorktree: {},
    });
  });

  it("flips canvasToolbarVisible from the default (true) to false and back", () => {
    expect(DEFAULT_WORKTREE_LAYOUT.canvasToolbarVisible).toBe(true);
    useWorkspaceStore.getState().toggleCanvasToolbar();
    expect(useWorkspaceStore.getState().layoutByWorktree[W1]!.canvasToolbarVisible).toBe(false);
    useWorkspaceStore.getState().toggleCanvasToolbar();
    expect(useWorkspaceStore.getState().layoutByWorktree[W1]!.canvasToolbarVisible).toBe(true);
  });
});

describe("useWorkspaceStore - revealReferences", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          toolPanelVisible: false,
          toolPanelTab: "vcs",
        },
      },
      fileTreeVisible: false,
      filesLeftPaneMode: {},
      pendingReferencesQuery: null,
    });
  });

  it("sets toolPanelVisible, toolPanelTab=files, filesLeftPaneMode=references, and pendingReferencesQuery in classic mode without flipping fileTreeVisible or leaving tools fullscreen", () => {
    useWorkspaceStore.setState({ workspacePaneFullscreen: "tools" });
    const query = {
      worktreeId: W1,
      path: "/src/main.rs",
      line: 10,
      character: 5,
      symbol: "my_symbol",
    };
    useWorkspaceStore.getState().revealReferences(W1, query);

    const state = useWorkspaceStore.getState();
    const layout = state.layoutByWorktree[W1]!;
    expect(layout.toolPanelVisible).toBe(true);
    expect(layout.toolPanelTab).toBe("files");
    expect(state.fileTreeVisible).toBe(false);
    // Cmd+click comes from inside the fullscreen tools pane, which already
    // shows the references panel — the reveal must not kick the user out.
    expect(state.workspacePaneFullscreen).toBe("tools");
    expect(state.filesLeftPaneMode[W1]).toBe("references");
    expect(state.pendingReferencesQuery).toEqual(query);
  });

  it("drops a terminal/agent pane fullscreen that would cover the references panel", () => {
    for (const fs of ["terminal", "agent"] as const) {
      useWorkspaceStore.setState({ workspacePaneFullscreen: fs });
      useWorkspaceStore.getState().revealReferences(W1, {
        worktreeId: W1,
        path: "/src/main.rs",
        line: 1,
        character: 1,
        symbol: "x",
      });
      expect(useWorkspaceStore.getState().workspacePaneFullscreen).toBeNull();
    }
  });

  it("inserts tools tile into scratchCanvas when in workspace layout mode", () => {
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          layoutMode: "workspace",
          scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} },
        },
      },
    });

    const query = {
      worktreeId: W1,
      path: "/src/lib.rs",
      line: 2,
      character: 3,
      symbol: "test_fn",
    };
    useWorkspaceStore.getState().revealReferences(W1, query);

    const state = useWorkspaceStore.getState();
    const layout = state.layoutByWorktree[W1]!;
    expect(layout.scratchCanvas!.tiles.some((t) => t.kind === "tools")).toBe(true);
    expect(state.fileTreeVisible).toBe(false);
    expect(state.filesLeftPaneMode[W1]).toBe("references");
    expect(state.pendingReferencesQuery).toEqual(query);
  });
});

describe("useWorkspaceStore - revealToolsPane", () => {
  const OTHER = "w-other";
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      layoutByWorktree: {
        [W1]: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelVisible: false, toolPanelTab: "vcs" },
      },
      workspacePaneFullscreen: null,
      mobileSidebarOpen: false,
      layoutTransitionHint: null,
      revealSeq: 0,
    });
  });

  it("sets visible + tab for a NON-active key, bumps revealSeq, closes the phone sidebar", () => {
    useWorkspaceStore.setState({ mobileSidebarOpen: true });
    useWorkspaceStore.getState().revealToolsPane(OTHER, "files");
    const s = useWorkspaceStore.getState();
    expect(s.layoutByWorktree[OTHER]?.toolPanelVisible).toBe(true);
    expect(s.layoutByWorktree[OTHER]?.toolPanelTab).toBe("files");
    // the active context's own layout is untouched
    expect(s.layoutByWorktree[W1]?.toolPanelVisible).toBe(false);
    expect(s.mobileSidebarOpen).toBe(false);
    expect(s.revealSeq).toBe(1);
    expect(s.revealContextId).toBe(OTHER);
  });

  it("clears agent/terminal fullscreen, keeps tools fullscreen", () => {
    for (const fs of ["agent", "terminal"] as const) {
      useWorkspaceStore.setState({ workspacePaneFullscreen: fs });
      useWorkspaceStore.getState().revealToolsPane(W1, "files");
      expect(useWorkspaceStore.getState().workspacePaneFullscreen).toBeNull();
    }
    useWorkspaceStore.setState({ workspacePaneFullscreen: "tools" });
    useWorkspaceStore.getState().revealToolsPane(W1, "files");
    expect(useWorkspaceStore.getState().workspacePaneFullscreen).toBe("tools");
  });

  it("canvas mode: exactly one tools tile after two calls; scratchCanvas null inserts nothing", () => {
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          layoutMode: "workspace",
          scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} },
        },
        [OTHER]: { ...DEFAULT_WORKTREE_LAYOUT, layoutMode: "workspace", scratchCanvas: null },
      },
    });
    useWorkspaceStore.getState().revealToolsPane(W1, "files");
    useWorkspaceStore.getState().revealToolsPane(W1, "vcs");
    const tiles = useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!.tiles;
    expect(tiles.filter((t) => t.kind === "tools")).toHaveLength(1);
    expect(useWorkspaceStore.getState().layoutByWorktree[W1]!.toolPanelTab).toBe("vcs");

    expect(() => useWorkspaceStore.getState().revealToolsPane(OTHER, "files")).not.toThrow();
    const o = useWorkspaceStore.getState().layoutByWorktree[OTHER]!;
    expect(o.scratchCanvas).toBeNull();
    expect(o.toolPanelVisible).toBe(true);
  });

  it("transition hint 'split' only when not in workspace mode AND the pane was hidden", () => {
    useWorkspaceStore.getState().revealToolsPane(W1, "files");
    expect(useWorkspaceStore.getState().layoutTransitionHint).toBe("split");

    // already open (split mode) -> no hint
    useWorkspaceStore.setState({ layoutTransitionHint: null });
    useWorkspaceStore.getState().revealToolsPane(W1, "vcs");
    expect(useWorkspaceStore.getState().layoutTransitionHint).toBeNull();

    // canvas mode, pane hidden -> no hint
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          layoutMode: "workspace",
          toolPanelVisible: false,
          scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} },
        },
      },
    });
    useWorkspaceStore.getState().revealToolsPane(W1, "files");
    expect(useWorkspaceStore.getState().layoutTransitionHint).toBeNull();
  });

  it("setActiveFilePathAtLine keeps endLine only when greater than the start", () => {
    const st = useWorkspaceStore.getState();
    st.setActiveFilePathAtLine(W1, "a.rs", 10, undefined, { scope: "worktree", endLine: 20 });
    expect(useWorkspaceStore.getState().pendingLineTarget?.endLine).toBe(20);
    st.setActiveFilePathAtLine(W1, "a.rs", 10, undefined, { scope: "worktree", endLine: 5 });
    expect(useWorkspaceStore.getState().pendingLineTarget?.endLine).toBeUndefined();
  });
});

// --- syncSessionsFromApi opt-in prune mode (reconnect-stale-state Phase 1) ---
describe("useWorkspaceStore - syncSessionsFromApi prune mode", () => {
  const mkSess = (id: string, state: Session["state"]): Session => ({
    id,
    worktreeId: W1,
    projectId: P1,
    modeId: null,
    type: "agent",
    state,
    lifecycleState: state,
    isMain: false,
    tmuxName: id,
    createdAt: new Date().toISOString(),
  });

  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({ sessionStates: {} });
  });

  it("1.T1 — prune mode drops ids absent from the latest list", () => {
    const sessA = mkSess("sess-a", "working");
    const sessB = mkSess("sess-b", "idle");

    useWorkspaceStore.getState().syncSessionsFromApi([sessA], { prune: true });
    useWorkspaceStore.getState().syncSessionsFromApi([sessB], { prune: true });

    const states = useWorkspaceStore.getState().sessionStates;
    expect(states["sess-b"]).toBe("idle");
    expect(states["sess-a"]).toBeUndefined();
  });

  it("1.T2 — default (no opts) is upsert-only, keeping ids absent from the later list", () => {
    const sessA = mkSess("sess-a", "working");
    const sessB = mkSess("sess-b", "idle");

    useWorkspaceStore.getState().syncSessionsFromApi([sessA]);
    useWorkspaceStore.getState().syncSessionsFromApi([sessB]);

    const states = useWorkspaceStore.getState().sessionStates;
    expect(states["sess-b"]).toBe("idle");
    expect(states["sess-a"]).toBe("working");
  });

  it("1.T3 — default (no opts) still updates an existing id to its new state", () => {
    const sessA_v1 = mkSess("sess-a", "working");
    const sessA_v1_with_new_state = mkSess("sess-a", "exited");

    useWorkspaceStore.getState().syncSessionsFromApi([sessA_v1]);
    useWorkspaceStore.getState().syncSessionsFromApi([sessA_v1_with_new_state]);

    expect(useWorkspaceStore.getState().sessionStates["sess-a"]).toBe("exited");
  });
});

describe("useWorkspaceStore - peekFile slice", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      activeFilePath: "/a.ts",
      openFileTabsByWorktree: { [W1]: ["/a.ts", "/b.ts"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
      peekFile: null,
    });
  });

  const PEEK = { worktreeId: W1, path: "/b.ts", line: 42, matchText: null, source: "search" as const };

  function seedPeek() {
    useWorkspaceStore.getState().setPeekFile(PEEK);
    expect(useWorkspaceStore.getState().peekFile).toEqual(PEEK);
  }

  it("setPeekFile sets the slice and clearPeekFile clears it, leaving other fields untouched", () => {
    seedPeek();
    useWorkspaceStore.getState().clearPeekFile();
    const s = useWorkspaceStore.getState();
    expect(s.peekFile).toBeNull();
    expect(s.activeFilePath).toBe("/a.ts");
    expect(s.activeFileTabIdxByWorktree[W1]).toBe(0);
  });

  it("setActiveFile clears peekFile", () => {
    seedPeek();
    useWorkspaceStore.getState().setActiveFile("/c.ts");
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("openFileTabNew clears peekFile", () => {
    seedPeek();
    useWorkspaceStore.getState().openFileTabNew(W1, "/c.ts");
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("setActiveFilePathAtLine clears peekFile", () => {
    seedPeek();
    useWorkspaceStore.getState().setActiveFilePathAtLine(W1, "/c.ts", 7);
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("setActiveFileTabIdx clears peekFile", () => {
    seedPeek();
    useWorkspaceStore.getState().setActiveFileTabIdx(W1, 1);
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("closeFileTab clears peekFile", () => {
    seedPeek();
    useWorkspaceStore.getState().closeFileTab(W1, 0);
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("setActiveWorktree clears peekFile on a context switch", () => {
    seedPeek();
    useWorkspaceStore.getState().setActiveWorktree(P1, W2, mockSessions(W2));
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("setActiveDirectContext clears peekFile", () => {
    seedPeek();
    useWorkspaceStore.getState().setActiveDirectContext("project-direct");
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("clearWorkspaceSelection clears peekFile", () => {
    seedPeek();
    useWorkspaceStore.getState().clearWorkspaceSelection();
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  it("1.T3 — clearWorkspaceSelection leaves activeFileTabIdxByWorktree untouched; setActiveWorktree after it restores the previously active file", () => {
    const W1 = "wt-test-restore";
    const P1 = "p-test-restore";
    useWorkspaceStore.setState({
      activeProjectId: P1,
      activeWorktreeId: W1,
      openFileTabsByWorktree: { [W1]: ["/src/index.ts", "/src/app.tsx"] },
      activeFileTabIdxByWorktree: { [W1]: 1 },
      activeFilePath: "/src/app.tsx",
    });

    useWorkspaceStore.getState().clearWorkspaceSelection();

    const afterClear = useWorkspaceStore.getState();
    expect(afterClear.activeWorktreeId).toBeNull();
    expect(afterClear.activeFilePath).toBeNull();
    expect(afterClear.activeFileTabIdxByWorktree[W1]).toBe(1);

    afterClear.setActiveWorktree(P1, W1, []);

    const afterRestore = useWorkspaceStore.getState();
    expect(afterRestore.activeWorktreeId).toBe(W1);
    expect(afterRestore.activeFilePath).toBe("/src/app.tsx");
  });

  it("peekFile is NOT persisted (excluded from partialize)", () => {
    seedPeek();
    // Trigger a persist pass and confirm peekFile isn't in the persisted payload.
    useWorkspaceStore.getState().setActiveFile("/d.ts");
    const persisted = JSON.parse(localStorage.getItem(useWorkspaceStore.persist.getOptions()?.name ?? "storage") ?? "{}");
    expect(JSON.stringify(persisted.state ?? persisted)).not.toContain("peekFile");
  });

  it("1.T14 — diffLayoutMode is NOT persisted (excluded from partialize)", () => {
    useWorkspaceStore.getState().setDiffLayoutMode("side-by-side");
    // Trigger a persist pass the same way the peekFile test above does.
    useWorkspaceStore.getState().setActiveFile("/e.ts");
    const persisted = JSON.parse(localStorage.getItem(useWorkspaceStore.persist.getOptions()?.name ?? "storage") ?? "{}");
    expect(JSON.stringify(persisted.state ?? persisted)).not.toContain("diffLayoutMode");
  });

  // 4.3 & 4.T1: pushJump permanent-tab commit vs external peek
  it("4.3: pushJump({source:'definition', external: undefined}) commits to tabs; pushJump with external still peeks", () => {
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/new-def.ts",
      line: 12,
      matchText: null,
      source: "definition",
      external: undefined,
    });
    let s = useWorkspaceStore.getState();
    expect(s.peekFile).toBeNull();
    expect(s.openFileTabsByWorktree[W1]).toContain("/new-def.ts");
    expect(s.activeFilePath).toBe("/new-def.ts");
    const tabs = s.openFileTabsByWorktree[W1] ?? [];
    expect(s.activeFileTabIdxByWorktree[W1]).toBe(tabs.indexOf("/new-def.ts"));

    // external override still sets peekFile and does NOT touch openFileTabsByWorktree
    const preTabs = s.openFileTabsByWorktree[W1];
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/ext-def.ts",
      line: 34,
      matchText: null,
      source: "definition",
      external: { token: "tok-ext", displayPath: "/ext-def.ts" },
    });
    s = useWorkspaceStore.getState();
    expect(s.peekFile).toMatchObject({
      worktreeId: W1,
      path: "/ext-def.ts",
      line: 34,
      matchText: null,
      source: "definition",
      external: { token: "tok-ext", displayPath: "/ext-def.ts" },
    });
    expect(s.openFileTabsByWorktree[W1]).toEqual(preTabs);
  });

  it("4.T1: pushJump (a) def in-workspace commits permanent tab; (b) search coalesce peeks; (c) outline external peeks", () => {
    // (a) source:"definition", no existing tab, no external -> commits to openFileTabsByWorktree at new tab's index, activeFileTabIdxByWorktree matches that index (not -1), peekFile stays null
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/def-4t1.ts",
      line: 10,
      matchText: null,
      source: "definition",
    });
    let s = useWorkspaceStore.getState();
    expect(s.peekFile).toBeNull();
    const tabsA = s.openFileTabsByWorktree[W1] ?? [];
    expect(tabsA).toContain("/def-4t1.ts");
    expect(s.activeFileTabIdxByWorktree[W1]).toBe(tabsA.indexOf("/def-4t1.ts"));
    expect(s.activeFileTabIdxByWorktree[W1]).not.toBe(-1);
    expect(s.activeFilePath).toBe("/def-4t1.ts");

    // (b) source:"search", coalesce:true -> unchanged, sets peekFile
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/search-4t1.ts",
      line: 20,
      matchText: "query",
      source: "search",
      coalesce: true,
    });
    s = useWorkspaceStore.getState();
    expect(s.peekFile).toMatchObject({
      worktreeId: W1,
      path: "/search-4t1.ts",
      line: 20,
      matchText: "query",
      source: "search",
    });

    // (c) source:"outline" with external set -> sets peekFile, openFileTabsByWorktree unchanged
    const tabsBeforeC = s.openFileTabsByWorktree[W1];
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/outline-ext.ts",
      line: 30,
      matchText: null,
      source: "outline",
      external: { token: "tok-outline", displayPath: "/outline-ext.ts" },
    });
    s = useWorkspaceStore.getState();
    expect(s.peekFile).toMatchObject({
      worktreeId: W1,
      path: "/outline-ext.ts",
      line: 30,
      matchText: null,
      source: "outline",
      external: { token: "tok-outline", displayPath: "/outline-ext.ts" },
    });
    expect(s.openFileTabsByWorktree[W1]).toEqual(tabsBeforeC);
  });
});

describe("Phase 2 — Shared preview slot + back/forward history", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      activeFilePath: "/a.ts",
      openFileTabsByWorktree: { [W1]: ["/a.ts", "/b.ts"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
      peekFile: null,
      backStack: {},
      forwardStack: {},
      pendingLineTarget: null,
    });
  });

  // L7: re-entering the persisted active worktree must not keep a file that
  // belongs to another context (it isn't one of this worktree's tabs).
  it("setActiveWorktree on the same worktree drops a foreign activeFilePath", () => {
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeSessionId: "s-1",
      activeFilePath: "rust/other-context.rs",
      openFileTabsByWorktree: { [W1]: ["/a.ts", "/b.ts"] },
      activeFileTabIdxByWorktree: { [W1]: 1 },
    });
    useWorkspaceStore.getState().setActiveWorktree("p-1", W1, []);
    expect(useWorkspaceStore.getState().activeFilePath).toBe("/b.ts");

    // An own tab stays put (true idempotency).
    useWorkspaceStore.setState({ activeFilePath: "/a.ts" });
    useWorkspaceStore.getState().setActiveWorktree("p-1", W1, []);
    expect(useWorkspaceStore.getState().activeFilePath).toBe("/a.ts");
  });

  // Bug 2 + L5: a jump carries its column range, and re-jumping to the SAME
  // path+line is still a distinct jump (fresh `seq`) so the pane re-scrolls.
  it("pushJump carries column/endColumn and a fresh seq per jump", () => {
    const jump = () =>
      useWorkspaceStore.getState().pushJump({
        worktreeId: W1,
        path: "/b.ts",
        line: 12,
        matchText: null,
        column: 8,
        endColumn: 17,
        source: "references",
      });
    jump();
    const first = useWorkspaceStore.getState().pendingLineTarget!;
    expect(first).toMatchObject({ path: "/b.ts", line: 12, column: 8, endColumn: 17 });
    jump();
    const second = useWorkspaceStore.getState().pendingLineTarget!;
    expect(second.seq).toBeGreaterThan(first.seq!);
  });

  // 2.T1 Unit — useStore.ts pushJump branch ordering and coalesce
  it("2.T1 — pushJump pushes to backStack on source switch; coalesce replaces in place; coalesce with open tab still peeks in place", () => {
    const store = useWorkspaceStore.getState();

    // 1. Initial pushJump from search
    store.pushJump({
      worktreeId: W1,
      path: "/search-result.ts",
      line: 10,
      matchText: "foo",
      source: "search",
    });
    expect(useWorkspaceStore.getState().peekFile).toMatchObject({
      worktreeId: W1,
      path: "/search-result.ts",
      line: 10,
      matchText: "foo",
      source: "search",
    });
    // Recorded prior committed state (/a.ts)
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(1);
    expect(useWorkspaceStore.getState().backStack[W1]![0]).toMatchObject({
      kind: "committed",
      worktreeId: W1,
      path: "/a.ts",
      line: null,
    });

    // 2. Coalesce with matching source: replaces in place with no stack push
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/search-result-2.ts",
      line: 30,
      matchText: null,
      source: "search",
      coalesce: true,
    });
    expect(useWorkspaceStore.getState().peekFile?.path).toBe("/search-result-2.ts");
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(1);

    // 3. Coalesce where next.path IS already in openFileTabsByWorktree:
    // /b.ts is already in openFileTabsByWorktree, but coalesce must win and replace peekFile in place
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/b.ts",
      line: 5,
      matchText: null,
      source: "search",
      coalesce: true,
    });
    expect(useWorkspaceStore.getState().peekFile?.path).toBe("/b.ts");
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(1);
    // Tab selection not touched
    expect(useWorkspaceStore.getState().activeFileTabIdxByWorktree[W1]).toBe(0);

    // 4. Push definition jump: pushes current peek (/b.ts) onto backStack and commits definition jump to permanent tab
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/def-target.ts",
      line: 25,
      matchText: null,
      source: "definition",
    });
    expect(useWorkspaceStore.getState().openFileTabsByWorktree[W1]).toContain("/def-target.ts");
    expect(useWorkspaceStore.getState().activeFilePath).toBe("/def-target.ts");
    expect(useWorkspaceStore.getState().activeFileTabIdxByWorktree[W1]).toBe(2);
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(2);
    expect(useWorkspaceStore.getState().backStack[W1]![1]).toMatchObject({
      kind: "peek",
      value: {
        worktreeId: W1,
        path: "/b.ts",
        line: 5,
        matchText: null,
        source: "search",
      },
    });
  });

  // 2.T2 Unit — clearPeekFile({ ifSource: "search" })
  it("2.T2 — clearPeekFile({ifSource: 'search'}): no-ops when source is definition; clears when search", () => {
    // Seed definition peek via external override
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/def.ts",
      line: 1,
      matchText: null,
      source: "definition",
      external: { token: "tok-1", displayPath: "/def.ts" },
    });
    expect(useWorkspaceStore.getState().peekFile?.source).toBe("definition");

    // Attempt to clear with ifSource: "search" -> no-op
    useWorkspaceStore.getState().clearPeekFile({ ifSource: "search" });
    expect(useWorkspaceStore.getState().peekFile?.path).toBe("/def.ts");

    // Change peek to search
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/search.ts",
      line: 2,
      matchText: null,
      source: "search",
    });
    expect(useWorkspaceStore.getState().peekFile?.source).toBe("search");

    // Clear with ifSource: "search" -> clears
    useWorkspaceStore.getState().clearPeekFile({ ifSource: "search" });
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  // 5.T6 Regression — Phase 2's source-gated clearPeekFile with references-sourced peek
  it("5.T6 — clearPeekFile({ifSource: 'search'}): no-ops when source is references; clearPeekFile({ifSource: 'references'}) clears it", () => {
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/refs.ts",
      line: 42,
      matchText: null,
      source: "references",
      external: { token: "tok-2", displayPath: "/refs.ts" },
    });
    expect(useWorkspaceStore.getState().peekFile?.source).toBe("references");

    // Attempt to clear with ifSource: "search" -> no-op
    useWorkspaceStore.getState().clearPeekFile({ ifSource: "search" });
    expect(useWorkspaceStore.getState().peekFile?.path).toBe("/refs.ts");

    // Attempt to clear with ifSource: "definition" -> no-op
    useWorkspaceStore.getState().clearPeekFile({ ifSource: "definition" });
    expect(useWorkspaceStore.getState().peekFile?.path).toBe("/refs.ts");

    // Clear with ifSource: "references" -> clears
    useWorkspaceStore.getState().clearPeekFile({ ifSource: "references" });
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
  });

  // 2.T4 Integration — back/forward navigation
  it("2.T4 — back/forward restores peek or committed state without inflating history; restores tab index", () => {
    const store = useWorkspaceStore.getState();

    // (a) jump A (search) -> jump B (definition)
    store.pushJump({
      worktreeId: W1,
      path: "/jump-a.ts",
      line: 10,
      matchText: "matchA",
      source: "search",
    });
    store.pushJump({
      worktreeId: W1,
      path: "/jump-b.ts",
      line: 20,
      matchText: null,
      source: "definition",
    });
    // backStack has 2 entries: committed /a.ts, then peek /jump-a.ts
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(2);
    expect(useWorkspaceStore.getState().forwardStack[W1] ?? []).toHaveLength(0);

    // navigateBack restores A into peek slot and pushes B onto forwardStack
    useWorkspaceStore.getState().navigateBack(W1);
    expect(useWorkspaceStore.getState().peekFile).toMatchObject({
      worktreeId: W1,
      path: "/jump-a.ts",
      line: 10,
      matchText: "matchA",
      source: "search",
    });
    // backStack length must NOT be inflated (must now be 1, having popped jump-a)
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(1);
    expect(useWorkspaceStore.getState().forwardStack[W1]).toHaveLength(1);
    expect(useWorkspaceStore.getState().forwardStack[W1]![0]).toMatchObject({
      kind: "committed",
      worktreeId: W1,
      path: "/jump-b.ts",
      line: 20,
    });

    // navigateForward restores B
    useWorkspaceStore.getState().navigateForward(W1);
    expect(useWorkspaceStore.getState().activeFilePath).toBe("/jump-b.ts");
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(2);
    expect(useWorkspaceStore.getState().forwardStack[W1]).toHaveLength(0);

    // (b) tree click (committed, no peek) followed by search jump, then navigateBack
    // Reset state with 2 open tabs
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeFilePath: "/a.ts",
      openFileTabsByWorktree: { [W1]: ["/a.ts", "/b.ts"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
      peekFile: null,
      backStack: {},
      forwardStack: {},
    });

    // Tree click to /b.ts (committed)
    useWorkspaceStore.getState().setActiveFile("/b.ts");
    expect(useWorkspaceStore.getState().activeFilePath).toBe("/b.ts");
    expect(useWorkspaceStore.getState().activeFileTabIdxByWorktree[W1]).toBe(1);
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(1); // recorded /a.ts

    // Jump to search result /search.ts
    useWorkspaceStore.getState().pushJump({
      worktreeId: W1,
      path: "/search.ts",
      line: 5,
      matchText: null,
      source: "search",
    });
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(2); // recorded /b.ts

    // navigateBack restores /b.ts via setActiveFile({ skipHistory: true })
    useWorkspaceStore.getState().navigateBack(W1);
    expect(useWorkspaceStore.getState().peekFile).toBeNull();
    expect(useWorkspaceStore.getState().activeFilePath).toBe("/b.ts");
    // activeFileTabIdxByWorktree correctly points at tab 1 (/b.ts)
    expect(useWorkspaceStore.getState().activeFileTabIdxByWorktree[W1]).toBe(1);
    // backStack length popped to 1 without re-recording
    expect(useWorkspaceStore.getState().backStack[W1]).toHaveLength(1);
  });
});

// Review Fix C: setActiveFile/setActiveFilePathAtLine (tree clicks, search/
// quick-open jumps) must report to the daemon's durable open-file set, mirroring
// openFileTabNew/closeFileTab. Without this, the next `openFiles:changed` WS
// echo REPLACES the local tab list and silently deletes tabs the daemon never
// learned about.
describe("useWorkspaceStore - durable open-file sync (review Fix C)", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeProjectId: null,
      activeWorktreeId: null,
      activeDirectContextId: null,
      activeFilePath: null,
      openFileTabsByWorktree: {},
      activeFileTabIdxByWorktree: {},
      lastFileByWorktree: {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("setActiveFile reports a newly-opened tab to the daemon's durable open-file set", () => {
    const openSpy = vi.spyOn(api, "openFileDurable").mockResolvedValue({ paths: ["/src/foo.ts"] });
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().setActiveFile("/src/foo.ts");

    expect(openSpy).toHaveBeenCalledWith(W1, "/src/foo.ts", "worktree");
  });

  it("a tab opened via setActiveFile survives an openFiles:changed echo that doesn't close it", () => {
    vi.spyOn(api, "openFileDurable").mockResolvedValue({ paths: ["/src/foo.ts"] });
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().setActiveFile("/src/foo.ts");
    expect(useWorkspaceStore.getState().openFileTabsByWorktree[W1]).toEqual(["/src/foo.ts"]);

    // Simulate the daemon's openFiles:changed echo for the worktree scope. The
    // daemon's durable list now INCLUDES the path (because setActiveFile
    // reported it above), so this replace must NOT wipe the local tab.
    useWorkspaceStore.setState((s) => ({
      openFileTabsByWorktree: { ...s.openFileTabsByWorktree, [W1]: ["/src/foo.ts"] },
    }));

    expect(useWorkspaceStore.getState().openFileTabsByWorktree[W1]).toEqual(["/src/foo.ts"]);
  });

  it("setActiveFile(null) closes the active tab and reports the close to the daemon", async () => {
    const closeSpy = vi.spyOn(api, "closeFileDurable").mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().setActiveFile("/src/foo.ts");
    useWorkspaceStore.getState().setActiveFile(null);
    // The close is queued behind the in-flight open (ordered durable calls).
    await new Promise((r) => setTimeout(r, 0));

    expect(closeSpy).toHaveBeenCalledWith(W1, "/src/foo.ts", "worktree");
  });

  it("setActiveFilePathAtLine reports a newly-added tab (search/quick-open jump) to the daemon", () => {
    const openSpy = vi.spyOn(api, "openFileDurable").mockResolvedValue({ paths: ["/src/bar.ts"] });
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().setActiveFilePathAtLine(W1, "/src/bar.ts", 12, "bar");

    expect(openSpy).toHaveBeenCalledWith(W1, "/src/bar.ts", "worktree");
  });
  it("setActiveFile replacing the active tab sends the old path as `replaces` (2.T1)", () => {
    const openSpy = vi.spyOn(api, "openFileDurable").mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      openFileTabsByWorktree: { [W1]: ["/a", "/b"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
    });
    useWorkspaceStore.getState().setActiveFile("/c");

    expect(openSpy).toHaveBeenCalledWith(W1, "/c", "worktree", "/a");
    expect(useWorkspaceStore.getState().openFileTabsByWorktree[W1]).toEqual(["/c", "/b"]);
  });

  it("setActiveFile append (no active tab) calls openFileDurable with exactly 3 args (2.T2)", () => {
    const openSpy = vi.spyOn(api, "openFileDurable").mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().setActiveFile("/x");
    expect(openSpy.mock.calls[0]).toHaveLength(3);
  });

  it("closeAllFileTabs clears tabs/active/peek and sends one close-all (2.T3)", () => {
    const allSpy = vi.spyOn(api, "closeAllFilesDurable").mockResolvedValue({ paths: [] });
    const closeSpy = vi.spyOn(api, "closeFileDurable").mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      activeFilePath: "/a",
      openFileTabsByWorktree: { [W1]: ["/a", "/b"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
      peekFile: { worktreeId: W1, path: "/p" } as never,
      pendingLineTarget: { worktreeId: W1, path: "/a" } as never,
    });
    useWorkspaceStore.getState().closeAllFileTabs(W1, "worktree");

    const st = useWorkspaceStore.getState();
    expect(st.openFileTabsByWorktree[W1]).toEqual([]);
    expect(st.activeFileTabIdxByWorktree[W1]).toBe(-1);
    expect(st.activeFilePath).toBeNull();
    expect(st.peekFile).toBeNull();
    expect(st.pendingLineTarget).toBeNull();
    expect(allSpy).toHaveBeenCalledTimes(1);
    expect(allSpy).toHaveBeenCalledWith(W1, "worktree");
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("closeAllFileTabs leaves another worktree's peek alone (2.T3)", () => {
    vi.spyOn(api, "closeAllFilesDurable").mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      openFileTabsByWorktree: { [W1]: ["/a", "/b"] },
      peekFile: { worktreeId: "wt-other", path: "/p" } as never,
    });
    useWorkspaceStore.getState().closeAllFileTabs(W1, "worktree");
    expect(useWorkspaceStore.getState().peekFile).not.toBeNull();
  });

  it("durable calls reach the daemon in issue order even when the first is slow (2.T3b)", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      releaseFirst = r;
    });
    vi.spyOn(api, "openFileDurable").mockImplementation(async (_id, path, _scope, replaces) => {
      order.push(`${path}<-${replaces}`);
      if (path === "/c") await firstDone;
      return { paths: [] };
    });
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      openFileTabsByWorktree: { [W1]: ["/a", "/b"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
    });
    useWorkspaceStore.getState().setActiveFile("/c");
    useWorkspaceStore.getState().setActiveFile("/d");
    await Promise.resolve();
    expect(order).toEqual(["/c<-/a"]); // second is held behind the slow first
    releaseFirst();
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(["/c<-/a", "/d<-/c"]);
  });

  it("a failed durable call does not block later calls on the same key (2.T3d)", async () => {
    const openSpy = vi
      .spyOn(api, "openFileDurable")
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ paths: [] });
    const allSpy = vi.spyOn(api, "closeAllFilesDurable").mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      openFileTabsByWorktree: { [W1]: ["/a", "/b"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
    });
    useWorkspaceStore.getState().setActiveFile("/c");
    useWorkspaceStore.getState().setActiveFile("/d");
    useWorkspaceStore.getState().closeAllFileTabs(W1, "worktree");
    await new Promise((r) => setTimeout(r, 0));
    expect(openSpy.mock.calls).toEqual([
      [W1, "/c", "worktree", "/a"],
      [W1, "/d", "worktree", "/c"],
    ]);
    expect(allSpy).toHaveBeenCalledTimes(1);
  });

  it("a synchronously-throwing durable call does not block later calls (2.T3e)", async () => {
    const openSpy = vi
      .spyOn(api, "openFileDurable")
      .mockImplementationOnce(() => {
        throw new Error("sync");
      })
      .mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({
      activeWorktreeId: W1,
      activeDirectContextId: null,
      openFileTabsByWorktree: { [W1]: ["/a", "/b"] },
      activeFileTabIdxByWorktree: { [W1]: 0 },
    });
    useWorkspaceStore.getState().setActiveFile("/c");
    useWorkspaceStore.getState().setActiveFile("/d");
    await new Promise((r) => setTimeout(r, 0));
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(openSpy.mock.calls[1]).toEqual([W1, "/d", "worktree", "/c"]);
  });

  it("pushJump permanent-tab commit reports the open; an already-open tab does not (2.T3c)", () => {
    const openSpy = vi.spyOn(api, "openFileDurable").mockResolvedValue({ paths: [] });
    useWorkspaceStore.setState({ activeWorktreeId: W1, activeDirectContextId: null });
    useWorkspaceStore.getState().pushJump({ worktreeId: W1, path: "/j.ts", line: 3, matchText: null, source: "definition" });
    expect(openSpy).toHaveBeenCalledWith(W1, "/j.ts", "worktree");
    openSpy.mockClear();
    useWorkspaceStore.getState().pushJump({ worktreeId: W1, path: "/j.ts", line: 9, matchText: null, source: "definition" });
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe("useWorkspaceStore - openFileTabNew opts (clickable links)", () => {
  describe("Phase 3: openFileTabNew / setActiveFilePathAtLine opts", () => {
    it("3.T1 — openFileTabNew(wt, p) without opts still infers scope and sets activeFilePath", () => {
      useWorkspaceStore.setState({ activeWorktreeId: W1 });
      useWorkspaceStore.getState().openFileTabNew(W1, "src/main.rs");
      const state = useWorkspaceStore.getState();
      expect(state.activeFilePath).toBe("src/main.rs");
      expect(state.openFileTabsByWorktree[W1]).toContain("src/main.rs");
    });

    it("3.T1 — openFileTabNew(wt, p, {activate:false}) leaves activeFilePath/pendingLineTarget untouched but appends to openFileTabsByWorktree[wt]", () => {
      useWorkspaceStore.setState({
        activeWorktreeId: W1,
        activeFilePath: "src/main.rs",
        pendingLineTarget: null,
      });
      useWorkspaceStore.getState().openFileTabNew(W2, "src/other.rs", { activate: false });
      const state = useWorkspaceStore.getState();
      expect(state.activeFilePath).toBe("src/main.rs");
      expect(state.pendingLineTarget).toBeNull();
      expect(state.openFileTabsByWorktree[W2]).toEqual(["src/other.rs"]);
      expect(state.activeFileTabIdxByWorktree[W2]).toBe(0);
      expect(state.lastFileByWorktree[W2]).toBe("src/other.rs");
    });

    it("3.T1 — explicit {scope:'worktree'} on a non-active worktree calls openFileDurable(wt, p, 'worktree')", () => {
      useWorkspaceStore.setState({ activeWorktreeId: W1 });
      const spy = vi.spyOn(api, "openFileDurable").mockResolvedValue({ paths: ["src/lib.rs"] });
      useWorkspaceStore.getState().openFileTabNew(W2, "src/lib.rs", { scope: "worktree", activate: false });
      expect(spy).toHaveBeenCalledWith(W2, "src/lib.rs", "worktree");
      spy.mockRestore();
    });
  });
});

describe("lastContentOpen", () => {
  const openers: [string, () => void][] = [
    ["setToolPanelTab", () => useWorkspaceStore.getState().setToolPanelTab("files")],
    ["setActiveFile", () => useWorkspaceStore.getState().setActiveFile("a.ts")],
    ["openFileTabNew", () => useWorkspaceStore.getState().openFileTabNew("wt-1", "a.ts")],
    ["setActiveFilePathAtLine", () => useWorkspaceStore.getState().setActiveFilePathAtLine("wt-1", "a.ts", 3)],
    ["setActiveFileTabIdx", () => useWorkspaceStore.getState().setActiveFileTabIdx("wt-1", 0)],
    ["pushJump", () => useWorkspaceStore.getState().pushJump({ worktreeId: "wt-1", path: "a.ts", line: 3, matchText: null, source: "search" })],
    ["revealReferences", () => useWorkspaceStore.getState().revealReferences("wt-1", {} as never)],
    ["openBrowserUrl", () => useWorkspaceStore.getState().openBrowserUrl("https://example.com", "wt-1")],
    [
      "navigateBack",
      () => {
        useWorkspaceStore.setState({ backStack: { "wt-1": [{ kind: "peek", value: {} as never }] } });
        useWorkspaceStore.getState().navigateBack("wt-1");
      },
    ],
    [
      "navigateForward",
      () => {
        useWorkspaceStore.setState({ forwardStack: { "wt-1": [{ kind: "peek", value: {} as never }] } });
        useWorkspaceStore.getState().navigateForward("wt-1");
      },
    ],
  ];

  it.each(openers)("%s says which context it opened in", (_name, open) => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-1",
      openFileTabsByWorktree: { "wt-1": ["a.ts"] },
      lastContentOpen: null,
    });
    open();
    expect(useWorkspaceStore.getState().lastContentOpen?.contextId).toBe("wt-1");
  });
});
