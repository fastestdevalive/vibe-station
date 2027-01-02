import { addTab, baseKey, fileTab } from "@/lib/baseLayout";
import { mapKeyForBase, useMapViewStore } from "@/store/mapViewStore";
import { _bindBaseLayoutApi, _resetBaseLayouts, _watchBase, getFocusedTab, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DemoEnvProvider } from "@/context/DemoEnv";
import { createElement } from "react";
import { render, screen, waitFor, fireEvent, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ReactNode } from "react";
import type { DragEndEvent } from "@dnd-kit/core";
import type { ApiInstance } from "@/api";
import type { Worktree } from "@/api/types";
import { createMockApi, type MockApi } from "@/api/mock";
import { LeftSidebar } from "./LeftSidebar";
import { useWorkspaceStore } from "@/hooks/useStore";
import { usePaneFlash } from "@/lib/paneFlash";
import { useServerStore } from "@/hooks/useServerStore";
import { useServerSync, __resetForDemo } from "@/hooks/useServerSync";
import { useGlobalDraftStore } from "@/store/globalDraftStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { dismissToast, getToast } from "@/lib/toast";
import { ensureDraftTextSync, readDraftText, setDraftText, subagentDraftScope } from "@/components/draftsync";
import { AppDndProvider } from "@/components/dnd/AppDndProvider";
import { findDropHandler, type DragSource } from "@/components/dnd/types";

/**
 * The app's drag context lives in `AppDndProvider`; the click-guard tests capture its `onDragStart`/`onDragEnd`.
 * Reorder tests read the sidebar's lists from the DOM and hand a drop to the registered handler (`dndPairs`).
 */
let capturedOnDragStart: ((e: unknown) => void) | null = null;
let capturedOnDragEnd: ((e: unknown) => void) | null = null;
vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...actual,
    DndContext: (props: Parameters<typeof actual.DndContext>[0]) => {
      capturedOnDragStart = (props.onDragStart as ((e: unknown) => void) | undefined) ?? null;
      capturedOnDragEnd = (props.onDragEnd as ((e: unknown) => void) | undefined) ?? null;
      return createElement(actual.DndContext, props);
    },
  };
});

const DRAG_START = { active: { id: "x", data: { current: {} } }, activatorEvent: {} };

function sourceId(s: DragSource): string {
  if (s.kind === "session") return s.sessionId;
  if (s.kind === "worktree") return s.worktreeId;
  if (s.kind === "project") return s.projectId;
  return "";
}

function dndPairs() {
  const lists = new Map<string, DragSource[]>();
  for (const el of document.querySelectorAll<HTMLElement>('[data-sb-list^="sb:"]')) {
    const list = el.dataset.sbList!;
    lists.set(list, [...(lists.get(list) ?? []), JSON.parse(el.dataset.sbSource!) as DragSource]);
  }
  return [...lists.values()].map((sources) => {
    const items = sources.map(sourceId);
    return {
      items,
      onDragEnd: ({ active, over }: DragEndEvent) => {
        const from = items.indexOf(String(active.id));
        const to = items.indexOf(String(over!.id));
        const source = sources[from]!;
        const target = { kind: "row" as const, row: sources[to]!, zone: to < from ? ("before" as const) : ("after" as const) };
        findDropHandler(source, target)?.onDrop(source, target, { shift: false, alt: false });
      },
    };
  });
}

/** The wallpaper row reads the daemon catalog; sidebar tests don't mock the
 *  daemon, so pin the shared hook to its pre-load state (the row then renders
 *  the bare "Default" value, exactly as it does on a slow first paint). */
vi.mock("@/components/background/useWallpaperCatalog", () => ({
  useWallpaperCatalog: () => ({ status: "loading", wallpapers: [], ids: [] }),
}));

/** In production `useServerSync` is mounted by `Workspace`. Tests render
 *  LeftSidebar in isolation, so this harness wires the same hook above it so
 *  WS events emitted via `api.__test.emit` flow into the central store. */
function Harness({ api, children }: { api: ApiInstance; children: ReactNode }) {
  useServerSync(api);
  return <>{children}</>;
}

