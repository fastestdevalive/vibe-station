import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import { preloadMap } from "./loadMapLayer";
import { commitPendingPane, pickPaneOnMap } from "./motion/pendingPane";
import { checkoutOf } from "@/hooks/contentBridge";
import { useServerStore } from "@/hooks/useServerStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { baseKey, fileTab, type BaseRef } from "@/lib/baseLayout";
import { setLeaveMap } from "@/lib/commands";
import { baseOfSession, navigateTo, parseBasePath, pathForBase } from "@/lib/baseRoutes";
import { isContextActive } from "@/lib/links/focusContext";
import { routeForSession } from "@/lib/openSession";
import { getContentOpenerBaseKey, openContent, registerOpenContentGuard, subscribeContentOpener } from "@/lib/openContent";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { showToast } from "@/lib/toast";
import { isSplitContent, useToolsBaseStore } from "@/lib/toolsPaneView";
import { getBaseView, getFocusedTab, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { mapKeyForBase, useMapViewStore } from "@/store/mapViewStore";
import { currentBase, frame, selectFromOutside, sessionBelongsToBase } from "./mapNavigation";

const DEFAULT_WAIT_MS = 4000;

function isBaseReady(ref: BaseRef, sessionId: string): boolean {
  const key = baseKey(ref);
  const toolsBase = useToolsBaseStore.getState().base;
  if (!toolsBase || baseKey(toolsBase) !== key) return false;
  if ((ref.kind === "worktree" || ref.kind === "project") && !isContextActive(ref.id, ref.kind)) return false;
  if (getBaseView(ref) === null) return false;
  if (getContentOpenerBaseKey() !== key) return false;
  const focused = getFocusedTab(ref);
  if (!focused) return false;
  const head = resolveSupersededChain(sessionId, useServerStore.getState().sessions);
  return focused.id === `agent:${sessionId}` || focused.id === `agent:${head}`;
}

/**
 * Resolves true once the destination base is mounted on desktop, its layout and content opener are registered, and the
 * target agent tab is focused; resolves false on timeout.
 */
export function waitForBase(ref: BaseRef, sessionId: string, timeoutMs = DEFAULT_WAIT_MS): Promise<boolean> {
  if (isBaseReady(ref, sessionId)) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubTools();
      unsubWorkspace();
      unsubLayout();
      unsubOpener();
      unsubServer();
      resolve(ok);
    };

    const check = () => {
      if (isBaseReady(ref, sessionId)) done(true);
    };

    const timer = setTimeout(() => done(false), timeoutMs);
    const unsubTools = useToolsBaseStore.subscribe(check);
    const unsubWorkspace = useWorkspaceStore.subscribe(check);
    const unsubLayout = useBaseLayoutStore.subscribe(check);
    const unsubOpener = subscribeContentOpener(check);
    const unsubServer = useServerStore.subscribe(check);
  });
}

/** A route as `parseBasePath` takes it: path, then query. */
function splitRoute(route: string): [string, string] {
  const at = route.indexOf("?");
  return at < 0 ? [route, ""] : [route.slice(0, at), route.slice(at)];
}

/** True when what a base names has been deleted. Spaces not yet synced are not called gone. */
function isGone(ref: BaseRef): boolean {
  if (ref.kind === "worktree") return !useServerStore.getState().worktrees.some((w) => w.id === ref.id);
  if (ref.kind === "project") return !useServerStore.getState().projects.some((p) => p.id === ref.id);
  if (ref.kind === "vibe") return !useVibesStore.getState().vibes.some((v) => v.id === ref.id);
  const { spaces, loaded } = useSpacesStore.getState();
  return loaded && !spaces.some((s) => s.id === ref.id);
}

/**
 * Switch a place to Map, or return to the map stored in `returnTo` when leaving from the place where `leaveMapForAgent`
 * landed.
 */
