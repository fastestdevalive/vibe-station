/**
 * Desktop base views: the one place that maps between the URL, `useWorkspaceStore` (the focused agent / terminal and
 * its checkout) and the base's tabs. The focused tab is the truth; the store and the URL mirror it. An explicit
 * selection made elsewhere (sidebar row, chip, dialog) activates that agent's tab, or navigates to its base.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import {
  baseKey,
  groupOfTab,
  isSessionTab,
  keepsDraft,
  terminalGroupId,
  unhideTab,
  visibleTabs,
  type BaseRef,
  type TabDescriptor,
} from "@/lib/baseLayout";
import { hasViews, type ComposedLayout } from "@/lib/baseViews";
import { baseOfSession, pathForBase } from "@/lib/baseRoutes";
import { compareTabOrder, resolveSupersededChain } from "@/lib/sessionVisibility";
import { sessionDir } from "@/lib/sessionDir";
import { showToast } from "@/lib/toast";
import { checkoutOfTab, toolsContextFor } from "@/lib/toolsContext";
import { useCommentsListStore } from "@/components/comments/data/useCommentsListStore";
import { useSpaceContext } from "@/components/layout/useSpaceContext";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore, contextKey } from "@/hooks/useStore";
import {
  activeTabOf,
  focusedGroupId,
  getBaseView,
  getBaseWindow,
  useBaseLayoutStore,
  useBaseView,
  useBaseWindow,
  type BaseWindow,
} from "@/store/baseLayoutStore";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";

/** A tab to show once it exists. `id` null = the Dashboard. */
interface Pending {
  key: string;
  id: string | null;
  /** Picked by the user: showing another agent's view gets its own history entry. */
  push?: boolean;
}

export interface BaseBridge {
  /** An archived (superseded) session being read in place of its replacement's tab. */
  peek: { key: string; head: string; id: string } | null;
}

const sessionById = (id: string | null | undefined): Session | undefined =>
  id ? useServerStore.getState().sessions.find((s) => s.id === id) : undefined;

/** The agent on screen in the agent area, the one focused last first. null when the area has none (the Dashboard). */
function agentOnScreen(view: ComposedLayout, win: BaseWindow): string | null {
  const area = view.area ?? [];
  const recent = [...win.mru.filter((g) => area.includes(g)), ...area];
  const active = recent.map((g) => activeTabOf(view, win, g)).find((t) => t?.kind === "agent");
  return (active ?? area.flatMap((g) => visibleTabs(view, g)).find((t) => t.kind === "agent"))?.id ?? null;
}