describe("LeftSidebar", () => {
  const api = createMockApi();

  beforeEach(() => {
    capturedOnDragStart = null;
    capturedOnDragEnd = null;
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeProjectId: "proj-a",
      activeWorktreeId: "wt-1",
      activeSessionId: "sess-main",
      sessionStates: {},
      lastSessionByWorktree: {},
      diffScopeByWorktree: {},
      // Keep all worktrees visible by default; these tests assert on worktree
      // rows regardless of the "hide done" product default (now true).
      hideInactiveWorktrees: false,
      recentHidden: true,
    });
    // Reset central server store between tests. Harness (via useServerSync)
    // will refill it from the mock api on mount.
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
  });

  it("renders projects from mock api", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByText("Proj A")).toBeInTheDocument();
    });
  });

  it("clicking project folder icon toggles worktrees (expand control)", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByRole("link", { name: /Open worktree wt-1/i });
    await user.click(screen.getByRole("button", { name: /(Expand|Collapse) project Proj A/i }));
    expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();
    await user.click(screen.getByRole("button", { name: /(Expand|Collapse) project Proj A/i }));
    await screen.findByRole("link", { name: /Open worktree wt-1/i });
  });

  it("collapsed rail — project tile opens a flyout listing its worktrees", async () => {
    // Indentation can't work in the icon rail, so each project is one tile and
    // its worktrees/agents live in a flyout opened by clicking the tile.
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} collapsed />
        </Harness>
      </MemoryRouter>,
    );
    const tile = await screen.findByRole("button", { name: /Proj A — agents and worktrees/i });
    expect(screen.queryByRole("menuitem")).toBeNull();
    await user.click(tile);
    expect((await screen.findAllByRole("menuitem")).length).toBeGreaterThan(0);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  it("clicking worktree sets active worktree", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByRole("link", { name: /Open worktree wt-2/i });
    await user.click(screen.getByRole("link", { name: /Open worktree wt-2/i }));
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-2");
  });

  it("ctrl/meta/middle-clicking a worktree does NOT change the active worktree (new-tab open)", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    const link = await screen.findByRole("link", { name: /Open worktree wt-2/i });
    // Active worktree starts at wt-1 (set in beforeEach).
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");

    // Each modified click should let the browser open a new tab without
    // mutating the current tab's active worktree.
    fireEvent.click(link, { ctrlKey: true });
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");

    fireEvent.click(link, { metaKey: true });
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");

    fireEvent.click(link, { button: 1 });
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
  });

  // Regression: dragging a non-active worktree to reorder it ALSO selected it.
  //
  // The sortable rows are React Router <Link>s, i.e. real <a href> elements.
  // When a drag ends with the pointer still inside the dragged row's bounds,
  // the browser dispatches a trailing `click` on that anchor — and dnd-kit's
  // PointerSensor kills it only with `stopPropagation()` at DOCUMENT capture.
  // That stops React (and therefore any row onClick guard) from ever seeing
  // it, but leaves the anchor's DEFAULT ACTION intact, so the browser
  // navigated to the dragged row's URL. Reproducing that requires replaying
  // dnd-kit's suppressor too — a bare `fireEvent.click` would let the click
  // reach React and be handled there, which is exactly the blind spot the
  // previous fix had.
  it("dragging a non-active worktree to reorder it does not also select it", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <AppDndProvider><LeftSidebar api={api} /></AppDndProvider>
        </Harness>
      </MemoryRouter>,
    );
    const link = await screen.findByRole("link", { name: /Open worktree wt-2/i });
    // Active worktree starts at wt-1 (set in beforeEach); wt-2 is the one we drag.
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
    expect(capturedOnDragStart).toBeTypeOf("function");
    expect(capturedOnDragEnd).toBeTypeOf("function");

    // Stand-in for dnd-kit's PointerSensor click suppression.
    const dndSuppressor = (e: Event) => e.stopPropagation();
    document.addEventListener("click", dndSuppressor, true);
    try {
      act(() => {
        capturedOnDragStart!(DRAG_START);
        capturedOnDragEnd!({
          active: { id: "wt-2" },
          over: { id: "wt-1" },
        } as unknown as DragEndEvent);
      });
      const trailingClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      link.dispatchEvent(trailingClick);

      // The anchor's default navigation — the thing that actually selected the
      // dragged worktree — must be cancelled.
      expect(trailingClick.defaultPrevented).toBe(true);
    } finally {
      document.removeEventListener("click", dndSuppressor, true);
    }

    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
  });

  // Regression: the previous fix used a "drag occurred" boolean consumed by the
  // row's onClick. Because that onClick never runs (see above), the flag was
  // never reset and swallowed the NEXT genuine click on any row.
  it("a click after a drag whose trailing click never arrived still selects", async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      render(
        <MemoryRouter>
          <Harness api={api}>
            <AppDndProvider><LeftSidebar api={api} /></AppDndProvider>
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-2/i });
      act(() => {
        capturedOnDragStart!(DRAG_START);
        capturedOnDragEnd!({
          active: { id: "wt-2" },
          over: { id: "wt-2" },
        } as unknown as DragEndEvent);
      });
      // No trailing click reaches the app (dnd-kit ate it / the pointer landed
      // on a neighbour). Later the user deliberately clicks a row.
      now += 2_000;
      fireEvent.click(link);

      expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-2");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("a plain click (no preceding drag) still selects the worktree", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    const link = await screen.findByRole("link", { name: /Open worktree wt-2/i });
    fireEvent.click(link);
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-2");
  });

  it("worktree row exposes overflow menu control", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByRole("link", { name: /Open worktree wt-1/i });
    const menus = screen.getAllByRole("button", { name: /Worktree actions for/i });
    expect(menus[0]?.className).toContain("wt-menu-trigger");
  });

  describe("touch: long-press opens the row menu", () => {
    const realMatchMedia = window.matchMedia;
    function setTouch(on: boolean) {
      window.matchMedia = ((q: string) => ({
        matches: on && q.includes("any-pointer: coarse"),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        onchange: null,
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;
    }
    afterEach(() => {
      window.matchMedia = realMatchMedia;
      vi.useRealTimers();
    });

    async function mount() {
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-2/i });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return link;
    }
    const touch = { pointerType: "touch", isPrimary: true, clientX: 10, clientY: 10 } as const;

    it("marks the sidebar touch (CSS hides the dots) and a held press opens the worktree menu, swallowing the follow-up click", async () => {
      setTouch(true);
      const link = await mount();
      expect(document.querySelector(".left-sidebar")).toHaveClass("left-sidebar--touch");
      fireEvent.pointerDown(link, touch);
      act(() => { vi.advanceTimersByTime(550); });
      expect(screen.getByRole("menuitem", { name: /pin to top/i })).toBeInTheDocument();
      fireEvent.pointerUp(link, touch);
      fireEvent.click(link);
      // The trailing click must not navigate away from the active worktree.
      expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
    });

    it("a normal tap still navigates and opens no menu", async () => {
      setTouch(true);
      const link = await mount();
      fireEvent.pointerDown(link, touch);
      fireEvent.pointerUp(link, touch);
      fireEvent.click(link);
      act(() => { vi.advanceTimersByTime(600); });
      expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-2");
      expect(screen.queryByRole("menuitem", { name: /pin to top/i })).toBeNull();
    });

    it("moving the finger cancels the long-press", async () => {
      setTouch(true);
      const link = await mount();
      fireEvent.pointerDown(link, touch);
      fireEvent.pointerMove(link, { ...touch, clientY: 40 });
      act(() => { vi.advanceTimersByTime(600); });
      expect(screen.queryByRole("menuitem", { name: /pin to top/i })).toBeNull();
    });

    it("hover-capable devices keep the dots and ignore a held pointer", async () => {
      setTouch(false);
      const link = await mount();
      expect(document.querySelector(".left-sidebar")).not.toHaveClass("left-sidebar--touch");
      fireEvent.pointerDown(link, { pointerType: "mouse", isPrimary: true });
      act(() => { vi.advanceTimersByTime(600); });
      expect(screen.queryByRole("menuitem", { name: /pin to top/i })).toBeNull();
    });
  });

  it("collapsed rail shows one tile per project and no worktree overflow menus", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} collapsed />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: /Proj A — agents and worktrees/i });
    expect(screen.queryAllByRole("button", { name: /Worktree actions for/i })).toHaveLength(0);
  });

  it("session:created with snapshot appends session and updates rolled-up status dot", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByRole("link", { name: /Open worktree wt-1/i });
    api.__test.emit({
      type: "session:created",
      sessionId: "sess-extra",
      worktreeId: "wt-1",
      projectId: "proj-1",
      sessionType: "agent",
      mode: "mode-1",
      snapshot: {
        id: "sess-extra",
        worktreeId: "wt-1",
      projectId: "proj-1",
        modeId: "mode-1",
        type: "agent",
        name: "extra",
        isMain: false,
        state: "not_started",
        lifecycleState: "not_started",
        tmuxName: "tm-x",
        createdAt: new Date().toISOString(),
      },
    });
    await waitFor(() => {
      expect(screen.getAllByLabelText(/status:/i).length).toBeGreaterThan(0);
    });
  });

  // ─── Worktree row time (ui-polish 4.T7) ────────────────────────────────
  it("4.T7 — a worktree row shows the newest session's activity as a relative time (with a 'Last activity' tooltip), not the worktree id", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
    const row = link.closest(".tree-row--worktree") as HTMLElement;
    await waitFor(() => {
      const store = useServerStore.getState();
      expect(store.sessions.some((x) => x.worktreeId === "wt-1")).toBe(true);
    });

    const twoMinAgo = new Date(Date.now() - 150_000).toISOString(); // 2.5 min: floors to "2m" even if the shared tick lags a moment
    act(() => {
      const st = useServerStore.getState();
      for (const sess of st.sessions.filter((x) => x.worktreeId === "wt-1")) {
        st.applySessionUpdated(sess.id, { lastActivityAt: twoMinAgo });
      }
    });

    await waitFor(() => {
      const time = row.querySelector("time.wt-row__time") as HTMLElement;
      expect(time).not.toBeNull();
      expect(time.textContent).toBe("2m");
      expect(time.getAttribute("title")).toMatch(/^Last activity /);
    });
    expect(row.querySelector(".wt-row__id")).toBeNull();
  });

  // ─── Session rows: own relative time + hover-only dots ─────────────────
  describe("session row time + hover-only menu", () => {
    const twoMinAgo = () => new Date(Date.now() - 150_000).toISOString();

    it("a direct-agent row shows ITS OWN lastActivityAt as relative time, before the menu trigger", async () => {
      const localApi = createMockApi();
      const sess = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "direct-agent-1",
      });
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("button", { name: /Collapse direct agents/i });
      const link = await screen.findByRole("link", { name: /Open direct session direct-agent-1/i });
      const row = link.closest(".tree-row--direct-session") as HTMLElement;
      act(() => {
        useServerStore.getState().applySessionUpdated(sess.id, { lastActivityAt: twoMinAgo() });
      });
      await waitFor(() => {
        const time = row.querySelector("time.wt-row__time") as HTMLElement;
        expect(time?.textContent).toBe("2m");
        const trigger = row.querySelector("[data-sess-menu-trigger]") as HTMLElement;
        expect(trigger).not.toBeNull();
        // Time precedes the trigger in the same trail; trigger is the hover-revealed one.
        expect(time.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(trigger.className).toContain("wt-menu-trigger");
      });
    });

    it("a pinned direct-agent row shows the time too", async () => {
      const localApi = createMockApi();
      const sess = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "pinned-direct",
      });
      await localApi.pinSession(sess.id, true);
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const region = await screen.findByRole("region", { name: /^pinned$/i });
      act(() => {
        useServerStore.getState().applySessionUpdated(sess.id, { lastActivityAt: twoMinAgo() });
      });
      await waitFor(() => {
        expect(region.querySelector(".pinned-row time.wt-row__time")?.textContent).toBe("2m");
      });
    });

    it("an agent row nested under a worktree shows the time", async () => {
      render(
        <MemoryRouter initialEntries={["/worktree/wt-1"]}>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      act(() => {
        api.__test.emit({
          type: "session:created",
          sessionId: "sess-nested",
          worktreeId: "wt-1",
          projectId: "proj-1",
          sessionType: "agent",
          mode: "mode-1",
          snapshot: {
            id: "sess-nested",
            worktreeId: "wt-1",
            projectId: "proj-1",
            modeId: "mode-1",
            type: "agent",
            name: "nested-agent",
            isMain: false,
            state: "not_started",
            lifecycleState: "not_started",
            tmuxName: "tm-n",
            createdAt: new Date().toISOString(),
            lastActivityAt: twoMinAgo(),
          },
        });
      });
      const link = await screen.findByRole("link", { name: /Open session nested-agent/i });
      const row = link.closest(".tree-row--worktree-session") as HTMLElement;
      await waitFor(() => {
        expect(row.querySelector("time.wt-row__time")?.textContent).toBe("2m");
        expect(row.querySelector("[data-sess-menu-trigger]")).not.toBeNull();
      });
    });
  });

  it("row-action width is the time slot's min width (one token); no time offset/gap token remains", () => {
    const css = readFileSync(resolve(__dirname, "../../styles/workspace.css"), "utf8");
    expect(css).toMatch(/--row-action-w:\s*28px/);
    expect(css).toMatch(/\.tree-row__action\s*\{[^}]*width:\s*var\(--row-action-w\)/);
    expect(css).toMatch(/\.wt-row__time\s*\{[^}]*min-width:\s*var\(--row-action-w\)/);
    expect(css).not.toMatch(/--row-action-gap/);
    expect(css).not.toMatch(/padding-right:\s*calc\(var\(--row-action-w\)/);
    expect(css).not.toMatch(/margin-right:\s*24px/);
  });

  it("on hover/focus/open-menu the time is hidden while the trigger is shown (dots replace the time)", () => {
    const css = readFileSync(resolve(__dirname, "../../styles/workspace.css"), "utf8");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1] ?? "", body: m[2] ?? "" }));
    const hides = rules.find((r) => /\.wt-row__time\s*$/.test(r.sel.trim()) && /:hover/.test(r.sel) && /opacity:\s*0/.test(r.body));
    expect(hides).toBeTruthy();
    expect(hides!.sel).toMatch(/:focus-within/);
    expect(hides!.sel).toMatch(/aria-expanded="true"/);
    const shows = rules.find((r) => /\.wt-menu-trigger/.test(r.sel) && /:hover/.test(r.sel) && /opacity:\s*1/.test(r.body));
    expect(shows).toBeTruthy();
    // The time keeps its layout box (no display:none / visibility:hidden).
    expect(hides!.body).not.toMatch(/display:\s*none|visibility/);
    // Touch: time never hidden by the hover rule (it is gated on :hover only).
    expect(css).not.toMatch(/(?<!:not\()\.left-sidebar--touch[^{]*\.wt-row__time/);
  });

  // ─── LOC indicator (poller-redesign Phase 5.4, 5.T2) ───────────────────
  describe("diffstat LOC indicator", () => {
    it("shows +N −N for state 'ok' seeded in useServerStore", async () => {
      useServerStore.setState({
        diffStats: { "wt-1": { insertions: 12, deletions: 4, state: "ok", rev: 1 } },
      });
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row--worktree")!;
      await waitFor(() => {
        expect(within(row as HTMLElement).getByText("+12")).toBeInTheDocument();
      });
      expect(within(row as HTMLElement).getByText("−4")).toBeInTheDocument();
    });

    it("renders '…' for state 'unknown'", async () => {
      useServerStore.setState({
        diffStats: { "wt-1": { insertions: 0, deletions: 0, state: "unknown", rev: 1 } },
      });
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row--worktree")!;
      await waitFor(() => {
        expect(within(row as HTMLElement).getByText("…")).toBeInTheDocument();
      });
    });

    it("renders '–' for state 'unavailable'", async () => {
      useServerStore.setState({
        diffStats: { "wt-1": { insertions: 0, deletions: 0, state: "unavailable", rev: 1 } },
      });
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row--worktree")!;
      await waitFor(() => {
        expect(within(row as HTMLElement).getByText("–")).toBeInTheDocument();
      });
    });

    it("renders warning icon for state 'broken'", async () => {
      useServerStore.setState({
        diffStats: {
          "wt-1": {
            insertions: 0,
            deletions: 0,
            state: "broken",
            rev: 1,
            hint: "git worktree repair",
          },
        },
      });
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row--worktree")!;
      await waitFor(() => {
        expect(within(row as HTMLElement).getByLabelText("git worktree repair")).toBeInTheDocument();
      });
    });

    it("collapsed sidebar rail hides the indicator alongside the row time", async () => {
      useServerStore.setState({
        diffStats: { "wt-1": { insertions: 7, deletions: 2, state: "ok", rev: 1 } },
      });
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} collapsed />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("button", { name: /Proj A — agents and worktrees/i });
      expect(screen.queryByText("+7")).not.toBeInTheDocument();
    });

    it("applyWorktreeDiffStat updates that worktree's badge", async () => {
      useServerStore.setState({
        diffStats: { "wt-1": { insertions: 1, deletions: 0, state: "ok", rev: 1 } },
      });
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row--worktree")! as HTMLElement;
      await waitFor(() => expect(within(row).getByText("+1")).toBeInTheDocument());
      act(() => {
        useServerStore
          .getState()
          .applyWorktreeDiffStat("wt-1", { insertions: 9, deletions: 3, state: "ok", rev: 2 });
      });
      await waitFor(() => expect(within(row).getByText("+9")).toBeInTheDocument());
      expect(within(row).getByText("−3")).toBeInTheDocument();
    });

    it("asserts no setInterval in LeftSidebar diffstat path", () => {
      const setIntervalSpy = vi.spyOn(window, "setInterval");
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      // Verify setInterval was not called for diffstat polling
      // (doctor poller or clock might use interval, but diffstat interval was deleted)
      expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 30_000);
      setIntervalSpy.mockRestore();
    });
  });

  // ─── Pinning ───────────────────────────────────────────────────────────
  describe("worktree pinning", () => {
    it("does not render the pinned section when no worktrees are pinned", async () => {
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      expect(screen.queryByRole("region", { name: /^pinned$/i })).toBeNull();
    });

    it("pin action in the ⋯ menu calls api.pinWorktree and the row appears in the pinned section", async () => {
      const localApi = createMockApi();
      // Ensure mock starts unpinned (each createMockApi has its own state).
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });

      // Open the menu for wt-1
      const wtRow = screen.getByRole("link", { name: /Open worktree wt-1/i }).closest(".tree-row")!;
      const trigger = wtRow.querySelector("[data-wt-menu-trigger]")! as HTMLElement;
      await user.click(trigger);

      const pinItem = await screen.findByRole("menuitem", { name: /pin to top/i });
      await user.click(pinItem);

      // The pinned section should appear; the mock api emits worktree:updated
      // synchronously so useServerSync will re-render in a microtask.
      await waitFor(() => {
        expect(screen.getByRole("region", { name: /^pinned$/i })).toBeInTheDocument();
      });
      // The pinned-row link is labelled differently to disambiguate.
      expect(screen.getByRole("link", { name: /Open pinned worktree wt-1/i })).toBeInTheDocument();
    });

    it("pinned section shows project name as subheader", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-1");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });
      // The mock seeds "Proj A" as the name for proj-a (the project that owns wt-1)
      const subheads = document.querySelectorAll(".pinned-row__subhead");
      expect(Array.from(subheads).some((s) => s.firstChild?.textContent === "Proj A")).toBe(true);
    });

    it("⋯ menu on a pinned row reads 'Unpin' and calls api.unpinWorktree", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-1");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });

      const pinnedLink = screen.getByRole("link", { name: /Open pinned worktree wt-1/i });
      const pinnedRow = pinnedLink.closest(".pinned-row")! as HTMLElement;
      const trigger = pinnedRow.querySelector("[data-wt-menu-trigger]")! as HTMLElement;
      expect(trigger).toBeTruthy();
      await user.click(trigger);

      const unpinItem = await screen.findByRole("menuitem", { name: /^unpin$/i });
      await user.click(unpinItem);

      await waitFor(() => {
        expect(screen.queryByRole("region", { name: /^pinned$/i })).toBeNull();
      });
    });

    it("pinned-row ⋯ button carries data-wt-menu-trigger", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-2");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });
      const pinnedRow = screen
        .getByRole("link", { name: /Open pinned worktree wt-2/i })
        .closest(".pinned-row")! as HTMLElement;
      const trigger = pinnedRow.querySelector("[data-wt-menu-trigger]");
      expect(trigger).not.toBeNull();
    });

    it("pinned section is hidden when collapsed=true even with pinned worktrees", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-1");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} collapsed />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("button", { name: /Proj A — agents and worktrees/i });
      expect(screen.queryByRole("region", { name: /^pinned$/i })).toBeNull();
    });

    it("pinned rows render in pinnedAt DESC order (newest first)", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-2"); // older
      await new Promise((r) => setTimeout(r, 5));
      await localApi.pinWorktree("wt-3"); // newer
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });
      const region = screen.getByRole("region", { name: /^pinned$/i });
      const labels = Array.from(region.querySelectorAll(".pinned-row__primary")).map(
        (n) => n.textContent,
      );
      // wt-3 is "wt-main" in the mock; wt-2 is "wt-2"
      expect(labels[0]).toBe("wt-main");
      expect(labels[1]).toBe("wt-2");
    });

    it("worktree:updated event from another tab updates the pinned section", async () => {
      const localApi = createMockApi();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      expect(screen.queryByRole("region", { name: /^pinned$/i })).toBeNull();

      // Simulate another tab pinning wt-1
      localApi.__test.emit({
        type: "worktree:updated",
        worktree: {
          id: "wt-1",
          projectId: "proj-a",
          branch: "wt-1",
          baseBranch: "main",
          baseSha: "abc123",
          createdAt: new Date().toISOString(),
          pinnedAt: new Date().toISOString(),
          hiddenAt: null,
          lspEnabled: false,
        },
      });

      await waitFor(() => {
        expect(screen.getByRole("region", { name: /^pinned$/i })).toBeInTheDocument();
      });
    });

    it("pinned direct sessions and pinned worktrees are combined and sorted by pinnedAt DESC", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-2");
      const sess = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "direct-agent-1",
      });
      await localApi.pinSession(sess.id, true);
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });
      const now = Date.now();
      act(() => {
        localApi.__test.emit({
          type: "session:updated",
          sessionId: sess.id,
          pinnedAt: new Date(now + 10000).toISOString(),
        });
        localApi.__test.emit({
          type: "worktree:updated",
          worktree: {
            id: "wt-2",
            projectId: "proj-a",
            branch: "wt-2",
            baseBranch: "main",
            baseSha: "def456",
            createdAt: new Date().toISOString(),
            pinnedAt: new Date(now - 10000).toISOString(),
            hiddenAt: null,
            lspEnabled: false,
          },
        });
      });
      const region = screen.getByRole("region", { name: /^pinned$/i });
      await waitFor(() => {
        const labels = Array.from(region.querySelectorAll(".pinned-row__primary")).map(
          (n) => n.textContent,
        );
        expect(labels).toEqual(["direct-agent-1", "wt-2"]);
      });
    });
  });

  // ─── Pinned-order-sync: daemon-persisted pinned-list drag order ────────────
  describe("pinned order sync", () => {
    beforeEach(() => {
      // Prevent a prior test's pinned-all order from leaking into this one's
      // CUJ-2 migration check (a non-empty local order + a fresh mock api's
      // empty server-side row would otherwise auto-push on mount).
      useWorkspaceStore.setState({ sortOrders: {} });
      // Module-level sync state (unsupported scopes, in-flight writes) must not
      // leak between tests (a legacy-daemon test marks `projects` unsupported).
      __resetForDemo();
    });

    /**
     * wt-1 (proj-a) + wt-3 (proj-b) — a CROSS-project pair. Every other
     * DndContext in this fixture is scoped to a single project, so no other
     * SortableContext's `items` can ever equal this exact pair; that's
     * precisely the reason the pinned list needs its own daemon-synced
     * mechanism (Problem, plan-pinned-order-sync.md). Using a same-project
     * pair here (e.g. wt-1 + wt-2) would collide with proj-a's own regular
     * worktree-order DndContext, which happens to list exactly those two.
     */
    async function pinCrossProjectPair(localApi: ReturnType<typeof createMockApi>) {
      await localApi.pinWorktree("wt-1");
      await localApi.pinWorktree("wt-3");
    }

    function findPinnedPair() {
      return dndPairs().find(
        (p) => p.items.length === 2 && p.items.includes("wt-1") && p.items.includes("wt-3"),
      );
    }

    it("3.T1 dragging a pinned item calls api.setOrderedList with the new order", async () => {
      const localApi = createMockApi();
      await pinCrossProjectPair(localApi);
      const setOrderedListSpy = vi.spyOn(localApi, "setOrderedList");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });

      await waitFor(() => {
        expect(findPinnedPair()).toBeDefined();
      });
      const pinnedPair = findPinnedPair()!;
      const [firstId, secondId] = pinnedPair.items;

      act(() => {
        pinnedPair.onDragEnd({
          active: { id: firstId },
          over: { id: secondId },
        } as DragEndEvent);
      });

      await waitFor(() => {
        expect(setOrderedListSpy).toHaveBeenCalledWith(
          "pinned-all",
          expect.arrayContaining([firstId, secondId]),
        );
      });
      // The dragged item must actually have moved — not a same-position no-op.
      const [, calledOrder] = setOrderedListSpy.mock.calls[setOrderedListSpy.mock.calls.length - 1]!;
      expect(calledOrder).not.toEqual(pinnedPair.items);
    });

    it("3.T2 an incoming orderedList:updated WS event re-renders the pinned list in the new order, no reload", async () => {
      const localApi = createMockApi();
      await pinCrossProjectPair(localApi);
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });

      act(() => {
        localApi.__test.emit({
          type: "orderedList:updated",
          scopeKey: "pinned-all",
          itemIds: ["wt-3", "wt-1"],
          updatedAt: new Date().toISOString(),
        });
      });

      await waitFor(() => {
        const region = screen.getByRole("region", { name: /^pinned$/i });
        const labels = Array.from(region.querySelectorAll(".pinned-row__primary")).map(
          (n) => n.textContent,
        );
        expect(labels).toEqual(["wt-main", "wt-1"]);
      });
    });

    function renderSidebar(localApi: ReturnType<typeof createMockApi>) {
      return render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
    }
    function pinnedLabels(): string[] {
      const region = screen.getByRole("region", { name: /^pinned$/i });
      return Array.from(region.querySelectorAll(".pinned-row__primary")).map((n) => n.textContent ?? "");
    }
    /** Worktree row labels in the project tree (NOT the Pinned section). */
    function treeWorktreeLabels(): string[] {
      return screen
        .getAllByRole("link", { name: /^Open worktree / })
        .map((n) => n.getAttribute("aria-label") ?? "");
    }
    function findProjectsPair() {
      return [...dndPairs()].reverse().find((p) => p.items.includes("proj-a") && p.items.includes("proj-b"));
    }

    it("2.T1a old daemon (no prepend): a new unlisted pin renders FIRST, before the saved order", async () => {
      const localApi = createMockApi({ legacyOrderedLists: true });
      await localApi.pinWorktree("wt-3");
      useWorkspaceStore.setState({ sortOrders: { "pinned-all": ["wt-3"] } });
      renderSidebar(localApi);
      await screen.findByRole("region", { name: /^pinned$/i });

      await act(async () => {
        await localApi.pinWorktree("wt-1");
      });
      await waitFor(() => expect(pinnedLabels()).toEqual(["wt-1", "wt-main"]));
      // The old daemon's list is untouched.
      expect((await localApi.getOrderedList("pinned-all")).itemIds).toEqual(["wt-3"]);
    });

    it("2.T1b saved order plus two new unlisted pins: newest pin first, then older, then the saved order", async () => {
      const localApi = createMockApi({ legacyOrderedLists: true });
      await localApi.pinWorktree("wt-3");
      await localApi.pinWorktree("wt-1"); // older of the two unlisted
      await localApi.pinWorktree("wt-2"); // newer
      useWorkspaceStore.setState({ sortOrders: { "pinned-all": ["wt-3"] } });
      renderSidebar(localApi);
      await screen.findByRole("region", { name: /^pinned$/i });
      expect(pinnedLabels()).toEqual(["wt-2", "wt-1", "wt-main"]);
    });

    it("2.T1c a fully listed saved order is unchanged by pin recency", async () => {
      const localApi = createMockApi({ legacyOrderedLists: true });
      await localApi.pinWorktree("wt-3");
      await localApi.pinWorktree("wt-1"); // newer, but saved order puts wt-1 first anyway
      useWorkspaceStore.setState({ sortOrders: { "pinned-all": ["wt-3", "wt-1"] } });
      renderSidebar(localApi);
      await screen.findByRole("region", { name: /^pinned$/i });
      expect(pinnedLabels()).toEqual(["wt-main", "wt-1"]);
    });

    it("2.T1d the stored order from orderedList:updated wins among listed ids", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-1");
      await localApi.pinWorktree("wt-3");
      renderSidebar(localApi);
      await screen.findByRole("region", { name: /^pinned$/i });
      // NOTE: the partial state "stored [C] with older unlisted A, B" would render
      // [B, A, C] by the client rule, but the daemon writes COMPLETE lists
      // (pin_to_top, Decision 2b), so it can no longer occur and is not asserted.
      act(() => {
        localApi.__test.emit({
          type: "orderedList:updated",
          scopeKey: "pinned-all",
          itemIds: ["wt-1", "wt-3"],
          updatedAt: new Date().toISOString(),
        });
      });
      await waitFor(() => expect(pinnedLabels()).toEqual(["wt-1", "wt-main"]));
    });

    it("2.T2 pinning a worktree does not move its row within the project tree", async () => {
      const localApi = createMockApi();
      renderSidebar(localApi);
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const before = treeWorktreeLabels();
      await act(async () => {
        await localApi.pinWorktree("wt-2");
      });
      await screen.findByRole("region", { name: /^pinned$/i });
      expect(treeWorktreeLabels()).toEqual(before);
    });

    it("2.T2b pinning a direct agent does not move it among its project's direct agents", async () => {
      const localApi = createMockApi();
      const d1 = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "direct-one",
      });
      await new Promise((r) => setTimeout(r, 2)); // mock ids come from the clock
      const d2 = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "direct-two",
      });
      const user = userEvent.setup();
      renderSidebar(localApi);
      await screen.findByRole("button", { name: /Collapse direct agents/i });
      const directLabels = () =>
        screen
          .getAllByRole("link", { name: /^Open direct session / })
          .map((n) => n.getAttribute("aria-label") ?? "");
      await waitFor(() => expect(directLabels()).toHaveLength(2));
      const before = directLabels();
      // Pin the one that sorts LAST; a pinned-first comparator would move it up.
      const lastId = before[1]!.includes("direct-two") ? d2.id : d1.id;
      await act(async () => {
        await localApi.pinSession(lastId, true);
      });
      await screen.findByRole("region", { name: /^pinned$/i });
      expect(directLabels()).toEqual(before);
    });

    it("2.T3 dragging a project PUTs the projects list, keeping ids this client hides in place", async () => {
      const localApi = createMockApi();
      await localApi.addProject({ name: "hidden-proj", path: "/home/dev/hidden-proj" });
      await localApi.hideProject("hidden-proj");
      await localApi.setOrderedList("projects", ["proj-a", "hidden-proj", "proj-b"]);
      const setSpy = vi.spyOn(localApi, "setOrderedList");
      renderSidebar(localApi);
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      await waitFor(() =>
        expect(useWorkspaceStore.getState().sortOrders["projects"]).toEqual([
          "proj-a",
          "hidden-proj",
          "proj-b",
        ]),
      );
      await waitFor(() => expect(findProjectsPair()).toBeDefined());
      act(() => {
        findProjectsPair()!.onDragEnd({
          active: { id: "proj-b" },
          over: { id: "proj-a" },
        } as DragEndEvent);
      });
      await waitFor(() =>
        expect(setSpy).toHaveBeenCalledWith("projects", ["proj-b", "hidden-proj", "proj-a"]),
      );
      expect(useWorkspaceStore.getState().sortOrders["projects"]).toEqual([
        "proj-b",
        "hidden-proj",
        "proj-a",
      ]);
    });

    it("2.T3c a deleted project id in the stored projects list is dropped by the next drag PUT, a hidden project's id is kept", async () => {
      const localApi = createMockApi();
      await localApi.addProject({ name: "hidden-proj", path: "/home/dev/hidden-proj" });
      await localApi.hideProject("hidden-proj");
      await localApi.setOrderedList("projects", ["proj-a", "gone-proj", "hidden-proj", "proj-b"]);
      const setSpy = vi.spyOn(localApi, "setOrderedList");
      renderSidebar(localApi);
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      await waitFor(() =>
        expect(useWorkspaceStore.getState().sortOrders["projects"]).toContain("gone-proj"),
      );
      await waitFor(() => expect(findProjectsPair()).toBeDefined());
      act(() => {
        findProjectsPair()!.onDragEnd({
          active: { id: "proj-b" },
          over: { id: "proj-a" },
        } as DragEndEvent);
      });
      await waitFor(() =>
        expect(setSpy).toHaveBeenCalledWith("projects", ["proj-b", "hidden-proj", "proj-a"]),
      );
    });

    it("2.T3a against an old daemon the projects PUT fails silently, local order updates, and is not retried", async () => {
      const localApi = createMockApi({ legacyOrderedLists: true });
      // Let the mount probe pass so the FIRST drag's PUT is what the old daemon rejects.
      const realGet = localApi.getOrderedList.bind(localApi);
      vi.spyOn(localApi, "getOrderedList").mockImplementation(async (scope: string) =>
        scope === "projects" ? { scopeKey: scope, itemIds: [], updatedAt: null } : realGet(scope),
      );
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
      const setSpy = vi.spyOn(localApi, "setOrderedList");
      renderSidebar(localApi);
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      await waitFor(() => expect(findProjectsPair()).toBeDefined());
      const dragBToTop = () => {
        const pair = findProjectsPair()!;
        const [first, second] = pair.items;
        act(() => {
          pair.onDragEnd({ active: { id: second }, over: { id: first } } as DragEndEvent);
        });
      };
      dragBToTop();
      await waitFor(() => expect(setSpy).toHaveBeenCalledWith("projects", expect.any(Array)));
      await waitFor(() => expect(useWorkspaceStore.getState().sortOrders["projects"]).toBeDefined());
      const orderAfterFirst = useWorkspaceStore.getState().sortOrders["projects"]!;
      // Let the rejection settle and mark the scope unsupported.
      await new Promise((r) => setTimeout(r, 50));
      const callsBefore = setSpy.mock.calls.filter((c) => c[0] === "projects").length;
      dragBToTop();
      await new Promise((r) => setTimeout(r, 50));
      expect(setSpy.mock.calls.filter((c) => c[0] === "projects")).toHaveLength(callsBefore);
      expect(useWorkspaceStore.getState().sortOrders["projects"]).not.toEqual(orderAfterFirst);
      expect(alertSpy).not.toHaveBeenCalled();
      alertSpy.mockRestore();
    });

    it("2.T3b dragging a pinned item keeps stored pinned ids this client does not display in place", async () => {
      const localApi = createMockApi();
      await pinCrossProjectPair(localApi);
      // wt-2 exists but is not pinned here, so it is not displayed.
      await localApi.setOrderedList("pinned-all", ["wt-1", "wt-2", "wt-3"]);
      const setSpy = vi.spyOn(localApi, "setOrderedList");
      renderSidebar(localApi);
      await screen.findByRole("region", { name: /^pinned$/i });
      await waitFor(() => expect(findPinnedPair()).toBeDefined());
      act(() => {
        findPinnedPair()!.onDragEnd({
          active: { id: "wt-3" },
          over: { id: "wt-1" },
        } as DragEndEvent);
      });
      await waitFor(() =>
        expect(setSpy).toHaveBeenCalledWith("pinned-all", ["wt-3", "wt-2", "wt-1"]),
      );
    });

    it("2.T3d a deleted worktree id in the stored pinned list is dropped by the next drag PUT", async () => {
      const localApi = createMockApi();
      await pinCrossProjectPair(localApi);
      await localApi.setOrderedList("pinned-all", ["wt-1", "wt-gone", "wt-2", "wt-3"]);
      const setSpy = vi.spyOn(localApi, "setOrderedList");
      renderSidebar(localApi);
      await screen.findByRole("region", { name: /^pinned$/i });
      await waitFor(() => expect(findPinnedPair()).toBeDefined());
      act(() => {
        findPinnedPair()!.onDragEnd({
          active: { id: "wt-3" },
          over: { id: "wt-1" },
        } as DragEndEvent);
      });
      await waitFor(() =>
        expect(setSpy).toHaveBeenCalledWith("pinned-all", ["wt-3", "wt-2", "wt-1"]),
      );
    });
  });

  // ─── Worktree hiding ─────────────────────────────────────────────────────
  describe("worktree archiving", () => {
    it("Archive action in the ⋯ menu calls api.hideWorktree and the row disappears from the sidebar", async () => {
      const localApi = createMockApi();
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });

      const wtRow = screen.getByRole("link", { name: /Open worktree wt-1/i }).closest(".tree-row")!;
      const trigger = wtRow.querySelector("[data-wt-menu-trigger]")! as HTMLElement;
      await user.click(trigger);

      const hideItem = await screen.findByRole("menuitem", { name: /^archive$/i });
      await user.click(hideItem);

      await waitFor(() => {
        expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();
      });
    });

    it("hiding a pinned worktree removes it from the pinned section too", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-1");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });

      const pinnedLink = screen.getByRole("link", { name: /Open pinned worktree wt-1/i });
      const pinnedRow = pinnedLink.closest(".pinned-row")! as HTMLElement;
      const trigger = pinnedRow.querySelector("[data-wt-menu-trigger]")! as HTMLElement;
      await user.click(trigger);

      const hideItem = await screen.findByRole("menuitem", { name: /^archive$/i });
      await user.click(hideItem);

      await waitFor(() => {
        expect(screen.queryByRole("region", { name: /^pinned$/i })).toBeNull();
      });
      expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();
    });

    it("project menu shows an Archived worktrees item only once the project has a hidden worktree, and Unarchive restores it", async () => {
      const localApi = createMockApi();
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      // No hidden worktrees yet — the item shouldn't be in the project menu.
      await user.click(screen.getAllByRole("button", { name: /Project actions for Proj A/i })[0]!);
      expect(screen.queryByRole("menuitem", { name: /^Archived/i })).not.toBeInTheDocument();
      await user.keyboard("{Escape}");

      await localApi.hideWorktree("wt-1");

      await user.click(screen.getAllByRole("button", { name: /Project actions for Proj A/i })[0]!);
      const hiddenItem = await screen.findByRole("menuitem", { name: /Archived \(1\)/i });
      await user.click(hiddenItem);

      const dialog = await screen.findByRole("dialog", { name: /Archived in/i });
      expect(within(dialog).getByText("wt-1")).toBeInTheDocument();

      await user.click(within(dialog).getByRole("button", { name: /unarchive/i }));

      await waitFor(() => {
        expect(within(dialog).getByText("Nothing archived.")).toBeInTheDocument();
      });
      // The worktree is back in the normal sidebar list.
      expect(screen.getByRole("link", { name: /Open worktree wt-1/i })).toBeInTheDocument();
    });
  });

  // ─── Project hiding ──────────────────────────────────────────────────────
  describe("project hiding", () => {
    it("project row exposes a project actions (⋮) menu with Archive project (New worktree moved to the + menu)", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      const trigger = screen.getAllByRole("button", { name: /Project actions for Proj A/i })[0]!;
      await user.click(trigger);
      expect(await screen.findByRole("menuitem", { name: /Archive project/i })).toBeInTheDocument();
      // "New worktree" was intentionally removed from the ⋮ menu — it lives in
      // the project + (plus) menu instead.
      expect(screen.queryByRole("menuitem", { name: /New worktree/i })).not.toBeInTheDocument();
    });

    it("clicking Archive project opens confirmation dialog and confirming calls api.hideProject", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      const spy = vi.spyOn(localApi, "hideProject");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      await user.click(screen.getAllByRole("button", { name: /Project actions for Proj A/i })[0]!);
      await user.click(await screen.findByRole("menuitem", { name: /Archive project/i }));
      expect(spy).not.toHaveBeenCalled();
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
      expect(screen.getByText("Archive project?")).toBeInTheDocument();
      expect(
        screen.getByText(/Archive “Proj A”\? Archived projects can be managed in settings later\./i),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^Archive$/i }));
      expect(spy).toHaveBeenCalledWith("proj-a");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("cancelling Archive project confirmation dialog does not call api.hideProject", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      const spy = vi.spyOn(localApi, "hideProject");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      await user.click(screen.getAllByRole("button", { name: /Project actions for Proj A/i })[0]!);
      await user.click(await screen.findByRole("menuitem", { name: /Archive project/i }));
      expect(spy).not.toHaveBeenCalled();
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /Cancel/i }));
      expect(spy).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("a hidden project (and its worktrees) is filtered out of the sidebar", async () => {
      const localApi = createMockApi();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      // Another tab hides proj-a.
      localApi.__test.emit({
        type: "project:updated",
        project: {
          id: "proj-a",
          name: "Proj A",
          path: "/home/dev/proj-a",
          prefix: "pa",
          isGit: true,
      defaultBranch: "main",
          createdAt: new Date().toISOString(),
          hidden: true,
          lspEnabled: false,
        },
      });
      await waitFor(() => {
        expect(screen.queryByText("Proj A")).toBeNull();
      });
      // Worktrees of the hidden project are gone too.
      expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();
      // A different (visible) project remains.
      expect(screen.getByText("Proj B")).toBeInTheDocument();
    });
  });

  // ─── Wallpaper row ───────────────────────────────────────────────────────
  describe("wallpaper row", () => {
    it("worktree menu contains a Wallpaper row", async () => {
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });

      await user.click(screen.getAllByRole("button", { name: /Worktree actions for/i })[0]!);

      const row = await screen.findByRole("menuitem", { name: /Wallpaper/ });
      expect(row).toHaveTextContent("Default");
    });

    it("project menu contains a Wallpaper row", async () => {
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      await user.click(screen.getAllByRole("button", { name: /Project actions for Proj A/i })[0]!);

      const row = await screen.findByRole("menuitem", { name: /Wallpaper/ });
      expect(row).toHaveTextContent("Default");
    });
  });

  // ─── Scroll-to-selected on reopen ────────────────────────────────────────
  describe("scroll-to-selected worktree", () => {
    beforeEach(() => {
      // jsdom doesn't implement scrollIntoView — provide a spy so the guarded
      // call runs and we can assert on it.
      Element.prototype.scrollIntoView = vi.fn();
    });

    it("snaps the active worktree into view when the sidebar transitions hidden→visible", async () => {
      const localApi = createMockApi();
      const { rerender } = render(
        <MemoryRouter initialEntries={["/worktree/wt-1"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} collapsed />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("button", { name: /Proj A — agents and worktrees/i }); // collapsed (not visible) — abbreviated label
      (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mockClear();

      // Reopen: collapsed → expanded (rising edge).
      rerender(
        <MemoryRouter initialEntries={["/worktree/wt-1"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await waitFor(() => {
        expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
      });
    });

    it("does not scroll when there is no active worktree", async () => {
      useWorkspaceStore.setState({ activeWorktreeId: null, activeProjectId: null });
      const localApi = createMockApi();
      const { rerender } = render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} collapsed />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("button", { name: /Proj A — agents and worktrees/i });
      (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mockClear();
      rerender(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      // Give the double-rAF a chance to (not) fire.
      await new Promise((r) => setTimeout(r, 30));
      expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    });
  });

  // ─── Draft agent reordering ───────────────────────────────────────────────
  describe("draft agent reordering", () => {
    it("dragging a global draft calls api.reorderSession with computed sortOrder", async () => {
      const localApi = createMockApi();
      const reorderSessionSpy = vi.spyOn(localApi, "reorderSession");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "global-d1",
          projectId: null as unknown as string,
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "global-d1",
            worktreeId: null,
            projectId: null,
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Global Draft 1",
            sortOrder: 100,
            draftPrompt: "draft prompt 1",
            createdAt: new Date().toISOString(),
          } as never,
        });
        localApi.__test.emit({
          type: "session:created",
          sessionId: "global-d2",
          projectId: null as unknown as string,
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "global-d2",
            worktreeId: null,
            projectId: null,
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Global Draft 2",
            sortOrder: 200,
            draftPrompt: "draft prompt 2",
            createdAt: new Date().toISOString(),
          } as never,
        });
      });

      await screen.findByText("Global Draft 1");
      await screen.findByText("Global Draft 2");

      const pair = dndPairs().find((p) => p.items.includes("global-d1") && p.items.includes("global-d2"));
      expect(pair).toBeDefined();

      act(() => {
        pair!.onDragEnd({
          active: { id: "global-d2" },
          over: { id: "global-d1" },
        } as unknown as DragEndEvent);
      });

      expect(reorderSessionSpy).toHaveBeenCalledWith("global-d2", expect.any(Number));
    });

    // No draftConfig → lands in the worktree-list bucket, so it reorders via setWorktreeOrder.
    it("dragging a project draft (no draftConfig) sends the full order via api.setWorktreeOrder", async () => {
      const localApi = createMockApi();
      const orderSpy = vi.spyOn(localApi, "setWorktreeOrder");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "proj-d1",
          projectId: "proj-a",
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "proj-d1",
            worktreeId: null,
            projectId: "proj-a",
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Proj Draft 1",
            sortOrder: 10,
            draftPrompt: "proj prompt 1",
            createdAt: new Date().toISOString(),
          } as never,
        });
        localApi.__test.emit({
          type: "session:created",
          sessionId: "proj-d2",
          projectId: "proj-a",
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "proj-d2",
            worktreeId: null,
            projectId: "proj-a",
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Proj Draft 2",
            sortOrder: 20,
            draftPrompt: "proj prompt 2",
            createdAt: new Date().toISOString(),
          } as never,
        });
      });

      await screen.findByText("Proj Draft 1");
      await screen.findByText("Proj Draft 2");

      const pair = dndPairs().find((p) => p.items.includes("proj-d1") && p.items.includes("proj-d2"));
      expect(pair).toBeDefined();

      act(() => {
        pair!.onDragEnd({
          active: { id: "proj-d2" },
          over: { id: "proj-d1" },
        } as unknown as DragEndEvent);
      });

      expect(orderSpy).toHaveBeenCalledWith("proj-a", ["wt-1", "wt-2", "proj-d2", "proj-d1"]);
    });

    // A worktree draft (entryPoint !== "direct") merges into the same project
    // reorder scope as the real worktrees, so dragging it across a non-draft
    // worktree must interpolate its server sortOrder against the worktree
    // neighbours (computeNewSortOrder) and persist via api.reorderSession.
    it("dragging a worktree draft across non-draft worktrees sends the full order via api.setWorktreeOrder", async () => {
      const localApi = createMockApi();
      const orderSpy = vi.spyOn(localApi, "setWorktreeOrder");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });

      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "wt-d1",
          projectId: "proj-a",
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "wt-d1",
            worktreeId: null,
            projectId: "proj-a",
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Worktree Draft 1",
            sortOrder: 3,
            draftPrompt: "wt draft prompt 1",
            draftConfig: { entryPoint: "worktree" },
            createdAt: new Date().toISOString(),
          } as never,
        });
      });

      await screen.findByText("Worktree Draft 1");

      // The unified worktree+draft scope lists both worktrees and the draft.
      const pair = dndPairs().find(
        (p) => p.items.includes("wt-d1") && p.items.includes("wt-1") && p.items.includes("wt-2"),
      );
      expect(pair).toBeDefined();

      // orderedItems: [wt-1(1), wt-2(2), wt-d1(3)]. Dropping wt-d1 between
      // wt-1 and wt-2 → midpoint of 1 and 2.
      act(() => {
        pair!.onDragEnd({
          active: { id: "wt-d1" },
          over: { id: "wt-2" },
        } as unknown as DragEndEvent);
      });

      expect(orderSpy).toHaveBeenCalledTimes(1);
      expect(orderSpy).toHaveBeenCalledWith("proj-a", ["wt-1", "wt-d1", "wt-2"]);
    });

    // The reverse: dragging a real worktree across a worktree draft dispatches
    // to api.reorderWorktree, interpolating against the draft neighbour.
    it("dragging a worktree across a worktree draft sends the full order via api.setWorktreeOrder", async () => {
      const localApi = createMockApi();
      const orderSpy = vi.spyOn(localApi, "setWorktreeOrder");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });

      // Place the draft between the two worktrees so a worktree can cross it.
      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "wt-d1",
          projectId: "proj-a",
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "wt-d1",
            worktreeId: null,
            projectId: "proj-a",
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Worktree Draft 1",
            sortOrder: 1.5,
            draftPrompt: "wt draft prompt 1",
            draftConfig: { entryPoint: "worktree" },
            createdAt: new Date().toISOString(),
          } as never,
        });
      });

      await screen.findByText("Worktree Draft 1");

      const pair = dndPairs().find(
        (p) => p.items.includes("wt-d1") && p.items.includes("wt-1") && p.items.includes("wt-2"),
      );
      expect(pair).toBeDefined();

      // orderedItems: [wt-1(1), wt-d1(1.5), wt-2(2)]. Dropping wt-2 before
      // wt-d1 → wt-2's neighbours become wt-1 (1) and wt-d1 (1.5) → 1.25.
      act(() => {
        pair!.onDragEnd({
          active: { id: "wt-2" },
          over: { id: "wt-d1" },
        } as unknown as DragEndEvent);
      });

      expect(orderSpy).toHaveBeenCalledTimes(1);
      expect(orderSpy).toHaveBeenCalledWith("proj-a", ["wt-1", "wt-2", "wt-d1"]);
    });

    // Tied (ms-epoch-like) sortOrders used to make midpoint reorder a no-op;
    // the drop now yields distinct index sortOrders from one setWorktreeOrder call.
    async function renderWithTiedWorktrees(localApi: ReturnType<typeof createMockApi>) {
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      act(() => {
        for (const id of ["wt-1", "wt-2"]) {
          localApi.__test.emit({
            type: "worktree:updated",
            worktree: { ...(useServerStore.getState().worktrees.find((w) => w.id === id) as Worktree), sortOrder: 1.79e12 },
          });
        }
      });
      return dndPairs().filter((p) => p.items.includes("wt-1") && p.items.includes("wt-2")).at(-1)!;
    }

    it("worktree drop with tied sortOrders writes distinct index sortOrders and one setWorktreeOrder call", async () => {
      const localApi = createMockApi();
      const orderSpy = vi.spyOn(localApi, "setWorktreeOrder");
      const pair = await renderWithTiedWorktrees(localApi);
      act(() => {
        pair.onDragEnd({ active: { id: "wt-2" }, over: { id: "wt-1" } } as unknown as DragEndEvent);
      });
      expect(orderSpy).toHaveBeenCalledTimes(1);
      expect(orderSpy).toHaveBeenCalledWith("proj-a", ["wt-2", "wt-1"]);
      const wts = useServerStore.getState().worktrees;
      expect(wts.find((w) => w.id === "wt-2")!.sortOrder).toBe(0);
      expect(wts.find((w) => w.id === "wt-1")!.sortOrder).toBe(1);
    });

    it("worktree drop rolls back sortOrders when setWorktreeOrder fails", async () => {
      const localApi = createMockApi();
      vi.spyOn(localApi, "setWorktreeOrder").mockRejectedValue(new Error("boom"));
      const pair = await renderWithTiedWorktrees(localApi);
      act(() => {
        pair.onDragEnd({ active: { id: "wt-2" }, over: { id: "wt-1" } } as unknown as DragEndEvent);
      });
      await waitFor(() => {
        const wts = useServerStore.getState().worktrees;
        expect(wts.find((w) => w.id === "wt-1")!.sortOrder).toBe(1.79e12);
        expect(wts.find((w) => w.id === "wt-2")!.sortOrder).toBe(1.79e12);
      });
    });

    it("a drop while the inactive filter hides a row still sends the full order", async () => {
      const localApi = createMockApi();
      const orderSpy = vi.spyOn(localApi, "setWorktreeOrder");
      await renderWithTiedWorktrees(localApi);
      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "wt-d1",
          projectId: "proj-a",
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "wt-d1",
            worktreeId: null,
            projectId: "proj-a",
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Worktree Draft 1",
            sortOrder: 1.79e12 + 1,
            draftConfig: { entryPoint: "worktree" },
            createdAt: new Date().toISOString(),
          } as never,
        });
      });
      await screen.findByText("Worktree Draft 1");
      const wt2Sessions = useServerStore.getState().sessions.filter((s) => s.worktreeId === "wt-2");
      act(() => {
        useWorkspaceStore.setState({
          hideInactiveWorktrees: true,
          sessionStates: Object.fromEntries(wt2Sessions.map((s) => [s.id, "done"])),
        });
      });
      const filtered = dndPairs().filter((p) => p.items.includes("wt-d1")).at(-1)!;
      expect(filtered.items).not.toContain("wt-2");
      act(() => {
        filtered.onDragEnd({ active: { id: "wt-d1" }, over: { id: "wt-1" } } as unknown as DragEndEvent);
      });
      expect(orderSpy).toHaveBeenCalledWith("proj-a", ["wt-d1", "wt-1", "wt-2"]);
    });

    // At the root level, projects and global drafts share the "projects" reorder
    // scope. Dragging a global draft across a project persists the draft's new
    // position into sortOrders["projects"], placing it among the projects.
    it("dragging a global draft across projects reorders sortOrders[\"projects\"] to place the draft among projects", async () => {
      useWorkspaceStore.setState({ sortOrders: {} });
      const localApi = createMockApi();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "global-d1",
          projectId: null as unknown as string,
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "global-d1",
            worktreeId: null,
            projectId: null,
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Global Draft 1",
            sortOrder: 100,
            draftPrompt: "draft prompt 1",
            createdAt: new Date().toISOString(),
          } as never,
        });
      });

      await screen.findByText("Global Draft 1");

      // The top-level projects scope mixes the global draft with both projects.
      const pair = dndPairs().find(
        (p) => p.items.includes("global-d1") && p.items.includes("proj-a") && p.items.includes("proj-b"),
      );
      expect(pair).toBeDefined();

      act(() => {
        pair!.onDragEnd({
          active: { id: "global-d1" },
          over: { id: "proj-a" },
        } as unknown as DragEndEvent);
      });

      // The draft is now persisted among the projects in the "projects" scope.
      expect(useWorkspaceStore.getState().sortOrders["projects"]).toEqual([
        "proj-a",
        "global-d1",
        "proj-b",
      ]);
    });

    it("renders global draft row with tree-row__project-main and draft-row__trail", async () => {
      const localApi = createMockApi();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "global-d1",
          projectId: null as unknown as string,
          worktreeId: null,
          sessionType: "agent",
          snapshot: {
            id: "global-d1",
            worktreeId: null,
            projectId: null,
            state: "drafting",
            lifecycleState: "drafting",
            type: "agent",
            name: "Global Draft 1",
            sortOrder: 100,
            draftPrompt: "draft prompt 1",
            createdAt: new Date().toISOString(),
          } as never,
        });
      });

      await screen.findByText("Global Draft 1");
      const row = screen.getByText("Global Draft 1").closest(".tree-row--project.draft-row");
      expect(row).not.toBeNull();
      const mainContainer = row?.querySelector(".tree-row__project-main");
      expect(mainContainer).not.toBeNull();
      const trail = row?.querySelector(".draft-row__trail");
      expect(trail).not.toBeNull();
      expect(trail?.querySelector(".draft-chip")).toBeInTheDocument();
      expect(trail?.querySelector(".draft-row__discard")).toBeInTheDocument();
    });
  });

  // ─── Direct sessions ───────────────────────────────────────────────────
  describe("direct sessions", () => {
    /**
     * The terminal dock auto-creates a shell for the project scope, which the
     * daemon stores in project.directSessions alongside direct agents. The
     * sidebar lists agents only, so that shell must not surface as a row —
     * it previously did, appearing as a bogus top-level "Terminal 1".
     */
    function emitDirect(sessionId: string, type: "agent" | "terminal", label: string) {
      api.__test.emit({
        type: "session:created",
        sessionId,
        worktreeId: null,
        projectId: "proj-a",
        sessionType: type,
        snapshot: {
          id: sessionId,
          worktreeId: null,
          projectId: "proj-a",
          modeId: type === "agent" ? "mode-1" : null,
          type,
          name: label,
          isMain: false,
          state: "idle",
          lifecycleState: "idle",
          tmuxName: `tm-${sessionId}`,
          createdAt: new Date().toISOString(),
        },
      });
    }

    it("lists direct agent sessions but never direct terminals", async () => {
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      emitDirect("proj-a-d1", "agent", "direct 1");
      emitDirect("proj-a-d2", "terminal", "Terminal 1");

      await screen.findByRole("button", { name: /Collapse direct agents/i });

      // The agent row shows up...
      await screen.findByRole("link", { name: /Open direct session direct 1/i });
      // ...and the auto-created terminal never does.
      expect(
        screen.queryByRole("link", { name: /Open direct session Terminal 1/i }),
      ).toBeNull();
      expect(screen.queryByText("Terminal 1")).toBeNull();
    });

    it("3.3 — an archived direct session row is visually dimmed with an 'archived' badge", async () => {
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      api.__test.emit({
        type: "session:created",
        sessionId: "proj-a-d3",
        worktreeId: null,
        projectId: "proj-a",
        sessionType: "agent",
        snapshot: {
          id: "proj-a-d3",
          worktreeId: null,
          projectId: "proj-a",
          modeId: "mode-1",
          type: "agent",
          name: "old direct",
          isMain: false,
          state: "idle",
          lifecycleState: "idle",
          tmuxName: "tm-proj-a-d3",
          createdAt: new Date().toISOString(),
          archivedAt: new Date().toISOString(),
        },
      });

      await screen.findByRole("button", { name: /Collapse direct agents/i });

      const link = await screen.findByRole("link", { name: /Open direct session old direct/i });
      const row = link.closest(".tree-row")! as HTMLElement;
      expect(row).toHaveAttribute("data-archived", "true");
      expect(within(row).getByText(/archived/i)).toBeInTheDocument();
    });

    it("A2.T4 — a failed terminate surfaces the daemon's error instead of failing silently", async () => {
      // NOTE: LeftSidebar's session-actions menu only ever operates on
      // DIRECT sessions (filtered via `worktreeId === null`, LeftSidebar.tsx
      // :213) — a direct session can never be `isMain` (daemon CHECK
      // constraint), so the specific "worktree's only session" 400 that Fix 1
      // introduces cannot be reproduced through THIS file's UI. This test
      // instead verifies the actual code change generically: any
      // `terminateSession` failure now surfaces to the user as a toast
      // rather than the previous bare `catch { /* surface errors later */ }`.
      const user = userEvent.setup();
      const localApi = createMockApi();
            vi.spyOn(localApi, "terminateSession").mockRejectedValue(
        new Error("Cannot delete the main session: no other agent session exists in this worktree to promote to main."),
      );
      try {
        render(
          <MemoryRouter>
            <Harness api={localApi}>
              <LeftSidebar api={localApi} />
            </Harness>
          </MemoryRouter>,
        );
        await screen.findByText("Proj A");
        localApi.__test.emit({
          type: "session:created",
          sessionId: "proj-a-d4",
          worktreeId: null,
          projectId: "proj-a",
          sessionType: "agent",
          snapshot: {
            id: "proj-a-d4",
            worktreeId: null,
            projectId: "proj-a",
            modeId: "mode-1",
            type: "agent",
            name: "sole direct agent",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "tm-proj-a-d4",
            createdAt: new Date().toISOString(),
          },
        });

        await screen.findByRole("button", { name: /Collapse direct agents/i });
        const trigger = await screen.findByRole("button", { name: /Session actions for sole direct agent/i });
        await user.click(trigger);
        await user.click(await screen.findByRole("menuitem", { name: /^Terminate agent…$/i }));
        await user.click(await screen.findByRole("button", { name: /^Terminate agent$/i }));

        await waitFor(() => {
          expect(getToast()?.text).toEqual(
            expect.stringContaining("no other agent session exists in this worktree"),
          );
        });
      } finally {
        dismissToast();
      }
    });
  });

  // ─── Worktree delete ("Delete worktree…" in the ⋯ menu) ────────────────
  // The daemon's `worktree_not_done` guard is opt-in (`?enforceDone=true`) and
  // belongs to Settings → Storage's bulk delete. The sidebar's explicit,
  // confirmed single delete force-cleans instead: it must succeed even when
  // the worktree still has running sessions.
  describe("delete worktree", () => {
    async function openDeleteConfirm(user: ReturnType<typeof userEvent.setup>) {
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const wtRow = screen.getByRole("link", { name: /Open worktree wt-1/i }).closest(".tree-row")!;
      const trigger = wtRow.querySelector("[data-wt-menu-trigger]")! as HTMLElement;
      await user.click(trigger);
      await user.click(await screen.findByRole("menuitem", { name: /^Delete worktree…$/i }));
      await user.click(await screen.findByRole("button", { name: /^Delete$/i }));
    }

    it("deletes a worktree whose sessions are NOT done, in a single unguarded call", async () => {
      // `wt-1`'s main session is `working` in the mock fixture — the exact case
      // that used to 409 and vanish into an empty catch.
      const user = userEvent.setup();
      const localApi = createMockApi();
      const delSpy = vi.spyOn(localApi, "deleteWorktree");
      const doneSpy = vi.spyOn(localApi, "markWorktreeDone");
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
      try {
        render(
          <MemoryRouter>
            <Harness api={localApi}>
              <LeftSidebar api={localApi} />
            </Harness>
          </MemoryRouter>,
        );
        await openDeleteConfirm(user);

        await waitFor(() => {
          expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();
        });
        expect(delSpy).toHaveBeenCalledTimes(1);
        // No `enforceDone` opt-in from the sidebar, and no extra "mark done"
        // round trip — one call does the whole job.
        expect(delSpy).toHaveBeenCalledWith("wt-1");
        expect(doneSpy).not.toHaveBeenCalled();
        expect(alertSpy).not.toHaveBeenCalled();
      } finally {
        alertSpy.mockRestore();
      }
    });

    it("a failed delete surfaces the error instead of failing silently", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
      vi.spyOn(localApi, "deleteWorktree").mockRejectedValue(
        new Error("Worktree 'wt-1' not found"),
      );
      try {
        render(
          <MemoryRouter>
            <Harness api={localApi}>
              <LeftSidebar api={localApi} />
            </Harness>
          </MemoryRouter>,
        );
        await openDeleteConfirm(user);

        await waitFor(() => {
          expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining("not found"));
        });
      } finally {
        alertSpy.mockRestore();
      }
    });
  });

  // ─── Inline rename (Part 03 Phase 3 — double-click, no modal fallback) ──
  // The modal `RenameDialog` is removed entirely (Decision 8); the sidebar
  // now mirrors TabsStrip.tsx's inline double-click rename exactly.
  describe("inline rename", () => {
    // The mock api's `pinSession` mutates its backing store but — unlike
    // `pinWorktree`/`renameSession` — does not emit a `session:updated` WS
    // event, so the client-side store never learns about the change. Pin via
    // the api call (so its own state stays consistent) then emit the event
    // by hand, mirroring what a real server round-trip would deliver.
    async function pinSessionAndSync(
      targetApi: ReturnType<typeof createMockApi>,
      sessionId: string,
    ) {
      await targetApi.pinSession(sessionId, true);
      targetApi.__test.emit({ type: "session:updated", sessionId, pinnedAt: new Date(0).toISOString() });
    }

    function emitDirectAgent(targetApi: ReturnType<typeof createMockApi>, sessionId: string, label: string) {
      targetApi.__test.emit({
        type: "session:created",
        sessionId,
        worktreeId: null,
        projectId: "proj-a",
        sessionType: "agent",
        snapshot: {
          id: sessionId,
          worktreeId: null,
          projectId: "proj-a",
          modeId: "mode-1",
          type: "agent",
          name: label,
          isMain: false,
          state: "idle",
          lifecycleState: "idle",
          tmuxName: `tm-${sessionId}`,
          createdAt: new Date().toISOString(),
        },
      });
    }

    it("3.T1 — double-clicking a worktree row reveals a prefilled input; Enter calls renameWorktree", async () => {
      const localApi = createMockApi();
      const renameSpy = vi.spyOn(localApi, "renameWorktree");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(row);

      const input = await screen.findByLabelText("Rename");
      expect(input).toHaveValue("wt-1");
      await user.clear(input);
      await user.type(input, "renamed-wt{Enter}");

      await waitFor(() => {
        expect(renameSpy).toHaveBeenCalledWith("wt-1", "renamed-wt");
      });
      // Store reconciles via the `worktree:updated` WS event the mock emits.
      await waitFor(() => {
        expect(screen.getByRole("link", { name: /Open worktree renamed-wt/i })).toBeInTheDocument();
      });
    });

    it("3.T2 — double-clicking a direct-session row and pressing Enter calls renameSession", async () => {
      const localApi = createMockApi();
      const renameSpy = vi.spyOn(localApi, "renameSession");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      emitDirectAgent(localApi, "proj-a-rename", "direct rename");

      await screen.findByRole("button", { name: /Collapse direct agents/i });
      const link = await screen.findByRole("link", { name: /Open direct session direct rename/i });
      const row = link.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(row);

      const input = await screen.findByLabelText("Rename");
      expect(input).toHaveValue("direct rename");
      await user.clear(input);
      await user.type(input, "renamed-session{Enter}");

      await waitFor(() => {
        expect(renameSpy).toHaveBeenCalledWith("proj-a-rename", "renamed-session");
      });
    });

    it("3.T3 — Escape during inline edit restores the label and calls no rename endpoint", async () => {
      const localApi = createMockApi();
      const renameWorktreeSpy = vi.spyOn(localApi, "renameWorktree");
      const renameSessionSpy = vi.spyOn(localApi, "renameSession");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(row);

      const input = await screen.findByLabelText("Rename");
      await user.clear(input);
      await user.type(input, "should-not-save");
      await user.keyboard("{Escape}");

      expect(screen.queryByLabelText("Rename")).toBeNull();
      expect(screen.getByRole("link", { name: /Open worktree wt-1/i })).toBeInTheDocument();
      expect(renameWorktreeSpy).not.toHaveBeenCalled();
      expect(renameSessionSpy).not.toHaveBeenCalled();
    });

    it("3.T4 — blurring the inline input commits (calls renameWorktree once)", async () => {
      const localApi = createMockApi();
      const renameSpy = vi.spyOn(localApi, "renameWorktree");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-1/i });
      const row = link.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(row);

      const input = await screen.findByLabelText("Rename");
      await user.clear(input);
      await user.type(input, "blur-renamed");
      fireEvent.blur(input);

      await waitFor(() => {
        expect(renameSpy).toHaveBeenCalledTimes(1);
        expect(renameSpy).toHaveBeenCalledWith("wt-1", "blur-renamed");
      });
    });

    // Regression: the tree/pinned worktree row is `role="button"` with its
    // own `onKeyDown` that calls `e.preventDefault()` on Enter/Space to
    // trigger `selectWorktree`. The rename `<input>` is a DOM descendant of
    // that row, so without `e.stopPropagation()` on the input's own
    // `onKeyDown`, every keystroke bubbles up to the row handler too: Space
    // keystrokes get swallowed (preventDefault on a native `<input>`'s
    // keydown blocks the character insertion) and Enter both commits the
    // rename AND fires the row's own "select this worktree" side effect.
    it("3.T6 — typing spaces into the TREE worktree rename input does not swallow them, and committing via Enter on a non-active worktree does not also select it", async () => {
      const localApi = createMockApi();
      const renameSpy = vi.spyOn(localApi, "renameWorktree");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      // wt-1 is the active worktree per the `beforeEach` store seed; wt-2 is
      // NOT active, so an errant "select" side effect is observable.
      expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
      const link = await screen.findByRole("link", { name: /Open worktree wt-2/i });
      const row = link.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(row);

      const input = await screen.findByLabelText("Rename");
      await user.clear(input);
      await user.type(input, "my new name{Enter}");

      await waitFor(() => {
        expect(renameSpy).toHaveBeenCalledWith("wt-2", "my new name");
      });
      // The row's own Enter/Space handler must NOT also have fired
      // `selectWorktree` as a side effect of the rename commit.
      expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
    });

    it("3.T7 — typing spaces into the PINNED worktree rename input does not swallow them", async () => {
      const localApi = createMockApi();
      await localApi.pinWorktree("wt-2");
      const renameSpy = vi.spyOn(localApi, "renameWorktree");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open pinned worktree wt-2/i });
      const row = link.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(row);

      const input = await screen.findByLabelText("Rename");
      await user.clear(input);
      await user.type(input, "my other name{Enter}");

      await waitFor(() => {
        expect(renameSpy).toHaveBeenCalledWith("wt-2", "my other name");
      });
    });

    it("3.T5 — collapsed rail: renders no worktree rows, so there is nothing to rename", async () => {
      render(
        <MemoryRouter>
          <Harness api={api}>
            <LeftSidebar api={api} collapsed />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("button", { name: /Proj A — agents and worktrees/i });
      expect(document.querySelector(".tree-row--worktree")).toBeNull();
      expect(screen.queryByLabelText("Rename")).toBeNull();
    });

    it("does not render a 'Rename' item in the worktree ⋯ menu", async () => {
      const localApi = createMockApi();
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const wtRow = (await screen.findByRole("link", { name: /Open worktree wt-1/i })).closest(".tree-row")!;
      const wtTrigger = wtRow.querySelector("[data-wt-menu-trigger]")! as HTMLElement;
      await user.click(wtTrigger);
      expect(await screen.findByRole("menuitem", { name: /pin to top/i })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: /^rename$/i })).toBeNull();
    });

    // ─── Finding 1 regression (pinned rows are MIRRORED, not moved) ────────
    // Pinned worktrees/direct-sessions render simultaneously in the "Pinned"
    // section AND the regular project tree. Keying the inline-rename state
    // only by {kind, id} made double-clicking either copy flip BOTH into
    // edit mode — the second mount's autoFocus stole focus from the first,
    // firing its onBlur and committing a rename with the UNEDITED value.
    it("double-clicking a PINNED worktree row opens only the pinned input, not the mirrored tree-row copy", async () => {
      const localApi = createMockApi();
      const renameSpy = vi.spyOn(localApi, "renameWorktree");
      await localApi.pinWorktree("wt-1");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });

      const pinnedLink = screen.getByRole("link", { name: /Open pinned worktree wt-1/i });
      const pinnedRow = pinnedLink.closest(".tree-row")! as HTMLElement;
      const treeLink = screen.getByRole("link", { name: /^Open worktree wt-1$/i });
      const treeRow = treeLink.closest(".tree-row")! as HTMLElement;

      fireEvent.doubleClick(pinnedRow);

      // Exactly one input renders — inside the pinned row, not the tree row.
      const inputs = screen.getAllByLabelText("Rename");
      expect(inputs).toHaveLength(1);
      expect(pinnedRow.contains(inputs[0]!)).toBe(true);
      expect(treeRow.contains(inputs[0]!)).toBe(false);
      expect(within(treeRow).queryByLabelText("Rename")).toBeNull();

      // The mirrored copy never mounted a second autoFocus input, so no
      // focus-fight blur ever commits an unedited rename.
      expect(renameSpy).not.toHaveBeenCalled();
    });

    it("double-clicking a PINNED direct-session row opens only the pinned input, not the mirrored tree-row copy", async () => {
      const localApi = createMockApi();
      const renameSpy = vi.spyOn(localApi, "renameSession");
      const user = userEvent.setup();
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      // Use the mock api's own createDirectSession (registers the session in
      // its backing store) rather than the raw `emitDirectAgent` WS-event
      // helper, so the subsequent `pinSession` call can find it.
      const sess = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "pin mirror session",
      });
      await pinSessionAndSync(localApi, sess.id);

      await screen.findByRole("region", { name: /^pinned$/i });
      const pinnedLink = await screen.findByRole("link", {
        name: /Open pinned direct session pin mirror session/i,
      });
      const pinnedRow = pinnedLink.closest(".tree-row")! as HTMLElement;
      await screen.findByRole("button", { name: /Collapse direct agents/i });
      const treeLink = screen.getByRole("link", { name: /^Open direct session pin mirror session$/i });
      const treeRow = treeLink.closest(".tree-row")! as HTMLElement;

      fireEvent.doubleClick(pinnedRow);

      const inputs = screen.getAllByLabelText("Rename");
      expect(inputs).toHaveLength(1);
      expect(pinnedRow.contains(inputs[0]!)).toBe(true);
      expect(within(treeRow).queryByLabelText("Rename")).toBeNull();

      await user.type(inputs[0]!, "-renamed{Enter}");
      await waitFor(() => {
        expect(renameSpy).toHaveBeenCalledWith(sess.id, "pin mirror session-renamed");
      });
    });

    it("double-clicking the TREE copy of a pinned worktree opens only the tree input, not the pinned copy", async () => {
      const localApi = createMockApi();
      const renameSpy = vi.spyOn(localApi, "renameWorktree");
      await localApi.pinWorktree("wt-1");
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("region", { name: /^pinned$/i });

      const pinnedLink = screen.getByRole("link", { name: /Open pinned worktree wt-1/i });
      const pinnedRow = pinnedLink.closest(".tree-row")! as HTMLElement;
      const treeLink = screen.getByRole("link", { name: /^Open worktree wt-1$/i });
      const treeRow = treeLink.closest(".tree-row")! as HTMLElement;

      fireEvent.doubleClick(treeRow);

      const inputs = screen.getAllByLabelText("Rename");
      expect(inputs).toHaveLength(1);
      expect(treeRow.contains(inputs[0]!)).toBe(true);
      expect(within(pinnedRow).queryByLabelText("Rename")).toBeNull();
      expect(renameSpy).not.toHaveBeenCalled();
    });

    // ─── Finding 2 regression — the rename input must carry a dedicated
    // `*__rename-input` class that CSS raises above the full-bleed
    // `.wt-row__stretch-link` anchor (z-index 1), so a click to place the
    // caret lands in the input, not on the anchor. jsdom in this suite does
    // not evaluate the external stylesheet's cascade (LeftSidebar.tsx never
    // imports `workspace.css` itself — see `vitest.config.ts`, no `css: true`),
    // so this asserts the structural half (the class is actually applied to
    // every render site) — the CSS half (`position: relative; z-index: 2` on
    // `.wt-row__rename-input`/`.pinned-row__rename-input`/
    // `.direct-session__rename-input` in `src/styles/workspace.css`) is
    // reviewed alongside this fix and matches `.wt-row__trail`'s own z-index-2
    // treatment for the same anchor-overlay problem.
    it("the inline rename input carries a *__rename-input class at every render site", async () => {
      const localApi = createMockApi();
      const user = userEvent.setup();
      await localApi.pinWorktree("wt-1");
      const sess = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "class check session",
      });
      await pinSessionAndSync(localApi, sess.id);
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );

      // Tree worktree row
      const treeWtLink = await screen.findByRole("link", { name: /^Open worktree wt-1$/i });
      const treeWtRow = treeWtLink.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(treeWtRow);
      expect((await screen.findByLabelText("Rename")).className).toContain("wt-row__rename-input");
      fireEvent.keyDown(screen.getByLabelText("Rename"), { key: "Escape" });

      // Pinned worktree row
      const pinnedWtLink = screen.getByRole("link", { name: /Open pinned worktree wt-1/i });
      const pinnedWtRow = pinnedWtLink.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(pinnedWtRow);
      expect((await screen.findByLabelText("Rename")).className).toContain("pinned-row__rename-input");
      fireEvent.keyDown(screen.getByLabelText("Rename"), { key: "Escape" });

      // Tree direct-session row
      await screen.findByRole("button", { name: /Collapse direct agents/i });
      const treeSessLink = screen.getByRole("link", { name: /^Open direct session class check session$/i });
      const treeSessRow = treeSessLink.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(treeSessRow);
      expect((await screen.findByLabelText("Rename")).className).toContain("direct-session__rename-input");
      fireEvent.keyDown(screen.getByLabelText("Rename"), { key: "Escape" });

      // Pinned direct-session row
      const pinnedSessLink = await screen.findByRole("link", {
        name: /Open pinned direct session class check session/i,
      });
      const pinnedSessRow = pinnedSessLink.closest(".tree-row")! as HTMLElement;
      fireEvent.doubleClick(pinnedSessRow);
      expect((await screen.findByLabelText("Rename")).className).toContain("pinned-row__rename-input");
    });

    // ─── Finding 4 regression — a double-click's SECOND click (event.detail
    // === 2) must not navigate the row's <Link>, since preventDefault() in
    // an onDoubleClick handler fires too late (click already dispatched). ──
    it("the second click of a double-click does not trigger the row's navigation onClick", async () => {
      const localApi = createMockApi();
      const user = userEvent.setup();
      // isMobile: true — this is the concretely-bad case from Finding 4: the
      // pinned direct-session Link's onClick calls setMobileSidebarOpen(false)
      // only when isMobile, so the regression only reproduces under this prop.
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} isMobile />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      const sess = await localApi.createDirectSession({
        target: "direct",
        projectId: "proj-a",
        type: "agent",
        name: "detail check session",
      });
      await pinSessionAndSync(localApi, sess.id);
      await screen.findByRole("region", { name: /^pinned$/i });

      const setMobileSidebarOpen = useWorkspaceStore.getState().setMobileSidebarOpen;
      const spy = vi.fn(setMobileSidebarOpen);
      act(() => {
        useWorkspaceStore.setState({ setMobileSidebarOpen: spy, mobileSidebarOpen: true });
      });

      const pinnedLink = await screen.findByRole("link", {
        name: /Open pinned direct session detail check session/i,
      });

      // Fire the click sequence directly on the <Link> element, not the row
      // — in production the full-bleed `.wt-row__stretch-link` overlay is the
      // actual DOM element a real mouse click hits (z-index 1 above normal
      // flow content), and the row only sees the events via bubbling/capture.
      // userEvent.dblClick dispatches the full click/click/dblclick sequence
      // with correct `event.detail` values (1, then 2), unlike two separate
      // fireEvent.click calls.
      await user.dblClick(pinnedLink);

      // The FIRST click (detail 1) is a legitimate plain click and is
      // expected to fire the Link's onClick once. Without the fix, the
      // SECOND click (detail 2) — which is really the first half of a
      // double-click gesture — would fire it a second time; with the fix,
      // the row's onClickCapture intercepts (preventDefault/stopPropagation)
      // any click with detail > 1 before it reaches the Link's onClick.
      expect(spy).toHaveBeenCalledTimes(1);
      // The dblclick still bubbles from the Link up to the row and opens
      // the rename input as normal.
      expect(await screen.findByLabelText("Rename")).toBeInTheDocument();
    });
  });
});