export function enterMapForPlace(currentBase: BaseRef): void {
  void preloadMap();
  const mapStore = useMapViewStore.getState();
  const { sessions, worktrees } = useServerStore.getState();
  const curKey = baseKey(currentBase);
  const ret = mapStore.returnTo;
  const retBase = ret ? parseBasePath(...splitRoute(ret.route)) : null;

  if (ret && ret.leftAt === curKey && retBase && !isGone(retBase)) {
    const resolvedId = resolveSupersededChain(ret.agentId, sessions);
    // Set hold BEFORE navigating so the pane stays mounted across the route change.
    mapStore.holdPane(resolvedId);
    mapStore.select(ret.mapKey, resolvedId);
    mapStore.setReturnTo(null);
    mapStore.setView(baseKey(retBase), "map");
    const currentPath = typeof window !== "undefined" ? window.location.pathname + window.location.search : "";
    if (currentPath !== ret.route) navigateTo(ret.route);
    return;
  }

  mapStore.setReturnTo(null);
  mapStore.setView(curKey, "map");
  const mapKey = mapKeyForBase(currentBase, worktrees);
  const selected = mapStore.selectedByMap[mapKey];
  if (selected) {
    const resolvedId = resolveSupersededChain(selected, sessions);
    const s = sessions.find((x) => x.id === resolvedId);
    if (s && s.state !== "drafting") mapStore.holdPane(resolvedId);
  }
}

/**
 * Leave the map for the currently selected agent's place in Tabs. No-op true when the map is off; false (+ notice) on
 * timeout. On phones, switches the destination place to Tabs and returns true without waiting for a desktop opener.
 */
export async function leaveMapForAgent(from?: BaseRef | null, timeoutMs = DEFAULT_WAIT_MS): Promise<boolean> {
  // Tabs pressed mid-slide lands on the agent just picked.
  commitPendingPane();
  const base = from ?? currentBase();
  if (!base) return true;

  const curKey = baseKey(base);
  const selected = selectedMapAgent(base);
  if (!selected) return true;
  const mapStore = useMapViewStore.getState();
  const { mapKey, agentId, session } = selected;

  if (!agentId) {
    mapStore.setView(curKey, "tabs");
    return true;
  }

  if (!session) {
    mapStore.select(mapKey, null);
    mapStore.setView(curKey, "tabs");
    return true;
  }

  const resolvedId = session.id;
  const destBase = baseOfSession(session) ?? base;
  const destKey = baseKey(destBase);

  mapStore.holdPane(resolvedId);
  if (destKey !== curKey) {
    mapStore.setReturnTo({
      route: typeof window !== "undefined" ? window.location.pathname + window.location.search : pathForBase(base),
      mapKey,
      agentId: resolvedId,
      leftAt: destKey,
    });
  } else {
    mapStore.setReturnTo(null);
  }
  mapStore.setView(destKey, "tabs");

  const isPhone = typeof window !== "undefined" && !!window.matchMedia?.(MOBILE_QUERY).matches;
  const targetPath = pathForBase(destBase, resolvedId);
  const currentPath = typeof window !== "undefined" ? window.location.pathname + window.location.search : "";
  if (currentPath !== targetPath) {
    navigateTo(targetPath);
  }
  if (curKey === destKey && !isPhone) {
    useBaseLayoutStore.getState().activateTab(destBase, `agent:${resolvedId}`);
  }

  if (isPhone) return true;

  const ok = await waitForBase(destBase, resolvedId, timeoutMs);
  if (!ok) {
    showToast("Couldn't open that agent in Tabs.");
  }
  return ok;
}

/**
 * The map on `base` (the one on screen when not given) and the agent selected on it, or null when no map is open.
 * `session` is the newest of the selected agent's chain, absent when it is gone.
 */
export function selectedMapAgent(base: BaseRef | null = activeMapBase()) {
  if (!base) return null;
  const mapStore = useMapViewStore.getState();
  if (mapStore.viewByPlace[baseKey(base)] !== "map") return null;
  const { sessions, worktrees } = useServerStore.getState();
  const mapKey = mapKeyForBase(base, worktrees);
  const agentId = mapStore.selectedByMap[mapKey] ?? null;
  const head = agentId ? resolveSupersededChain(agentId, sessions) : null;
  const session = head ? sessions.find((s) => s.id === head && !s.archivedAt) : undefined;
  return { base, mapKey, agentId, session };
}