export function useBaseBridge(
  api: ApiInstance,
  base: BaseRef | null,
  urlSessionId: string | null,
  enabled: boolean,
): BaseBridge {
  const navigate = useNavigate();
  const location = useLocation();
  const key = base ? baseKey(base) : "";
  const view = useBaseView(base);
  const win = useBaseWindow(base);
  const sessions = useServerStore((s) => s.sessions);
  const focused = base && view ? activeTabOf(view, win, focusedGroupId(view, win)) : null;
  const spaceContext = useSpaceContext(base, sessions);

  const [peek, setPeek] = useState<BaseBridge["peek"]>(null);
  const [tick, setTick] = useState(0);
  const pending = useRef<Pending | null>(null);
  /** The route this hook last wrote (or applied), so its own writes are not read back as a request. */
  const route = useRef<{ key: string; id: string | null } | null>(null);
  const selfWrite = useRef(false);
  /** Base key the starting agent was decided for: once per opening, or a later session event would move the focus. */
  const opened = useRef<string | null>(null);
  /** Base key the URL was last mirrored for: before that, nothing is a step to go back to. */
  const mirrored = useRef<string | null>(null);
  /** Tab the user picked in a view that was off screen: its URL is a new history entry. */
  const pushFor = useRef<string | null>(null);
  /** Base key of a redirect still on its way: this base must not write its own URL over it. */
  const redirect = useRef<string | null>(null);

  /** The sidebar asked for a new Vibe chat: its draft tab takes the focus (`useNewVibeChatRequest`). */
  const newChat = !!(location.state as { newVibeChat?: number } | null)?.newVibeChat;
  const live = useRef({ base, key, enabled, path: location.pathname + location.search, navigate, newChat });
  live.current = { base, key, enabled, path: location.pathname + location.search, navigate, newChat };

  const want = useCallback((next: Pending) => {
    pending.current = next;
    setTick((t) => t + 1);
  }, []);

  // 1. The route changed under us.
  useEffect(() => {
    redirect.current = null;
    if (!enabled || !key) {
      route.current = null;
      return;
    }
    const prev = route.current;
    if (prev && prev.key === key && prev.id === urlSessionId) return;
    route.current = { key, id: urlSessionId };
    if (urlSessionId) want({ key, id: urlSessionId });
    // Same base, session dropped from the path: the base root (Dashboard or main agent) was asked for.
    // A "New chat" request drops the session too, but its draft tab is already focused.
    else if (prev && prev.key === key && !live.current.newChat) want({ key, id: null });
  }, [enabled, key, urlSessionId, want]);

  // A window with no memory of this place (new browser tab, app restart) starts on the agent last opened in it, unless
  // it has a Dashboard to start on.
  useEffect(() => {
    if (!enabled || !key) {
      opened.current = null;
      return;
    }
    if (!base || !view || opened.current === key) return;
    opened.current = key;
    if (!hasViews(base) || view.tabs.dashboard || (pending.current?.key === key && pending.current.id)) return;
    if (Object.keys(getBaseWindow(base).active).length > 0) return;
    // The saved layout can start on a file or terminal: leave that.
    if (focused && focused.kind !== "agent") return;
    const last = useWorkspaceStore.getState().lastSessionByWorktree[base.id];
    const tab = last ? view.tabs[`agent:${resolveSupersededChain(last, sessions)}`] : undefined;
    if (tab && !("hidden" in tab && tab.hidden)) useBaseLayoutStore.getState().activateTab(base, tab.id);
  }, [enabled, base, key, view, sessions, focused]);

  // 2. Show the wanted tab as soon as it exists.
  useEffect(() => {
    const p = pending.current;
    if (!enabled || !base || !view || !p || p.key !== key) return;
    const store = useBaseLayoutStore.getState();
    if (p.id === null) {
      pending.current = null;
      if (view.tabs.dashboard) {
        store.activateTab(base, "dashboard");
        return;
      }
      // A folder stays on the agent it shows.
      const shown = base.dir ? agentOnScreen(view, getBaseWindow(base)) : null;
      if (shown) {
        store.activateTab(base, shown);
        return;
      }
      const candidates = sessions
        .filter((s) => s.type === "agent" && Boolean(view.tabs[`agent:${s.id}`]))
        .sort(compareTabOrder);
      const target = candidates.find((s) => s.isMain) ?? candidates[0];
      if (target) {
        const tabId = `agent:${target.id}`;
        const tab = view.tabs[tabId]!;
        if ("hidden" in tab && tab.hidden) store.applyOp(base, unhideTab(tabId));
        store.activateTab(base, tabId);
      }
      return;
    }
    const head = resolveSupersededChain(p.id, sessions);
    const tabId = [`agent:${head}`, `terminal:${head}`].find((id) => view.tabs[id]);
    if (tabId) {
      pending.current = null;
      const tab = view.tabs[tabId]!;
      if ("hidden" in tab && tab.hidden) store.applyOp(base, unhideTab(tabId));
      setPeek(head === p.id ? null : { key, head, id: p.id });
      const newView = !!view.area && groupOfTab(view, tabId) === null;
      pushFor.current = p.push && newView && mirrored.current === key ? tabId : null;
      store.activateTab(base, tabId);
      return;
    }
    const s = sessions.find((x) => x.id === p.id);
    const home = s ? baseOfSession(s) : null;
    // A route (or an old link) naming an agent of another place goes there.
    if (s && home && baseKey(home) !== key && base.kind !== "space") {
      pending.current = { key: baseKey(home), id: p.id };
      route.current = { key: baseKey(home), id: p.id };
      redirect.current = baseKey(home);
      navigate(pathForBase(home, p.id), { replace: true });
    }
  }, [enabled, base, key, view, sessions, tick, navigate]);

  // 3. Mirror the focused tab into the store and the URL.
  const focusedId = focused?.id ?? null;
  const terminalTabId = (() => {
    if (!view) return null;
    const group = terminalGroupId(view);
    const tab = group ? activeTabOf(view, win, group) : null;
    return tab?.kind === "terminal" ? tab.id : null;
  })();
  const lastFocused = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !base || !view) return;
    if (redirect.current !== null && redirect.current !== key) return;
    if (focused) {
      const p = pending.current;
      // The user moved on from a request that never resolved.
      if (p && p.key === key && lastFocused.current !== null && lastFocused.current !== focused.id) pending.current = null;
      const waiting = pending.current?.key === key;
      lastFocused.current = focused.id;
      if (waiting) return;
    } else {
      lastFocused.current = null;
    }

    const state = useWorkspaceStore.getState();
    const server = useServerStore.getState();
    const peeked = focused && peek && peek.key === key && focused.id === `agent:${peek.head}` ? peek.id : null;
    const focusedSession = focused && isSessionTab(focused) ? sessionById(peeked ?? focused.sessionId) : undefined;

    selfWrite.current = true;
    try {
      // The checkout the rest of the app (sidebar highlight, tools pane, status bar) follows.
      const checkout = toolsContextFor(base, focused, server.sessions, spaceContext);
      const own = base.kind === "space" ? checkoutOfTab(focused, server.sessions) : null;
      // Vibes have no comments: the space keeps the last checkout that does.
      if (own && own.kind !== "vibe") useCommentsListStore.getState().setSpaceCheckout(base.id, own);
      const worktreeId = checkout?.kind === "worktree" ? checkout.id : null;
      const projectId = checkout?.kind === "project" ? checkout.id : null;
      if (worktreeId) {
        const wt = server.worktrees.find((w) => w.id === worktreeId);
        if (wt && state.activeWorktreeId !== wt.id) {
          state.setActiveWorktree(wt.projectId, wt.id, server.sessions.filter((s) => s.worktreeId === wt.id));
        }
        if (useWorkspaceStore.getState().activeDirectContextId !== null) {
          useWorkspaceStore.getState().setActiveDirectContext(null);
        }
      } else if (projectId) {
        const now = useWorkspaceStore.getState();
        if (now.activeProjectId !== projectId || now.activeWorktreeId !== null) now.selectProject(projectId);
        if (useWorkspaceStore.getState().activeDirectContextId !== projectId) {
          useWorkspaceStore.getState().setActiveDirectContext(projectId);
        }
      } else if (checkout?.kind === "vibe") {
        // The Vibe page's route binds this too; a space has no such route, only its focused tab.
        useWorkspaceStore.getState().setActiveVibeContext(checkout.id);
      } else if (!checkout && (state.activeWorktreeId || state.activeDirectContextId || state.activeVibeContextId || state.activeFilePath)) {
        useWorkspaceStore.setState({ activeWorktreeId: null, activeDirectContextId: null, activeVibeContextId: null, activeFilePath: null });
      }

      const now = useWorkspaceStore.getState();
      let agentId = now.activeSessionId;
      if (!focused || focused.kind === "dashboard") agentId = null;
      else if (focused.kind === "agent" && focusedSession) agentId = focusedSession.id;
      else if (agentId) {
        const tabId = `agent:${resolveSupersededChain(agentId, server.sessions)}`;
        // A file or page has the focus: the agent is the one beside it.
        if (view.area && groupOfTab(view, tabId) === null) agentId = agentOnScreen(view, win)?.slice("agent:".length) ?? null;
        else if (!view.tabs[tabId]) agentId = null;
      }
      if (agentId !== now.activeSessionId) now.setActiveSession(agentId);

      const terminalId =
        focused && focused.kind === "terminal" && isSessionTab(focused)
          ? focused.sessionId
          : (terminalTabId?.slice("terminal:".length) ?? null);
      if (terminalId !== useWorkspaceStore.getState().activeTerminalSessionId) {
        if (terminalId) useWorkspaceStore.getState().setActiveTerminalSession(terminalId);
        else useWorkspaceStore.setState({ activeTerminalSessionId: null });
      }

      const path = pathForBase(base, agentId ?? undefined);
      // A link that picked the agent has moved the address already.
      const picked = focused !== null && pushFor.current === focused.id;
      const push = picked && window.location.pathname + window.location.search !== path;
      if (picked) pushFor.current = null;
      mirrored.current = key;
      if (path !== live.current.path) {
        route.current = { key, id: agentId };
        navigate(path, { replace: !push });
      }
    } finally {
      selfWrite.current = false;
    }
    // `focused` is rebuilt on each view change; its id stands for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, base, key, view, focusedId, terminalTabId, peek, tick, navigate, spaceContext]);

  // 4. A selection made outside the tabs.
  useEffect(() => {
    if (!enabled) return undefined;
    const select = (id: string) => {
      const { base: cur, key: curKey } = live.current;
      const s = sessionById(id);
      if (!s) {
        if (cur) want({ key: curKey, id, push: true });
        return;
      }
      const head = resolveSupersededChain(id, useServerStore.getState().sessions);
      const shown = cur ? getBaseView(cur) : null;
      if (cur && shown && (shown.tabs[`agent:${head}`] || shown.tabs[`terminal:${head}`])) {
        want({ key: curKey, id, push: true });
        return;
      }
      const home = baseOfSession(s);
      if (!home) return;
      if (s.state === "drafting" && s.draftConfig?.entryPoint !== "tab") return;
      want({ key: baseKey(home), id });
      // Off a base page the clicked surface navigates itself; the request waits for it.
      if (cur && baseKey(home) !== curKey) {
        const at = window.location.href;
        queueMicrotask(() => {
          // A link click navigated in the meantime: a second push would cost an extra Back.
          if (window.location.href === at && pending.current?.id === id) {
            live.current.navigate(pathForBase(home, s.type === "agent" ? id : undefined));
          }
        });
      }
    };
    return useWorkspaceStore.subscribe((s, prev) => {
      if (selfWrite.current) return;
      const context = contextKey(s);
      // Another worktree picked from outside the tabs (palette, notification): go there, or the mirror would undo it.
      const shownBase = live.current.base;
      const picked = s.activeWorktreeId;
      if (picked && picked !== prev.activeWorktreeId && shownBase && shownBase.kind !== "space" && picked !== shownBase.id) {
        const from = shownBase;
        const at = window.location.href;
        queueMicrotask(() => {
          // A link click already went somewhere: don't replace its entry.
          if (live.current.base !== from || window.location.href !== at) return;
          // No session: the place opens on the tab this window left it on.
          live.current.navigate(pathForBase({ kind: "worktree", id: picked, dir: "" }), { replace: true });
        });
        return;
      }
      if (
        s.lastSessionByWorktree !== prev.lastSessionByWorktree &&
        s.activeSessionId &&
        context &&
        s.lastSessionByWorktree[context] === s.activeSessionId
      ) {
        select(s.activeSessionId);
        return;
      }
      if (
        s.lastTerminalByWorktree !== prev.lastTerminalByWorktree &&
        s.activeTerminalSessionId &&
        context &&
        s.lastTerminalByWorktree[context] === s.activeTerminalSessionId
      ) {
        select(s.activeTerminalSessionId);
        return;
      }
      if (s.activeSessionId === prev.activeSessionId) return;
      const sameContext = contextKey(s) === contextKey(prev);
      const { base: cur, key: curKey } = live.current;
      if (cur && sameContext && s.activeSessionId === null && sessionById(prev.activeSessionId)) {
        // A cleanup clearing the old selection must not replace a request (URL, row) that names a session.
        if (pending.current?.id) setTick((t) => t + 1);
        else want({ key: curKey, id: null });
      } else setTick((t) => t + 1);
    });
  }, [enabled, want]);

  // 5. What a new session or a deletion does to the focus.
  useEffect(() => {
    if (!enabled || !base) return undefined;
    // A worktree follows a new agent wherever it was made. Project, folder and Vibe views stay put: whatever creates
    // one in this window also focuses it, so anything else here was made elsewhere.
    const follows = base.kind === "worktree" && !base.dir;
    const offCreated = api.on("session:created", (ev) => {
      if (!follows || ev.type !== "session:created" || !ev.snapshot) return;
      const s = ev.snapshot;
      // Never follow a shell (whoever opens one here reveals it) or one an agent spawned.
      if (s.type === "terminal") return;
      if (s.parentSessionId ?? ev.parentSessionId) return;
      if (s.state === "drafting" && s.draftConfig && s.draftConfig.entryPoint !== "tab") return;
      const home = baseOfSession(s);
      if (home && baseKey(home) === baseKey(base)) want({ key: baseKey(home), id: s.id });
    });
    const offDeleted = api.on("session:deleted", (ev) => {
      if (ev.type !== "session:deleted") return;
      // The focused tab went away: show its neighbour, not the Dashboard.
      const before = lastOrder.current;
      const at = before.findIndex((t) => t.sessionId === ev.sessionId && t.focused);
      // Where agents have views, the layout store picks what follows an agent (`selectedTabOf`).
      if (at < 0 || (hasViews(base) && before[at]!.agent)) return;
      const next = before[at - 1]?.sessionId ?? before[at + 1]?.sessionId;
      if (next) want({ key: baseKey(base), id: next });
    });
    return () => {
      offCreated();
      offDeleted();
    };
  }, [api, enabled, base, want]);

  /** Session tabs of the focused group as last drawn. */
  const lastOrder = useRef<{ sessionId: string | null; agent: boolean; focused: boolean }[]>([]);
  useEffect(() => {
    if (!base || !view || !focused) return;
    const group = focusedGroupId(view, getBaseWindow(base));
    const tabs: (TabDescriptor | undefined)[] = (view.groups[group]?.tabs ?? []).map((id) => view.tabs[id]);
    lastOrder.current = tabs.map((t) => ({
      sessionId: isSessionTab(t) ? t.sessionId : null,
      agent: t?.kind === "agent",
      focused: t?.id === focused.id,
    }));
  }, [base, view, focused]);

  return { peek: peek && peek.key === key ? peek : null };
}