// --- Phase 3b: global Workspaces section (agent-interaction-workspaces/
// 04-workspaces, Decision 6) ---
describe("LeftSidebar - global Workspaces section", () => {
  const api = createMockApi();

  const workspaceDocs = {
    "doc-other-wt": {
      id: "doc-other-wt",
      name: "Created elsewhere",
      contextKey: "wt-2", // NOT the active worktree
      mode: "free" as const,
      tiles: [],
      tree: null,
      freeRects: {},
    },
    "doc-no-wt": {
      id: "doc-no-wt",
      name: "Created with nothing active",
      contextKey: "", // simulates a doc saved with no active worktree at creation time
      mode: "free" as const,
      tiles: [],
      tree: null,
      freeRects: {},
    },
  };

  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeProjectId: "proj-a",
      activeWorktreeId: "wt-1", // active worktree differs from BOTH docs' contextKey
      activeSessionId: "sess-main",
      sessionStates: {},
      lastSessionByWorktree: {},
      diffScopeByWorktree: {},
      hideInactiveWorktrees: false,
      recentHidden: true,
      workspaceDocs,
    });
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
  });

  it("3b.T1 — lists a saved workspace regardless of which worktree (or none) created it or is active", async () => {
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByText("Created elsewhere")).toBeInTheDocument();
      expect(screen.getByText("Created with nothing active")).toBeInTheDocument();
    });
  });

  it("still lists both workspaces with NO active worktree at all (dashboard)", async () => {
    useWorkspaceStore.setState({ activeWorktreeId: null });
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByText("Created elsewhere")).toBeInTheDocument();
      expect(screen.getByText("Created with nothing active")).toBeInTheDocument();
    });
  });

  it("3b.T2 — clicking a workspace row navigates to /workspaces/<id> without mutating activeWorktreeId", async () => {
    const user = userEvent.setup();
    // A sibling location-reporter inside the same Router context observes the
    // navigation (useNavigate mutates Router-internal history; there's no
    // other Router-agnostic way to assert the URL actually changed).
    function LocationProbe() {
      const location = useLocation();
      return <div data-testid="location-probe">{location.pathname}</div>;
    }
    render(
      <MemoryRouter initialEntries={["/worktree/wt-1"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
        <LocationProbe />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("location-probe").textContent).toBe("/worktree/wt-1");

    const row = await screen.findByText("Created elsewhere");
    await user.click(row);

    expect(screen.getByTestId("location-probe").textContent).toBe("/workspaces/doc-other-wt");
    // setActiveWorkspace (the old per-worktree pointer mechanism) must NOT be
    // invoked by this click anymore — Decision 4 moved this to routing.
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
    expect(useWorkspaceStore.getState().layoutByWorktree["wt-1"]?.activeWorkspaceId ?? null).toBeNull();
  });

  // ─── Phase 5 — sidebar wiring (project-home-workspace) ───────────────────
  describe("Phase 5 — sidebar wiring", () => {
    /** A sibling location-reporter inside the same Router context observes
     *  the navigation (there's no Router-agnostic way to assert the URL). */
    function LocationProbe() {
      const location = useLocation();
      return <div data-testid="location-probe">{location.pathname}</div>;
    }

    function emitDirectSession(localApi: MockApi, id: string, name: string) {
      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: id,
          worktreeId: null,
          projectId: "proj-a",
          sessionType: "agent",
          snapshot: {
            id,
            worktreeId: null,
            projectId: "proj-a",
            modeId: "mode-1",
            type: "agent",
            name,
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: `tm-${id}`,
            createdAt: new Date().toISOString(),
          },
        });
      });
    }

    it("5.T1 — clicking a direct-agent row navigates to /project/:projectId/:id and highlights that row", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
          <LocationProbe />
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      emitDirectSession(localApi, "proj-a-d1", "direct agent one");

      await screen.findByRole("button", { name: /Collapse direct agents/i });
      const link = await screen.findByRole("link", { name: /Open direct session direct agent one/i });
      expect(link).toHaveAttribute("href", "/project/proj-a/proj-a-d1");
      await user.click(link);

      expect(screen.getByTestId("location-probe").textContent).toBe("/project/proj-a/proj-a-d1");
      const row = link.closest(".tree-row")! as HTMLElement;
      expect(row).toHaveAttribute("data-active", "true");
    });

    it("5.T2 — project name link navigates to /project/:id; folder icon only toggles (no navigation)", async () => {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
          <LocationProbe />
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      expect(screen.getByTestId("location-probe").textContent).toBe("/");

      // Folder icon: toggles worktrees, must NOT navigate.
      await user.click(screen.getByRole("button", { name: /(Expand|Collapse) project Proj A/i }));
      expect(screen.getByTestId("location-probe").textContent).toBe("/");

      // Name link: navigates to the project workspace. Item 5: this is now a
      // full-row `.wt-row__stretch-link` (same pattern as direct-session/
      // draft rows) rather than a link wrapping only the name text, so a tap
      // anywhere in the row's hit area — not just the text glyphs — reaches
      // it (jsdom can't verify pixel geometry; the real fix is confirmed by
      // hand in the sandbox — see plan-04's Verify section).
      const nameLink = await screen.findByRole("link", { name: /Open project Proj A/i });
      expect(nameLink).toHaveAttribute("href", "/project/proj-a");
      expect(nameLink).toHaveClass("wt-row__stretch-link");
      await user.click(nameLink);
      expect(screen.getByTestId("location-probe").textContent).toBe("/project/proj-a");
    });

    it("5.T3 — project row is keyboard-reachable; Enter navigates to the project Overview", async () => {
      // The stretch-link is tabIndex={-1} (full-row mouse overlay, like every
      // other row), so the project row itself carries the keyboard route —
      // role="button" + tabIndex={0}, Enter/Space activates — mirroring the
      // worktree rows. Regression: without it there was no keyboard path to a
      // project's Overview tab.
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
          <LocationProbe />
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      const nameLink = await screen.findByRole("link", { name: /Open project Proj A/i });
      const row = nameLink.closest(".tree-row--project")! as HTMLElement;
      expect(row).toHaveAttribute("role", "button");
      expect(row).toHaveAttribute("tabindex", "0");
      expect(screen.getByTestId("location-probe").textContent).toBe("/");

      // Enter on the focused row navigates to the project Overview.
      fireEvent.keyDown(row, { key: "Enter" });
      expect(screen.getByTestId("location-probe").textContent).toBe("/project/proj-a");
    });

    it("on desktop, sidebar '+' → 'Agent in project folder' opens the full screen with the worktree off, not a dialog", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      const draftSpy = vi.spyOn(localApi, "createDraftSession");
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      await user.click(screen.getByRole("button", { name: "New session in Proj A" }));
      await user.click(await screen.findByRole("menuitem", { name: "Agent in project folder" }));

      await waitFor(() =>
        expect(draftSpy).toHaveBeenCalledWith({
          target: "direct",
          projectId: "proj-a",
          type: "agent",
          draftConfig: { entryPoint: "direct", channel: "json", useWorktree: false },
        }),
      );
      expect(useWorkspaceStore.getState().appDialog).toBeNull();
    });

    it.each([
      ["a phone", true, "/", undefined],
      ["a folder of the focused project", false, "/project/proj-a?dir=src", "src"],
    ])("with a project focused, 'New agent' starts in it (%s)", async (_name, isMobile, path, dir) => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      const draftSpy = vi.spyOn(localApi, "createDraftSession");
      useWorkspaceStore.setState({ sidebarFocusProjectId: "proj-a" });
      render(
        <MemoryRouter initialEntries={[path]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} isMobile={isMobile} />
          </Harness>
        </MemoryRouter>,
      );
      await user.click(await screen.findByRole("button", { name: "New agent" }));
      await waitFor(() => expect(draftSpy).toHaveBeenCalled());
      expect(draftSpy.mock.calls[0]![0]).toMatchObject({ target: "direct", projectId: "proj-a" });
      expect((draftSpy.mock.calls[0]![0].draftConfig as { dir?: string }).dir).toBe(dir);
      useWorkspaceStore.setState({ sidebarFocusProjectId: null });
    });

    it("5.T4 — terminating the direct agent currently being viewed navigates to /project/:projectId, not /", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
      try {
        render(
          <MemoryRouter initialEntries={["/project/proj-a/proj-a-d4"]}>
            <Harness api={localApi}>
              <LeftSidebar api={localApi} />
            </Harness>
            <LocationProbe />
          </MemoryRouter>,
        );
        await screen.findByText("Proj A");
        emitDirectSession(localApi, "proj-a-d4", "viewed direct agent");

        const trigger = await screen.findByRole("button", { name: /Session actions for viewed direct agent/i });
        await user.click(trigger);
        await user.click(await screen.findByRole("menuitem", { name: /^Terminate agent…$/i }));
        await user.click(await screen.findByRole("button", { name: /^Terminate agent$/i }));

        await waitFor(() => {
          expect(screen.getByTestId("location-probe").textContent).toBe("/project/proj-a");
        });
      } finally {
        alertSpy.mockRestore();
      }
    });

    it("5.T5 — a worktree row opens the worktree's main agent", async () => {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
          <LocationProbe />
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /Open worktree wt-2/i });
      expect(link).toHaveAttribute("href", "/worktree/wt-2/sess-wt2-main");
      await user.click(link);
      expect(screen.getByTestId("location-probe").textContent).toBe("/worktree/wt-2/sess-wt2-main");
    });
  });

  describe("Phase 4 — sidebar search", () => {
    it("4.T1 — typing a query expands groups and narrows to matches across sections", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.setState({
        workspaceDocs: {
          "ws-1": { id: "ws-1", name: "Alpha Workspace", contextKey: "proj-a", mode: "free" as const, tiles: [], tree: null, freeRects: {} },
          "ws-2": { id: "ws-2", name: "Beta Workspace", contextKey: "proj-a", mode: "free" as const, tiles: [], tree: null, freeRects: {} },
        },
      });

      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );

      // Wait for projects and worktrees to render
      await screen.findByRole("link", { name: /Open worktree wt-1/i });
      expect(screen.getByRole("link", { name: /Open worktree wt-2/i })).toBeInTheDocument();
      expect(screen.getByText("Alpha Workspace")).toBeInTheDocument();
      expect(screen.getByText("Beta Workspace")).toBeInTheDocument();

      // Collapse Proj A initially
      const projToggle = screen.getByRole("button", { name: /(Expand|Collapse) project Proj A/i });
      await user.click(projToggle);
      expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();

      // Now type into the search input
      const searchInput = screen.getByRole("textbox", { name: /Search sidebar/i });
      await user.type(searchInput, "wt-1");

      // Group Proj A is force-expanded and only matching worktree wt-1 is shown
      expect(screen.getByRole("link", { name: /Open worktree wt-1/i })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /Open worktree wt-2/i })).toBeNull();

      // Workspaces that don't match are filtered out
      expect(screen.queryByText("Alpha Workspace")).toBeNull();
      expect(screen.queryByText("Beta Workspace")).toBeNull();
      expect(screen.getByText("No matching workspaces")).toBeInTheDocument();

      // Search for workspace
      await user.clear(searchInput);
      await user.type(searchInput, "alpha");
      expect(screen.getByText("Alpha Workspace")).toBeInTheDocument();
      expect(screen.queryByText("Beta Workspace")).toBeNull();
      expect(screen.getByText("No matching projects or sessions")).toBeInTheDocument();
    });

    it("4.T2 — clearing the query restores the exact pre-search expand/collapse state", async () => {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={api}>
            <LeftSidebar api={api} />
          </Harness>
        </MemoryRouter>,
      );

      await screen.findByRole("link", { name: /Open worktree wt-1/i });

      // Collapse Proj A before searching
      const projToggle = screen.getByRole("button", { name: /(Expand|Collapse) project Proj A/i });
      await user.click(projToggle);
      expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();

      const searchInput = screen.getByRole("textbox", { name: /Search sidebar/i });
      await user.type(searchInput, "wt-1");

      // While search is active, Proj A is force-expanded and wt-1 is visible
      expect(screen.getByRole("link", { name: /Open worktree wt-1/i })).toBeInTheDocument();

      // Clear via clear button
      const clearBtn = screen.getByRole("button", { name: /Clear search/i });
      await user.click(clearBtn);

      // Pre-search state restored: Proj A was collapsed, so it is collapsed again
      expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();
      expect(searchInput).toHaveValue("");
    });
  });

  describe("Chevron tapping and collapsible direct/worktree agents (Requirements 1, 2, 3)", () => {
    it("Requirement 1 — direct agents has dropdown chevron, is open by default, and collapses on tap", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      // Emit two direct agent sessions
      act(() => {
        localApi.__test.emit({
          type: "session:created",
          sessionId: "d1",
          worktreeId: null,
          projectId: "proj-a",
          sessionType: "agent",
          snapshot: {
            id: "d1",
            worktreeId: null,
            projectId: "proj-a",
            modeId: "mode-1",
            type: "agent",
            name: "Agent One",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "tm-d1",
            createdAt: new Date().toISOString(),
          },
        });
        localApi.__test.emit({
          type: "session:created",
          sessionId: "d2",
          worktreeId: null,
          projectId: "proj-a",
          sessionType: "agent",
          snapshot: {
            id: "d2",
            worktreeId: null,
            projectId: "proj-a",
            modeId: "mode-1",
            type: "agent",
            name: "Agent Two",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "tm-d2",
            createdAt: new Date().toISOString(),
          },
        });
      });

      // 1. Shows "2 direct agents" row with chevron
      const directHeader = await screen.findByRole("button", { name: /Collapse direct agents/i });
      expect(directHeader).toHaveTextContent("2 direct agents");

      // 2. Open by default: the sessions are rendered without a tap
      const agentOneLink = await screen.findByRole("link", { name: /Open direct session Agent One/i });
      expect(agentOneLink).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /Open direct session Agent Two/i })).toBeInTheDocument();
      // Direct agent rows render the mode icon
      expect(agentOneLink.closest(".tree-row")!.querySelector(".mode-icon")).toBeInTheDocument();

      // 3. Tapping again should collapse it
      const collapseTrigger = screen.getByRole("button", { name: /Collapse direct agents/i });
      await user.click(collapseTrigger);
      expect(screen.queryByRole("link", { name: /Open direct session Agent One/i })).toBeNull();
      await user.click(screen.getByRole("button", { name: /Expand direct agents/i }));
      expect(screen.getByRole("link", { name: /Open direct session Agent One/i })).toBeInTheDocument();
    });

    it("a worktree lists its agents only while selected and only with more than one", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      const agentRow = () => screen.queryByRole("link", { name: /Open session agent-2/i });
      expect(agentRow()).toBeNull();

      const wt1 = screen.getByRole("link", { name: /^Open worktree wt-1$/i });
      await user.click(wt1);
      await waitFor(() => expect(agentRow()).toBeInTheDocument());
      // Selecting it again does not fold it: there is no manual toggle.
      await user.click(wt1);
      expect(agentRow()).toBeInTheDocument();

      // wt-2 has one agent: selecting it shows no list, and wt-1 folds.
      await user.click(screen.getByRole("link", { name: /^Open worktree wt-2$/i }));
      await waitFor(() => expect(screen.queryByRole("link", { name: /Open session/i })).toBeNull());
    });

    it("a \"New subagent\" draft has a row under its parent while it is open, and after that while it has text", async () => {
      const user = userEvent.setup();
      const base = {
        modeId: null,
        type: "agent" as const,
        isMain: false,
        state: "idle" as const,
        lifecycleState: "idle" as const,
        createdAt: new Date().toISOString(),
      };
      const localApi = createMockApi({
        sessions: [
          { ...base, id: "in-wt", name: "only-agent", worktreeId: "wt-1", projectId: "proj-a", tmuxName: "a", sortOrder: 1 },
          { ...base, id: "in-dir", name: "dir-agent", worktreeId: "wt-1", projectId: "proj-a", tmuxName: "b", sortOrder: 2, dir: "docs" },
          { ...base, id: "direct", name: "direct-agent", worktreeId: null, projectId: "proj-a", tmuxName: "c", sortOrder: 3 },
        ],
      });
      ensureDraftTextSync(localApi);
      let go!: ReturnType<typeof useNavigate>;
      let at = "";
      function Nav() {
        go = useNavigate();
        at = useLocation().pathname;
        return null;
      }
      render(
        <MemoryRouter initialEntries={["/draft/subagent/in-wt"]}>
          <Nav />
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const rows = () => [...document.querySelectorAll(".draft-row__label")].map((e) => e.textContent);
      // Its parent is the worktree's only root agent: the draft alone makes the worktree list its agents.
      await waitFor(() => expect(rows()).toEqual(["New subagent…"]));
      expect(document.querySelector(".draft-row")).toHaveAttribute("data-active", "true");

      for (const id of ["in-dir", "direct"]) {
        act(() => go(`/draft/subagent/${id}`));
        await waitFor(() => expect(document.querySelector(`.draft-row a[href="/draft/subagent/${id}"]`)).toBeInTheDocument());
        expect(rows()).toHaveLength(1); // the untouched one before it is gone
      }

      act(() => setDraftText(localApi, subagentDraftScope("direct"), "Check the docs links"));
      expect(rows()).toEqual(["Check the docs links"]);
      act(() => go("/"));
      expect(rows()).toEqual(["Check the docs links"]);

      act(() => go("/draft/subagent/direct"));
      await user.click(screen.getByTitle("Discard draft"));
      await user.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(rows()).toEqual([]));
      expect(at).toBe("/project/proj-a/direct");
      expect(readDraftText(localApi, subagentDraftScope("direct"))).toBe("");
    });

    it("a worktree folds as soon as the address leaves it, even while the stored selection lags", async () => {
      const localApi = createMockApi();
      useWorkspaceStore.setState({ activeWorktreeId: "wt-1" });
      render(
        <MemoryRouter initialEntries={["/worktree/wt-2"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByRole("link", { name: /^Open worktree wt-1$/i });
      expect(screen.queryByRole("link", { name: /Open session agent-2/i })).toBeNull();
    });

    it("a folder lists its agents only while selected and only with more than one", async () => {
      const agent = (name: string, dir: string, sortOrder: number) => ({
        id: `sess-${name}`,
        worktreeId: "wt-1",
        projectId: "proj-a",
        modeId: null,
        type: "agent" as const,
        name,
        isMain: false,
        state: "idle" as const,
        lifecycleState: "idle" as const,
        tmuxName: `sess-${name}`,
        createdAt: new Date().toISOString(),
        sortOrder,
        dir,
      });
      const localApi = createMockApi({
        sessions: [agent("lone-agent", "solo", 1), agent("pair-a", "pair", 2), agent("pair-b", "pair", 3)],
      });
      const at = (dir: string) =>
        render(
          <MemoryRouter initialEntries={[`/worktree/wt-1?dir=${dir}`]}>
            <Harness api={localApi}>
              <LeftSidebar api={localApi} />
            </Harness>
          </MemoryRouter>,
        );
      const link = (name: string) => screen.queryByRole("link", { name: `Open session ${name}` });

      const solo = at("solo");
      await screen.findByRole("button", { name: "Folder /solo" });
      expect(screen.getByRole("button", { name: "Folder /solo" })).not.toHaveAttribute("aria-expanded");
      expect(link("lone-agent")).toBeNull();
      expect(link("pair-a")).toBeNull();
      solo.unmount();

      at("pair");
      await waitFor(() => expect(link("pair-a")).toBeInTheDocument());
      expect(link("pair-b")).toBeInTheDocument();
      expect(link("lone-agent")).toBeNull();
    });

    it("a first tap leaves a project folded through its landing; opening an agent there afterwards unfolds it", async () => {
      let go!: ReturnType<typeof useNavigate>;
      function Nav() {
        go = useNavigate();
        return null;
      }
      const user = userEvent.setup();
      localStorage.setItem("sidebar:openProj", "[]");
      useWorkspaceStore.setState({ projectClickBehaviour: "dashboard", activeProjectId: null, activeSessionId: null });
      const localApi = createMockApi();
      render(
        <MemoryRouter initialEntries={["/"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
          <Nav />
        </MemoryRouter>,
      );
      await user.click(await screen.findByRole("link", { name: /Open project Proj A/i }));
      expect(screen.queryByRole("link", { name: /^Open worktree wt-1$/i })).toBeNull();
      // The redirect onto the agent the window was last on, as `useBaseBridge` does it.
      act(() => go("/project/proj-a/sess-main", { replace: true }));
      expect(screen.queryByRole("link", { name: /^Open worktree wt-1$/i })).toBeNull();
      // A selection the user makes, even one that only replaces the URL (a tab of the base).
      fireEvent.pointerDown(window);
      act(() => {
        useWorkspaceStore.setState({ activeProjectId: "proj-a", activeSessionId: "sess-main" });
        go("/project/proj-a/sess-main", { replace: true });
      });
      expect(await screen.findByRole("link", { name: /^Open worktree wt-1$/i })).toBeInTheDocument();
    });

    it("Requirement 3 — entire project folder closes when tapping selected project again, while folder icon only collapses/opens without selection", async () => {
      function LocationProbe() {
        const location = useLocation();
        return <div data-testid="loc">{location.pathname}</div>;
      }
      const user = userEvent.setup();
      const localApi = createMockApi();
      render(
        <MemoryRouter initialEntries={["/project/proj-a"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
          <LocationProbe />
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      expect(screen.getByTestId("loc").textContent).toBe("/project/proj-a");

      // Proj A is selected and open, its worktree wt-1 is visible
      expect(screen.getByRole("link", { name: /^Open worktree wt-1$/i })).toBeInTheDocument();

      // Tapping the selected project row again closes the entire project folder
      const projLink = screen.getByRole("link", { name: /Open project Proj A/i });
      await user.click(projLink);

      // Worktrees are now closed
      expect(screen.queryByRole("link", { name: /^Open worktree wt-1$/i })).toBeNull();
      // Still on /project/proj-a
      expect(screen.getByTestId("loc").textContent).toBe("/project/proj-a");

      // Tapping it again re-opens the project folder
      await user.click(projLink);
      expect(await screen.findByRole("link", { name: /^Open worktree wt-1$/i })).toBeInTheDocument();

      // Tapping folder icon toggles open/close without selecting
      const folderBtn = screen.getByRole("button", { name: /(Expand|Collapse) project Proj A/i });
      const pointerDownEvent = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
      const stopSpy = vi.spyOn(pointerDownEvent, "stopPropagation");
      folderBtn.dispatchEvent(pointerDownEvent);
      expect(stopSpy).toHaveBeenCalled();

      await user.click(folderBtn);
      expect(screen.queryByRole("link", { name: /^Open worktree wt-1$/i })).toBeNull();
      // Still on /project/proj-a (not altered or re-navigated)
      expect(screen.getByTestId("loc").textContent).toBe("/project/proj-a");
    });

    it("tapping the selected project with a file tab in front shows its dashboard before folding it", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      const ref = { kind: "project" as const, id: "proj-a", dir: "" };
      render(
        <MemoryRouter initialEntries={["/project/proj-a"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const worktree = await screen.findByRole("link", { name: /^Open worktree wt-1$/i });
      _bindBaseLayoutApi(localApi);
      act(() => void _watchBase(ref));
      await waitFor(() => expect(getFocusedTab(ref)).not.toBeNull());
      const file = fileTab({ kind: "project", id: "proj-a" }, "README.md");
      act(() => {
        useBaseLayoutStore.getState().applyOp(ref, addTab(file));
        useBaseLayoutStore.getState().activateTab(ref, file.id);
      });
      expect(getFocusedTab(ref)?.id).toBe(file.id);

      const projLink = screen.getByRole("link", { name: /Open project Proj A/i });
      await user.click(projLink);
      expect(getFocusedTab(ref)?.id).toBe("dashboard");
      expect(worktree).toBeInTheDocument();
      await user.click(projLink);
      expect(screen.queryByRole("link", { name: /^Open worktree wt-1$/i })).toBeNull();
      _bindBaseLayoutApi(null);
      _resetBaseLayouts();
    });

    it("Requirement 4 — clicking an agent row inside a worktree selects the worktree and session", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      render(
        <MemoryRouter initialEntries={["/worktree/wt-1"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      // Expand wt-1's agents
      const wt1Link = screen.getByRole("link", { name: /^Open worktree wt-1$/i });
      await user.click(wt1Link);

      const agent2Link = await screen.findByRole("link", { name: /Open session agent-2/i });
      await user.click(agent2Link);

      expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
      expect(useWorkspaceStore.getState().activeSessionId).toBe("sess-agent2");
    });

    it("tapping 3 dots for an agent item near the bottom of the window positions the popup above the trigger without overflowing", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi();
      render(
        <MemoryRouter initialEntries={["/worktree/wt-1"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");

      // Expand wt-1's agents
      const wt1Link = screen.getByRole("link", { name: /^Open worktree wt-1$/i });
      await user.click(wt1Link);

      const agent2Link = await screen.findByRole("link", { name: /Open session agent-2/i });
      const row = agent2Link.closest(".tree-row") as HTMLElement;
      const trigger = row.querySelector("[data-sess-menu-trigger]") as HTMLElement;
      expect(trigger).toBeTruthy();

      // Mock trigger bounding rect near the bottom (window height 800, trigger top 750, bottom 778)
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
        top: 750,
        bottom: 778,
        left: 200,
        right: 228,
        width: 28,
        height: 28,
        x: 200,
        y: 750,
        toJSON: () => {},
      });

      await user.click(trigger);

      const menu = await screen.findByRole("menu", { name: /Session actions/i });
      expect(menu).toBeInTheDocument();
      // Since it's near the bottom (750), top should be flipped above 750, not below 778
      const top = parseInt(menu.style.top, 10);
      expect(top).toBeLessThan(750);
      expect(top).toBeGreaterThanOrEqual(8);
    });
  });

  describe("superseded sessions visibility", () => {
    const rollupSessions = (
      liveState: "done" | "idle" | "working" | "waiting_for_human",
      oldState: "exited" | "working",
    ) => [
      {
        id: "sess-live",
        worktreeId: "wt-1",
        projectId: "proj-a",
        modeId: null,
        type: "agent" as const,
        name: "live-agent",
        isMain: true,
        state: liveState,
        lifecycleState: liveState,
        tmuxName: "sess-live",
        createdAt: new Date().toISOString(),
        sortOrder: 1,
        supersededBy: null,
      },
      {
        id: "sess-old",
        worktreeId: "wt-1",
        projectId: "proj-a",
        modeId: null,
        type: "agent" as const,
        name: "old-agent",
        isMain: false,
        state: oldState,
        lifecycleState: oldState,
        tmuxName: "sess-old",
        createdAt: new Date(0).toISOString(),
        sortOrder: 2,
        supersededBy: "sess-live",
      },
    ];

    it("2.T3 — hides a worktree under Hide done when only a superseded exited row is not done", async () => {
      useWorkspaceStore.setState({ hideInactiveWorktrees: true });
      const localApi = createMockApi({ sessions: rollupSessions("done", "exited") });
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      await screen.findByText("Proj A");
      await waitFor(() => expect(useServerStore.getState().loaded).toBe(true));
      expect(screen.queryByRole("link", { name: /^Open worktree wt-1$/i })).toBeNull();
    });

    it("2.T3 — positive control: same data with Hide done off renders the worktree link", async () => {
      useWorkspaceStore.setState({ hideInactiveWorktrees: false });
      const localApi = createMockApi({ sessions: rollupSessions("done", "exited") });
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      expect(await screen.findByRole("link", { name: /^Open worktree wt-1$/i })).toBeInTheDocument();
    });

    it("2.T3 — worktree dot shows the replacement's status, not the superseded row's", async () => {
      const localApi = createMockApi({ sessions: rollupSessions("idle", "working") });
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /^Open worktree wt-1$/i });
      const row = link.closest(".tree-row") as HTMLElement;
      // Idle draws no badge at all.
      expect(within(row).queryByLabelText("status: working")).toBeNull();
    });

    it("a working worktree dot names the agent driving it (tooltip + label), never a superseded row", async () => {
      const localApi = createMockApi({ sessions: rollupSessions("working", "working") });
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /^Open worktree wt-1$/i });
      const row = link.closest(".tree-row") as HTMLElement;
      const dot = within(row).getByLabelText("status: working: live-agent");
      expect(dot.closest(".rg")).toHaveAttribute("title", "working: live-agent");
      expect(row.textContent).not.toContain("old-agent");
    });

    it("a non-working worktree dot names nobody", async () => {
      const localApi = createMockApi({ sessions: rollupSessions("waiting_for_human", "exited") });
      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );
      const link = await screen.findByRole("link", { name: /^Open worktree wt-1$/i });
      const row = link.closest(".tree-row") as HTMLElement;
      const dot = within(row).getByLabelText("status: waiting_for_human");
      expect(dot.closest(".rg")).not.toHaveAttribute("title");
    });

    it("renders only the live agent when a worktree has a live agent and a superseded agent", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi({
        sessions: [
          {
            id: "sess-live",
            worktreeId: "wt-1",
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "live-agent",
            isMain: true,
            state: "working",
            lifecycleState: "working",
            tmuxName: "sess-live",
            createdAt: new Date().toISOString(),
            sortOrder: 1,
            supersededBy: null,
          },
          {
            id: "sess-superseded",
            worktreeId: "wt-1",
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "old-agent",
            isMain: false,
            state: "done",
            lifecycleState: "done",
            tmuxName: "sess-superseded",
            createdAt: new Date(0).toISOString(),
            sortOrder: 2,
            supersededBy: "sess-live",
          },
          {
            id: "sess-second",
            worktreeId: "wt-1",
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "second-agent",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "sess-second",
            createdAt: new Date().toISOString(),
            sortOrder: 3,
          },
        ],
      });

      render(
        <MemoryRouter initialEntries={["/worktree/wt-1"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );

      await screen.findByText("Proj A");
      const wt1Link = screen.getByRole("link", { name: /^Open worktree wt-1$/i });
      await user.click(wt1Link);

      expect(await screen.findByRole("link", { name: /Open session live-agent/i })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /Open session old-agent/i })).toBeNull();
    });

    it("does not render a direct project session with supersededBy set, but renders one with archivedAt set and supersededBy null with archived badge", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi({
        sessions: [
          {
            id: "sess-direct-superseded",
            worktreeId: null,
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "superseded-direct",
            isMain: false,
            state: "done",
            lifecycleState: "done",
            tmuxName: "sess-direct-superseded",
            createdAt: new Date(0).toISOString(),
            sortOrder: 1,
            supersededBy: "sess-other",
            archivedAt: new Date(0).toISOString(),
          },
          {
            id: "sess-other",
            worktreeId: null,
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "other-direct",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "sess-other",
            createdAt: new Date().toISOString(),
            sortOrder: 3,
            supersededBy: null,
          },
          {
            id: "sess-direct-archived",
            worktreeId: null,
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "done-direct",
            isMain: false,
            state: "done",
            lifecycleState: "done",
            tmuxName: "sess-direct-archived",
            createdAt: new Date().toISOString(),
            sortOrder: 2,
            supersededBy: null,
            archivedAt: new Date().toISOString(),
          },
        ],
      });

      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );

      await screen.findByText("Proj A");
      await screen.findByRole("button", { name: /Collapse direct agents/i });

      expect(await screen.findByRole("link", { name: /^Open direct session done-direct$/i })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /^Open direct session superseded-direct$/i })).toBeNull();

      const archivedLink = screen.getByRole("link", { name: /^Open direct session done-direct$/i });
      const row = archivedLink.closest(".tree-row")!;
      expect(within(row as HTMLElement).getByText("archived")).toBeInTheDocument();
      // Count is 2 direct agents (done-direct and other-direct)
      expect(screen.getByText("2 direct agents")).toBeInTheDocument();
    });

    it("does not render a pinned superseded direct session", async () => {
      const localApi = createMockApi({
        sessions: [
          {
            id: "sess-pinned-superseded",
            worktreeId: null,
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "pinned-superseded-agent",
            isMain: false,
            state: "done",
            lifecycleState: "done",
            tmuxName: "sess-pinned-superseded",
            createdAt: new Date().toISOString(),
            pinnedAt: new Date().toISOString(),
            sortOrder: 1,
            supersededBy: "sess-replacement",
          },
          {
            id: "sess-replacement",
            worktreeId: null,
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "replacement-agent",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "sess-replacement",
            createdAt: new Date().toISOString(),
            sortOrder: 2,
            supersededBy: null,
          },
        ],
      });

      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );

      await screen.findByText("Proj A");
      // Pinned region should not show the superseded direct session
      expect(screen.queryByRole("link", { name: /Open pinned direct session pinned-superseded-agent/i })).toBeNull();
      expect(screen.queryByRole("region", { name: /^pinned$/i })).toBeNull();
    });

    it("renders worktree agent and direct agent whose supersededBy points at a missing id (with archived badge for archived ones)", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi({
        sessions: [
          {
            id: "sess-wt-orphan",
            worktreeId: "wt-1",
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "orphan-wt-agent",
            isMain: false,
            state: "done",
            lifecycleState: "done",
            tmuxName: "sess-wt-orphan",
            createdAt: new Date().toISOString(),
            sortOrder: 1,
            supersededBy: "missing-replacement-1",
          },
          {
            id: "sess-second",
            worktreeId: "wt-1",
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "second-agent",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "sess-second",
            createdAt: new Date().toISOString(),
            sortOrder: 3,
          },
          {
            id: "sess-direct-orphan",
            worktreeId: null,
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "orphan-direct-agent",
            isMain: false,
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "sess-direct-orphan",
            createdAt: new Date().toISOString(),
            sortOrder: 2,
            supersededBy: "missing-replacement-2",
            archivedAt: new Date().toISOString(),
          },
        ],
      });

      render(
        <MemoryRouter initialEntries={["/worktree/wt-1"]}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );

      await screen.findByText("Proj A");
      // Worktree agent with dangling supersededBy still renders
      const wt1Link = screen.getByRole("link", { name: /^Open worktree wt-1$/i });
      await user.click(wt1Link);

      const wtAgentLink = await screen.findByRole("link", { name: /Open session orphan-wt-agent/i });
      expect(wtAgentLink).toBeInTheDocument();

      // Direct agent with dangling supersededBy still renders (with archived badge)
      await screen.findByRole("button", { name: /Collapse direct agents/i });
      const directAgentLink = await screen.findByRole("link", { name: /^Open direct session orphan-direct-agent$/i });
      expect(directAgentLink).toBeInTheDocument();
      const directRow = directAgentLink.closest(".tree-row")!;
      expect(within(directRow as HTMLElement).getByText("archived")).toBeInTheDocument();
    });

    it("search: a query matching ONLY a superseded session's name (replacement exists) does not make that worktree row appear/match", async () => {
      const user = userEvent.setup();
      const localApi = createMockApi({
        worktrees: [
          {
            id: "wt-1",
            name: "wt-1",
            projectId: "proj-a",
            branch: "feature-a",
            baseBranch: "main",
            createdAt: new Date().toISOString(),
            pinnedAt: null,
            hiddenAt: null,
            lspEnabled: false,
            sortOrder: 1,
          },
          {
            id: "wt-2",
            name: "wt-2",
            projectId: "proj-a",
            branch: "feature-b",
            baseBranch: "main",
            createdAt: new Date().toISOString(),
            pinnedAt: null,
            hiddenAt: null,
            lspEnabled: false,
            sortOrder: 2,
          },
        ],
        sessions: [
          {
            id: "sess-superseded",
            worktreeId: "wt-1",
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "unique-superseded-needle",
            isMain: false,
            state: "done",
            lifecycleState: "done",
            tmuxName: "sess-superseded",
            createdAt: new Date(0).toISOString(),
            sortOrder: 1,
            supersededBy: "sess-live",
          },
          {
            id: "sess-live",
            worktreeId: "wt-1",
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "regular-agent",
            isMain: true,
            state: "working",
            lifecycleState: "working",
            tmuxName: "sess-live",
            createdAt: new Date().toISOString(),
            sortOrder: 2,
            supersededBy: null,
          },
        ],
      });

      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );

      await screen.findByText("Proj A");
      // Search for the unique name of the superseded session
      const searchInput = screen.getByPlaceholderText(/search/i);
      await user.type(searchInput, "unique-superseded-needle");

      // wt-1 should NOT match because its only match is a superseded session whose replacement exists
      expect(screen.queryByRole("link", { name: /Open worktree wt-1/i })).toBeNull();
      expect(screen.queryByRole("link", { name: /Open worktree wt-2/i })).toBeNull();
    });

    it("a pinned archived-but-not-superseded direct session still shows in the Pinned section", async () => {
      const localApi = createMockApi({
        sessions: [
          {
            id: "sess-pinned-archived",
            worktreeId: null,
            projectId: "proj-a",
            modeId: null,
            type: "agent",
            name: "pinned-archived-agent",
            isMain: false,
            state: "done",
            lifecycleState: "done",
            tmuxName: "sess-pinned-archived",
            createdAt: new Date().toISOString(),
            pinnedAt: new Date().toISOString(),
            sortOrder: 1,
            supersededBy: null,
            archivedAt: new Date().toISOString(),
          },
        ],
      });

      render(
        <MemoryRouter>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </MemoryRouter>,
      );

      // Pinned region should show the pinned archived direct session
      const pinnedLink = await screen.findByRole("link", { name: /Open pinned direct session pinned-archived-agent/i });
      expect(pinnedLink).toBeInTheDocument();
      const pinnedRow = pinnedLink.closest(".tree-row")!;
      expect(within(pinnedRow as HTMLElement).getByText("archived")).toBeInTheDocument();
    });
  });
});