/** Return the active base if the map is currently open on it, else null. */
function activeMapBase(): BaseRef | null {
  const base = currentBase();
  if (!base) return null;
  return useMapViewStore.getState().viewByPlace[baseKey(base)] === "map" ? base : null;
}

/** With the map open, leaves it for its selected agent; null (and nothing to wait for) when it is not. */
export function leavingMap(): Promise<boolean> | null {
  return activeMapBase() ? leaveMapForAgent() : null;
}

/**
 * A file picked in the tools pane beside the map. Asked for directly: the store records no open when the same file
 * was the last one opened, so nothing else would leave the map.
 */
export function openFileFromMap(contextId: string, path: string, pin: boolean): void {
  commitPendingPane();
  if (!activeMapBase() || !isSplitContent()) return;
  openContent(fileTab(checkoutOf(contextId), path, { preview: !pin }), { pin });
}

/** Switch the current place from Map to Tabs without navigating to the selected agent. */
export function exitMapInPlace(): void {
  commitPendingPane();
  const cur = activeMapBase();
  if (!cur) return;
  useMapViewStore.getState().setView(baseKey(cur), "tabs");
}

/** Show a session of the chain, often an earlier one. The map's pane only has the newest, so this goes to Tabs. */
export function showSession(sessionId: string): void {
  exitMapInPlace();
  useWorkspaceStore.getState().setActiveSession(sessionId);
}

/**
 * Handle a worktree/project link while on the map: keep the map on (frame on this map or navigate keeping the map).
 * Returns false when the map is off so callers run their normal Tabs navigation.
 */
export function openPlaceFromMap(dest: BaseRef): boolean {
  const cur = activeMapBase();
  if (!cur) return false;
  frame(cur, dest);
  navigateTo(pathForBase(dest));
  return true;
}

let shownAgents: { mapKey: string; ids: Set<string> } | null = null;

/** Record which agent ids are drawn on `mapKey` (cleared on unmount). */
export function setShownAgents(mapKey: string, ids: string[] | null): void {
  if (ids === null) {
    if (shownAgents?.mapKey === mapKey) shownAgents = null;
    return;
  }
  shownAgents = { mapKey, ids: new Set(ids) };
}

/**
 * Handle a session link while on the map: select on this map if it belongs here, else navigate keeping the map on.
 * Returns false when the map is off, and for a terminal or draft: those switch their place to Tabs, where the
 * caller then opens them.
 */
export function openSessionFromMap(target: Parameters<typeof sessionBelongsToBase>[0]): boolean {
  const cur = activeMapBase();
  if (!cur) return false;
  if (target.type !== "agent" || target.state === "drafting") {
    const dest = baseOfSession(target);
    if (dest) useMapViewStore.getState().setView(baseKey(dest), "tabs");
    return false;
  }
  const { worktrees } = useServerStore.getState();
  const curMapKey = mapKeyForBase(cur, worktrees);
  const destBase = baseOfSession(target);
  const destMapKey = destBase ? mapKeyForBase(destBase, worktrees) : null;

  if (
    (shownAgents?.mapKey === curMapKey && shownAgents.ids.has(target.id)) ||
    sessionBelongsToBase(target, cur) ||
    destMapKey === curMapKey
  ) {
    if (!pickPaneOnMap(curMapKey, target.id)) {
      commitPendingPane();
      useMapViewStore.getState().select(curMapKey, target.id);
    }
    return true;
  }

  // Before leaving for the other map, so a close still sliding does not undo this pick.
  commitPendingPane();
  selectFromOutside(target, cur);
  navigateTo(routeForSession(target));
  return true;
}

registerOpenContentGuard((opts) => {
  if (opts.quiet || opts.agent) return;
  const cur = activeMapBase();
  if (!cur) return;
  useMapViewStore.getState().setView(baseKey(cur), "tabs");
});

setLeaveMap(exitMapInPlace);