/**
 * A place that disappears while open (S6): a deleted project, worktree, space or Vibe lands elsewhere with a toast,
 * and a folder whose last agent or shell left goes back to its checkout's root.
 */
export function useBaseGuard(base: BaseRef | null): void {
  const navigate = useNavigate();
  const key = base ? baseKey(base) : "";
  const loaded = useServerStore((s) => s.loaded);
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const spaces = useSpacesStore((s) => s.spaces);
  const vibes = useVibesStore((s) => s.vibes);
  const spacesLoaded = useSpacesStore((s) => s.loaded);
  const vibesLoaded = useVibesStore((s) => s.loaded);
  // "Not in the list" only means gone once the list for this kind of place has arrived.
  const listLoaded = base?.kind === "space" ? spacesLoaded : base?.kind === "vibe" ? vibesLoaded : loaded;
  const folders = useFoldersStore((s) => s.byBase);
  const seen = useRef<{ key: string; exists: boolean; occupied: boolean; projectId: string | null } | null>(null);

  useEffect(() => {
    if (!base) {
      seen.current = null;
      return;
    }
    if (!listLoaded) return;
    const project = base.kind === "project" ? projects.find((p) => p.id === base.id) : undefined;
    const worktree = base.kind === "worktree" ? worktrees.find((w) => w.id === base.id) : undefined;
    const exists =
      base.kind === "project"
        ? !!project && !project.hidden
        : base.kind === "worktree"
          ? !!worktree
          : base.kind === "space"
            ? spaces.some((s) => s.id === base.id)
            : vibes.some((v) => v.id === base.id);
    // The same predicate the layout keeps a draft by: one being typed in here still occupies the folder.
    const shownTabs = base.dir ? getBaseView(base)?.tabs : undefined;
    const occupied =
      !!base.dir &&
      sessions.some(
        (s) =>
          !s.supersededBy &&
          !s.archivedAt &&
          ((sessionDir(s) === base.dir &&
            (base.kind === "worktree" ? s.worktreeId === base.id : s.projectId === base.id && !s.worktreeId)) ||
            (keepsDraft(s, base) && !!shownTabs?.[`agent:${s.id}`])),
      );
    const prev = seen.current?.key === key ? seen.current : null;
    seen.current = { key, exists, occupied, projectId: worktree?.projectId ?? prev?.projectId ?? null };

    if (project?.hidden) {
      navigate("/", { replace: true });
      return;
    }
    // Gone while open, or a link to something already gone.
    if (!exists && (prev?.exists ?? true)) {
      const parent = base.kind === "worktree" ? projects.find((p) => p.id === prev?.projectId)?.id : undefined;
      const what = { project: "project", worktree: "worktree", space: "space", vibe: "Vibe" }[base.kind];
      showToast(base.kind === "space" ? "This space was deleted." : `That ${what} is gone.`);
      navigate(parent ? `/project/${parent}` : "/", { replace: true });
      return;
    }
    if (prev?.occupied && !occupied && base.dir && (base.kind === "project" || base.kind === "worktree")) {
      const pinned = folders[folderListKey(base.kind, base.id)]?.some((f) => f.dir === base.dir && f.pinnedAt);
      if (pinned) return;
      showToast(`Nothing runs in /${base.dir} any more.`);
      navigate(pathForBase({ ...base, dir: "" }), { replace: true });
    }
  }, [base, key, listLoaded, projects, worktrees, sessions, spaces, vibes, folders, navigate]);
}