describe("LeftSidebar - DemoEnv portal root and event root", () => {
  async function openWtMenu(host: HTMLElement, portalRoot: HTMLElement | null) {
    const localApi = createMockApi();
    const user = userEvent.setup();
    const env = { demo: true, viewport: null, scale: 1, portalRoot, eventRoot: host };
    render(
      <MemoryRouter>
        <DemoEnvProvider value={env}>
          <Harness api={localApi}>
            <LeftSidebar api={localApi} />
          </Harness>
        </DemoEnvProvider>
      </MemoryRouter>,
      { container: host },
    );
    await screen.findByRole("link", { name: /Open worktree wt-1/i });
    const wtRow = screen.getByRole("link", { name: /Open worktree wt-1/i }).closest(".tree-row")!;
    await user.click(wtRow.querySelector("[data-wt-menu-trigger]")! as HTMLElement);
    return { user, item: await screen.findByRole("menuitem", { name: /^archive$/i }) };
  }

  it("renders the worktree menu into env.portalRoot, not document.body", async () => {
    const host = document.createElement("div");
    const portalRoot = document.createElement("div");
    document.body.append(host, portalRoot);
    const { item } = await openWtMenu(host, portalRoot);
    expect(portalRoot.contains(item)).toBe(true);
    host.remove();
    portalRoot.remove();
  });

  it("closes the menu on a click inside the event root but ignores clicks on document", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const { user } = await openWtMenu(host, null);
    // Let the listener's own setTimeout(0) install.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    fireEvent.click(document.body);
    expect(screen.getByRole("menuitem", { name: /^archive$/i })).toBeInTheDocument();
    await user.click(host);
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: /^archive$/i })).toBeNull());
    host.remove();
  });
});

