import type { Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey, type BaseRef } from "@/lib/baseLayout";
import { baseOfSession, openBase, openSession, parseBasePath } from "@/lib/baseRoutes";
import { sessionDir } from "@/lib/sessionDir";
import { ruleCovers } from "@/lib/spaceMembership";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { mapKeyForBase, useMapViewStore } from "@/store/mapViewStore";
import { useSpacesStore } from "@/store/spacesStore";
import { commitPendingPane, pickPaneOnMap } from "./motion/pendingPane";

/** The place in front: the tools pane's, else the one the address names. */
export function currentBase(): BaseRef | null {
  const toolsBase = useToolsBaseStore.getState().base;
  if (toolsBase) return toolsBase;
  if (typeof window === "undefined") return null;
  return parseBasePath(window.location.pathname, window.location.search);
}

/**
 * For moves the user makes from the sidebar, Quick Open or a map label: those keep the map in front, so a
 * destination reached from a map view is opened as one. Links from content leave the map instead.
 */
function stayOnMap(fromBase: BaseRef | null, destBase: BaseRef): boolean {
  const origin = fromBase ?? currentBase();
  if (!origin) return false;
  const mapStore = useMapViewStore.getState();
  if (mapStore.viewByPlace[baseKey(origin)] !== "map") return false;
  mapStore.setView(baseKey(destBase), "map");
  return true;
}

/** True when `session` belongs to `destBase`. */
export function sessionBelongsToBase(session: Session, destBase: BaseRef): boolean {
  if (destBase.kind === "vibe") return session.vibeId === destBase.id;
  if (destBase.kind === "space") {
    const space = useSpacesStore.getState().spaces.find((s) => s.id === destBase.id);
    if (!space) return false;
    return space.members.some((m) => (m.kind === "session" && m.sessionId === session.id) || ruleCovers(m, session));
  }
  if (destBase.kind === "worktree") {
    if (session.worktreeId !== destBase.id) return false;
    return destBase.dir ? sessionDir(session) === destBase.dir : true;
  }
  // Project
  if (session.vibeId || session.projectId !== destBase.id) return false;
  if (destBase.dir) return !session.worktreeId && sessionDir(session) === destBase.dir;
  return true;
}

/**
 * Explicit selection from outside the map (sidebar agent row, Quick Open agent result).
 * Keeps the map on if currently in map view and selects the agent on its map.
 */
export function selectFromOutside(
  session: Pick<Session, "id" | "type" | "vibeId" | "worktreeId" | "projectId" | "dir" | "state" | "draftConfig">,
  fromBase: BaseRef | null,
  opts?: { inSpace?: string },
): void {
  const destBase: BaseRef | null = opts?.inSpace
    ? { kind: "space", id: opts.inSpace, dir: "" }
    : baseOfSession(session);
  if (!destBase) return;

  // The map's pane shows neither a terminal nor a draft's composer: a draft tab and a terminal are in Tabs.
  const drafting = session.state === "drafting";
  if (drafting || session.type === "terminal") {
    if (drafting && session.draftConfig?.entryPoint !== "tab") return;
    commitPendingPane();
    useMapViewStore.getState().setView(baseKey(destBase), "tabs");
    return;
  }

  const stayed = stayOnMap(fromBase, destBase);
  const mapStore = useMapViewStore.getState();
  if (stayed || mapStore.viewByPlace[baseKey(destBase)] === "map") {
    const { worktrees } = useServerStore.getState();
    const mapKey = mapKeyForBase(destBase, worktrees);
    // Another map (or one that cannot wait): what waits is applied first, so it does not undo this pick.
    if (!pickPaneOnMap(mapKey, session.id)) {
      commitPendingPane();
      mapStore.select(mapKey, session.id);
    }
  }
}

/**
 * Explicit place click from outside the map (worktree, folder, project, space, vibe).
 * Keeps the map on if currently in map view, and clears any open map chat from outside `destBase`.
 */
export function frame(fromBase: BaseRef | null, destBase: BaseRef): void {
  // A chat still on its way in counts as open.
  commitPendingPane();
  const stayed = stayOnMap(fromBase, destBase);
  const mapStore = useMapViewStore.getState();
  if (!stayed && mapStore.viewByPlace[baseKey(destBase)] !== "map") return;

  const { worktrees, sessions } = useServerStore.getState();
  const mapKey = mapKeyForBase(destBase, worktrees);
  const selId = mapStore.selectedByMap[mapKey];
  if (!selId) return;

  const selSession = sessions.find((s) => s.id === selId);
  if (!selSession || !sessionBelongsToBase(selSession, destBase)) {
    mapStore.select(mapKey, null);
  }
}

/**
 * A row that stands for a place but opens on `agent` (a worktree). With a chat open beside the map, that chat gives
 * way to `agent`, unless it is one of the place's own: that one stays, also when the place is on another map (from a
 * Space's map to the project's). With none open, the place is only framed.
 */
export function frameOrSwapChat(
  fromBase: BaseRef | null,
  destBase: BaseRef,
  agent: Parameters<typeof selectFromOutside>[0] | undefined,
): void {
  commitPendingPane();
  const origin = fromBase ?? currentBase();
  const { viewByPlace, selectedByMap } = useMapViewStore.getState();
  const { worktrees, sessions } = useServerStore.getState();
  const originKey = origin && viewByPlace[baseKey(origin)] === "map" ? mapKeyForBase(origin, worktrees) : null;
  const openId = originKey ? selectedByMap[originKey] : null;
  const open = sessions.find((s) => s.id === openId);
  const stays = !!open && sessionBelongsToBase(open, destBase);
  const next = stays ? open : agent;
  const alreadyThere = stays && originKey === mapKeyForBase(destBase, worktrees);
  if (open && !alreadyThere && next?.type === "agent" && next.state !== "drafting") selectFromOutside(next, fromBase);
  else frame(fromBase, destBase);
}

/** Open a session from a list: beside the map when its place shows one, in Tabs otherwise. */
export function openAgent(sessionId: string, opts?: { inSpace?: string }): void {
  const session = useServerStore.getState().sessions.find((s) => s.id === sessionId);
  if (session) selectFromOutside(session, null, opts);
  openSession(sessionId, opts);
}

/** Open a place from a list, keeping the map on if it is. */
export function openPlace(ref: BaseRef): void {
  frame(null, ref);
  openBase(ref);
}

/** A link or a reload straight to an agent of a place that shows its map: that agent is the one beside it. */
export function selectAgentInAddress(pathname: string, search: string, sessionId: string): void {
  const base = parseBasePath(pathname, search);
  if (!base) return;
  const mapStore = useMapViewStore.getState();
  if (mapStore.viewByPlace[baseKey(base)] !== "map") return;
  const { sessions, worktrees } = useServerStore.getState();
  const session = sessions.find((s) => s.id === sessionId);
  if (session?.type === "agent" && session.state !== "drafting") mapStore.select(mapKeyForBase(base, worktrees), sessionId);
}