describe("LeftSidebar pinned Settings item", () => {
  async function renderWithChecks(
    checks: Array<{ name: string; status: "ok" | "warn"; group: "required" | "feature" }>,
  ) {
    const api = createMockApi();
    const base = await api.getDoctorReport();
    const dto = checks.map((c) => ({
      name: c.name,
      status: c.status,
      required: c.group === "required",
      group: c.group,
      message: "",
      resolvedPath: null,
      installHint: null,
    }));
    api.getDoctorReport = async () => ({
      ...base,
      ok: dto.every((c) => c.status === "ok"),
      hardOk: true,
      checks: dto,
    });
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
  }

  it("renders Settings as a nav link and no footer buttons", async () => {
    await renderWithChecks([{ name: "tmux", status: "ok", group: "required" }]);
    const link = await screen.findByRole("link", { name: "Settings" });
    expect(link).toHaveAttribute("href", "/settings");
    expect(screen.queryByRole("button", { name: "Keyboard shortcuts" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Toggle font" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Doctor/ })).toBeNull();
  });

  it("carries the doctor dot and summary when optional checks need attention", async () => {
    await renderWithChecks([
      { name: "tmux", status: "ok", group: "required" },
      { name: "plugin-cursor", status: "warn", group: "feature" },
    ]);
    await waitFor(() => expect(screen.getByTestId("settings-doctor-dot")).toBeInTheDocument());
    const summary = "Settings — Doctor: All required checks pass. 1 optional item needs attention.";
    // The status is in the accessible name too, not only the tooltip.
    const link = screen.getByRole("link", { name: summary });
    expect(link.getAttribute("title")).toContain(summary);
    expect(link).toHaveAttribute("href", "/settings");
  });

  it("shows no dot when every check is OK", async () => {
    await renderWithChecks([
      { name: "tmux", status: "ok", group: "required" },
      { name: "git", status: "ok", group: "required" },
    ]);
    await screen.findByRole("link", { name: "Settings" });
    expect(screen.queryByTestId("settings-doctor-dot")).toBeNull();
  });

  it("2.T7 — draft row shows plain text instead of raw mention token", async () => {
    useGlobalDraftStore.setState({
      draft: {
        draftPrompt: 'fix {@agent ["s-target","Fix login"]} bug',
        draftConfig: {} as never,
      },
    });
    const localApi = createMockApi();
    render(
      <MemoryRouter>
        <Harness api={localApi}>
          <LeftSidebar api={localApi} />
        </Harness>
      </MemoryRouter>,
    );
    expect(await screen.findByText('fix @agent:"Fix login" bug')).toBeInTheDocument();
  });
});

// ── Session account badge (plan B3.3) ───────────────────────────────────────
describe("LeftSidebar session account badge", () => {
  const api = createMockApi();

  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      activeProjectId: "proj-a",
      activeWorktreeId: "wt-1",
      activeSessionId: "sess-main",
      sessionStates: {},
      lastSessionByWorktree: {},
      diffScopeByWorktree: {},
      hideInactiveWorktrees: false,
      recentHidden: true,
    });
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false, accounts: [], accountsLoaded: false });
  });

  function renderSidebar() {
    return render(
      <MemoryRouter initialEntries={["/worktree/wt-1"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
  }

  function firstSessionRow(): HTMLElement | null {
    return document.querySelector(".tree-row--worktree-session") as HTMLElement | null;
  }

  it("a project's rail tile returns to the agent last shown in it", async () => {
    useWorkspaceStore.setState({ lastAgentByProject: {} });
    function Where() {
      return <div data-testid="where">{useLocation().pathname}</div>;
    }
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Harness api={api}>
          <LeftSidebar api={api} />
          <Where />
        </Harness>
      </MemoryRouter>,
    );
    await waitFor(() => expect(useWorkspaceStore.getState().lastAgentByProject["proj-a"]).toBe("sess-main"));
    const rail = screen.getByRole("navigation", { name: "Projects" });
    await user.click(within(rail).getByRole("button", { name: /^Proj A/ }));
    expect(screen.getByTestId("where")).toHaveTextContent("/worktree/wt-1/sess-main");
  });

  it("a direct Recent row opens and acts on the agent it is named after, not its busier subagent", async () => {
    useWorkspaceStore.setState({ recentHidden: false });
    renderSidebar();
    await waitFor(() => expect(useServerStore.getState().loaded).toBe(true));
    const base = useServerStore.getState().sessions[0]!;
    const direct = { ...base, worktreeId: null, dir: "", vibeId: null, projectId: "proj-a", pinnedAt: null };
    act(() =>
      useServerStore.setState({
        sessions: [
          ...useServerStore.getState().sessions,
          { ...direct, id: "root", name: "Root agent", state: "idle", parentSessionId: undefined },
          { ...direct, id: "child", name: "Child agent", state: "working", parentSessionId: "root" },
        ],
      }),
    );
    const row = document.querySelector('[data-recent-kind="direct"]') as HTMLElement;
    expect(within(row).getByRole("button", { name: "Session actions for Root agent" })).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Open recent agent Root agent" }).getAttribute("href")).toContain("root");
  });

  it.each(["click", "enter"])("a Recent worktree row flashes the agent it opens (%s)", async (how) => {
    useWorkspaceStore.setState({ recentHidden: false });
    renderSidebar();
    await waitFor(() => expect(useServerStore.getState().loaded).toBe(true));
    const row = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-recent-kind="worktree"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const flashed: number[] = [];
    const stop = usePaneFlash.subscribe(() => flashed.push(1));
    if (how === "click") await userEvent.click(within(row).getByRole("link", { name: /^Open recent worktree/ }));
    else {
      row.focus();
      await userEvent.keyboard("{Enter}");
    }
    stop();
    expect(flashed.length).toBe(1);
  });

  it("a Recent entry shows approval over a sibling's work and an open PR", async () => {
    useWorkspaceStore.setState({ recentHidden: false });
    renderSidebar();
    await waitFor(() => expect(useServerStore.getState().loaded).toBe(true));
    const main = useServerStore.getState().sessions.find((s) => s.id === "sess-main")!;
    act(() =>
      useServerStore.setState({
        sessions: [
          { ...main, state: "working", pendingApprovals: 1 },
          { ...main, id: "busy", state: "working" },
        ],
        worktrees: useServerStore.getState().worktrees.map((w) => (w.id === main.worktreeId ? { ...w, branch: "feat/x" } : w)),
      }),
    );
    act(() =>
      useServerStore.setState({
        sessions: useServerStore.getState().sessions.map((s) => ({ ...s, pr: { number: 1, state: "open", headRef: "feat/x" } as never })),
      }),
    );
    const row = document.querySelector('[data-recent-kind="worktree"]') as HTMLElement;
    // The red alert: a plain wait would lose to the open PR's colour.
    expect(row.querySelector(".bg2")).toHaveClass("bg2--alert", "bg2--red");
  });

  it("a Recent worktree shows working while another of its agents only waits for a reply", async () => {
    useWorkspaceStore.setState({ recentHidden: false });
    renderSidebar();
    await waitFor(() => expect(useServerStore.getState().loaded).toBe(true));
    const main = useServerStore.getState().sessions.find((s) => s.id === "sess-main")!;
    act(() =>
      useServerStore.setState({
        sessions: [
          { ...main, state: "waiting_for_human" },
          { ...main, id: "busy", state: "working" },
        ],
      }),
    );
    act(() => useWorkspaceStore.setState({ sessionStates: {} }));
    const row = document.querySelector('[data-recent-kind="worktree"]') as HTMLElement;
    expect(row.querySelector(".bg2")).toHaveClass("bg2--spinner");
  });

  it("shows the account name only for a non-default account", async () => {
    renderSidebar();
    await waitFor(() => expect(firstSessionRow() && useServerStore.getState().accountsLoaded).toBeTruthy());
    // claude has 4 accounts in the mock fixture; the session starts on System,
    // the default, which gets no mark.
    expect(firstSessionRow()!.querySelector(".account-chip")).toBeNull();

    act(() => useServerStore.getState().applySessionUpdated("sess-main", { accountId: "acc_1a2b3c4d" }));
    expect(firstSessionRow()!.querySelector(".account-chip")!.getAttribute("aria-label")).toContain("Account: Work");
  });

  it("is absent for a single-account CLI", async () => {
    renderSidebar();
    await waitFor(() => expect(firstSessionRow() && useServerStore.getState().accountsLoaded).toBeTruthy());
    act(() => useServerStore.getState().applySessionUpdated("sess-main", { accountId: "acc_1a2b3c4d" }));
    expect(firstSessionRow()!.querySelector(".account-chip")).toBeTruthy();

    act(() => useServerStore.getState().applySessionUpdated("sess-main", { accountId: null }));
    act(() =>
      useServerStore.setState({
        accounts: [
          {
            id: "system",
            cli: "claude",
            label: null,
            displayName: "System login",
            email: null,
            plan: null,
            method: "system",
            auth: "signed_in",
            isDefault: true,
            limited: null,
            createdAt: null,
          },
        ],
      }),
    );
    expect(firstSessionRow()!.querySelector(".account-chip")).toBeNull();
  });

  it("says 'Account removed' when the stored account id is unknown", async () => {
    renderSidebar();
    await waitFor(() => expect(firstSessionRow() && useServerStore.getState().accountsLoaded).toBeTruthy());
    act(() => useServerStore.getState().applySessionUpdated("sess-main", { accountId: "acc_gone" }));
    expect(firstSessionRow()!.querySelector(".account-chip")!.getAttribute("aria-label")).toBe("Account: Account removed");
  });

  it("a pinned direct-agent row shows the direct tag then the account on the right, not in the subtitle", async () => {
    const sess = await api.createDirectSession({
      target: "direct",
      projectId: "proj-a",
      type: "agent",
      name: "pinned-badge",
      modeId: "mode-1",
    });
    await api.pinSession(sess.id, true);
    renderSidebar();
    await waitFor(() => expect(useServerStore.getState().sessions.some((x) => x.id === sess.id)).toBe(true));
    act(() => useServerStore.getState().applySessionUpdated(sess.id, { accountId: "acc_1a2b3c4d" }));
    const region = await screen.findByRole("region", { name: /^pinned$/i });
    await waitFor(() => expect(region.querySelector(".pinned-row > .account-chip")).not.toBeNull());
    const chip = region.querySelector(".pinned-row > .account-chip")!;
    expect(chip.previousElementSibling?.textContent).toBe("direct");
    expect(region.querySelector(".pinned-row__subhead .account-chip")).toBeNull();
  });

  it("a worktree row never shows account initials, in the tree or in Pinned", async () => {
    await api.pinWorktree("wt-1");
    try {
      renderSidebar();
      await waitFor(() => expect(useServerStore.getState().accountsLoaded).toBe(true));
      const region = await screen.findByRole("region", { name: /^pinned$/i });
      act(() => useServerStore.getState().applySessionUpdated("sess-main", { accountId: "acc_1a2b3c4d" }));
      expect(region.querySelector(".row-wt-icon--pinned")).not.toBeNull();
      const wtRows = Array.from(
        document.querySelectorAll(".row-wt-icon--pinned, .row-wt-icon--tree"),
      ).map((icon) => icon.closest(".wt-row__expand, .pinned-row")!);
      expect(wtRows.length).toBeGreaterThan(0);
      for (const row of wtRows) expect(row.querySelector(".account-chip")).toBeNull();
    } finally {
      await api.unpinWorktree("wt-1");
    }
  });

  it("leaves the status dot class unchanged when the badge appears", async () => {
    renderSidebar();
    await waitFor(() => expect(firstSessionRow() && useServerStore.getState().accountsLoaded).toBeTruthy());
    const dot = () => firstSessionRow()!.querySelector(".rg")!.className;
    const before = dot();
    act(() => useServerStore.getState().applySessionUpdated("sess-main", { accountId: "acc_1a2b3c4d" }));
    expect(dot()).toBe(before);
  });
});

describe("LeftSidebar — focusMode, Home brand, Vibes dropdown & session reveal", () => {
  const api = createMockApi();

  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.setState({
      activeProjectId: "proj-a",
      activeWorktreeId: "wt-1",
      activeSessionId: "sess-main",
      sidebarFocusProjectId: null,
      mobileSidebarOpen: false,
      hideInactiveWorktrees: false,
      recentHidden: true,
    });
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    useSpacesStore.setState({ spaces: [] });
    useVibesStore.setState({ vibes: [] });
  });

  it("starts a bulk action from a focused project's menu", async () => {
    const user = userEvent.setup();
    useWorkspaceStore.setState({ sidebarFocusProjectId: "proj-a" });
    render(
      <MemoryRouter initialEntries={["/project/proj-a"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole("button", { name: "Project menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Archive worktrees…" }));
    expect(screen.getByRole("button", { name: "Select all" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Esc" }));
    expect(screen.queryByRole("button", { name: "Select all" })).not.toBeInTheDocument();
  });

  it("renders Home label inside .left-sidebar__brand in home mode and keeps Home mode on /spaces/:id or /vibes", async () => {
    useSpacesStore.setState({
      spaces: [
        {
          id: "sp-1",
          name: "Space One",
          icon: "layers",
          members: [],
          rev: 1,
          needsYou: 0,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    render(
      <MemoryRouter initialEntries={["/spaces/sp-1"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByText("Proj A");
    const brand = document.querySelector(".left-sidebar__brand")!;
    expect(brand).toBeTruthy();
    expect(within(brand as HTMLElement).getByText("Home")).toHaveClass("sb-crumb__home");
    expect(brand.querySelector(".left-sidebar__brand-inner")).toBeTruthy();
  });

  it("focuses a space or vibes via rail tile, falls back to Home if focused space is deleted, and goHome clears focusMode", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByText("Proj A");

    act(() => {
      useSpacesStore.setState({
        spaces: [
          {
            id: "sp-1",
            name: "Space One",
            icon: "layers",
            members: [],
            rev: 1,
            needsYou: 0,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      });
      useVibesStore.setState({
        vibes: [
          {
            id: "v-1",
            name: "Nova",
            dir: "/tmp/nova",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          } as never,
        ],
      });
    });

    // Click Space tile in compact rail -> enters space focus mode
    await user.click(screen.getByRole("button", { name: /Space One, space/i }));
    expect(document.querySelector(".sb-crumb__cur")?.textContent).toBe("Space One");

    // Deleting the focused space falls back to Home mode
    act(() => useSpacesStore.setState({ spaces: [] }));
    expect(document.querySelector(".left-sidebar__brand")).toBeTruthy();

    // Click Vibe tile in compact rail -> enters vibes focus mode
    await user.click(screen.getByRole("link", { name: /Nova, Vibe/i }));
    expect(document.querySelector(".sb-crumb__cur")?.textContent).toBe("Vibes");
    // No place for an agent in the Vibes list.
    expect(screen.queryByRole("button", { name: "New agent" })).toBeNull();

    // Clicking Home crumb returns to Home mode
    await user.click(within(document.querySelector(".sb-crumb") as HTMLElement).getByRole("link", { name: "Home" }));
    expect(document.querySelector(".left-sidebar__brand")).toBeTruthy();
    expect(screen.getByRole("button", { name: "New agent" })).toBeInTheDocument();
  });

  it("toggles inline Vibes dropdown in Home mode and renders ChatRow elbow guides and Vibe row toggle", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/vibes/v-1"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByText("Proj A");

    // Add vibe and two vibe chats after initial load
    act(() => {
      useVibesStore.setState({
        vibes: [
          {
            id: "v-1",
            name: "Nova",
            dir: "/tmp/nova",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          } as never,
        ],
      });
      useServerStore.setState((s) => ({
        ...s,
        sessions: [
          ...s.sessions,
          {
            id: "vc-1",
            vibeId: "v-1",
            worktreeId: null,
            projectId: null,
            modeId: null,
            type: "agent",
            isMain: false,
            name: "Chat 1",
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "vc-1",
            createdAt: new Date(0).toISOString(),
          },
          {
            id: "vc-2",
            vibeId: "v-1",
            worktreeId: null,
            projectId: null,
            modeId: null,
            type: "agent",
            isMain: false,
            name: "Chat 2",
            state: "idle",
            lifecycleState: "idle",
            tmuxName: "vc-2",
            createdAt: new Date(1000).toISOString(),
          },
        ],
      }));
    });

    // The heading's + asks for the New Vibe dialog
    await user.click(screen.getByRole("button", { name: "New Vibe" }));
    expect(useWorkspaceStore.getState().appDialog).toEqual({ kind: "new-vibe" });
    act(() => useWorkspaceStore.getState().setAppDialog(null));

    // Expand inline Vibes dropdown
    await user.click(screen.getByRole("button", { name: /Expand Vibes/i }));
    const chat1 = await screen.findByRole("link", { name: /Open chat Chat 1/i });
    const chat2 = screen.getByRole("link", { name: /Open chat Chat 2/i });
    expect(chat1.parentElement?.querySelector(".sb-guides .sb-guide--elbow")).toBeTruthy();
    expect(chat1.parentElement?.querySelector(".sb-guide--last")).toBeNull();
    expect(chat2.parentElement?.querySelector(".sb-guides .sb-guide--elbow.sb-guide--last")).toBeTruthy();

    // Clicking the Vibe row when already on /vibes/v-1 toggles it closed without navigating
    await user.click(screen.getByRole("link", { name: /Open Vibe Nova/i }));
    expect(screen.getByRole("button", { name: /Hide Nova's chats|Show Nova's chats/i })).toHaveAttribute("aria-expanded", "false");

    // A chat renames in place, like any agent row.
    const rename = vi.spyOn(api, "renameSession").mockResolvedValue(undefined as never);
    await user.click(screen.getByRole("button", { name: "Show Nova's chats" }));
    await user.dblClick(await screen.findByRole("link", { name: /Open chat Chat 1/i }));
    const input = screen.getByRole("textbox", { name: "Rename" });
    await user.clear(input);
    await user.type(input, "Release notes{Enter}");
    expect(rename).toHaveBeenCalledWith("vc-1", "Release notes");
    rename.mockRestore();
  });

  it("auto-expands project and worktree when an active session route is opened and scrolls it into view", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mockClear();
    render(
      <MemoryRouter initialEntries={["/worktree/wt-1/sess-main"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByRole("link", { name: /Open session main/i });
    await waitFor(() => {
      expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    });
  });

  it("scrolls to a selection made elsewhere, but not to one tapped in the list or on a session update", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    let go: (to: string) => void = () => {};
    function Outside() {
      go = useNavigate();
      return null;
    }
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Harness api={api}>
          <Outside />
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );
    await screen.findByText("Proj A");
    act(() => go("/worktree/wt-1/sess-main"));
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    const row = await screen.findByRole("link", { name: /Open session main/i });
    const frames = () => act(() => new Promise<void>((done) => {
      let left = 6;
      const next = () => (left-- > 0 ? requestAnimationFrame(next) : done());
      next();
    }));
    await frames();

    scroll.mockClear();
    act(() => useServerStore.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x })) })));
    await frames();
    expect(scroll).not.toHaveBeenCalled();

    act(() => go("/worktree/wt-1"));
    await frames();
    scroll.mockClear();
    await user.click(row);
    await frames();
    expect(document.querySelector('[data-active="true"]')).toBeTruthy();
    expect(scroll).not.toHaveBeenCalled();

    // Tree rows open from their own key handler, with no click event.
    // Moved on in time, so the click above no longer counts.
    const realNow = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + 5000);
    act(() => go("/worktree/wt-1"));
    await frames();
    scroll.mockClear();
    const treeRow = document.querySelector<HTMLElement>('[data-nav-row][role="treeitem"]')!;
    treeRow.focus();
    await user.keyboard("{Enter}");
    await frames();
    expect(document.querySelector('[data-active="true"]')).toBeTruthy();
    expect(scroll).not.toHaveBeenCalled();
    clock.mockRestore();
  });

  it("keeps map view on and selects the clicked agent row without selecting on worktree click", async () => {
    const user = userEvent.setup();
    const wtKey = baseKey({ kind: "worktree", id: "wt-1", dir: "" });
    const wtMapKey = mapKeyForBase({ kind: "worktree", id: "wt-1", dir: "" }, [
      { id: "wt-1", projectId: "proj-a" },
    ]);
    useMapViewStore.setState({
      viewByPlace: { [wtKey]: "map" },
      selectedByMap: { [wtMapKey]: "other-sess" },
    });

    render(
      <MemoryRouter initialEntries={["/worktree/wt-1/sess-main"]}>
        <Harness api={api}>
          <LeftSidebar api={api} />
        </Harness>
      </MemoryRouter>,
    );

    const agentLink = await screen.findByRole("link", { name: /Open session main/i });
    await user.click(agentLink);
    expect(useMapViewStore.getState().viewByPlace[wtKey]).toBe("map");
    expect(useMapViewStore.getState().selectedByMap[wtMapKey]).toBe("sess-main");

    // Clicking the worktree row from the map frames the worktree without selecting an agent.
    useMapViewStore.setState({
      viewByPlace: { [wtKey]: "map" },
      selectedByMap: { [wtMapKey]: "other-sess" },
    });
    const wtRow = screen.getByRole("link", { name: /Open worktree wt-1/i });
    await user.click(wtRow);
    expect(useMapViewStore.getState().viewByPlace[wtKey]).toBe("map");
    expect(useMapViewStore.getState().selectedByMap[wtMapKey]).toBeNull();
  });
});
