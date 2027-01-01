import { leavingMap, openPlaceFromMap, openSessionFromMap } from "../../components/map/openFromMap";
import { useServerStore } from "../../hooks/useServerStore";
import { useWorkspaceStore, type TileSpec } from "../../hooks/useStore";
import { commitTab } from "../baseLayout";
import { pathForBase } from "../baseRoutes";
import { openContent } from "../openContent";
import { openSubagentSession, routeForSession } from "../openSession";
import { isSplitContent, useToolsBaseStore } from "../toolsPaneView";
import { beginOpen, focusContext } from "./focusContext";
import { navigateTo } from "./linkNavigator";
import { emitLinkNotice } from "./linkNotice";
import { confirmedCommit } from "./refStore";
import type { LinkContext, LinkTarget } from "./types";

type EntityTarget = Extract<LinkTarget, { kind: "session" | "worktree" | "project" | "commit" }>;

/** The saved workspace the user is viewing (`/workspaces/:id`), if any. */
function currentDocId(): string | null {
  const m = /^\/workspaces\/([^/]+)/.exec(window.location.pathname);
  return m && m[1] ? decodeURIComponent(m[1]) : null;
}

/**
 * A mention must not pull the user out of a workspace that already shows the target: focus its tile
 * (scroll into view + flash) and report true; otherwise the caller navigates.
 */
function focusTileInCurrentDoc(match: (t: TileSpec, contextKey: string) => boolean): boolean {
  const docId = currentDocId();
  if (!docId) return false;
  const st = useWorkspaceStore.getState();
  const doc = st.workspaceDocs[docId];
  if (!doc) return false;
  // Prefer an agent tile over terminal/tools tiles of the same worktree.
  const rank = (t: TileSpec) => (t.kind === "agent" ? 0 : t.kind === "terminal" ? 1 : 2);
  const tile = doc.tiles
    .filter((t) => match(t, doc.contextKey))
    .sort((a, b) => rank(a) - rank(b))[0];
  if (!tile) return false;
  st.requestTileFocus(docId, tile.id);
  return true;
}

/** A confirmed commit: show its diff in the VCS tab of the link's context. */
function openCommit(sha: string, ctx: LinkContext): void | Promise<void> {
  if (!ctx.contextId) {
    emitLinkNotice("Can't open commits here");
    return;
  }
  const id = ctx.contextId;
  const run = () => {
    const full = confirmedCommit(ctx.scope, id, sha) ?? sha;
    const currentBase = useToolsBaseStore.getState().base;
    const canOpenSplit =
      isSplitContent() &&
      (!currentBase ||
        currentBase.kind === "space" ||
        currentBase.kind === "vibe" ||
        (currentBase.kind === ctx.scope && currentBase.id === id));
    if (canOpenSplit) {
      openContent(commitTab({ kind: ctx.scope, id }, full), { pin: true });
      return;
    }
    void focusContext({
      id,
      scope: ctx.scope,
      sessionId: ctx.sessionId,
      token: beginOpen(),
      tab: "vcs",
      write: () => useWorkspaceStore.getState().setVcsSelectedCommit(id, full),
    });
  };
  const leaving = leavingMap();
  if (leaving) {
    return leaving.then((left) => {
      if (left) run();
    });
  }
  run();
}

export function openEntityLink(t: EntityTarget, ctx: LinkContext): void | Promise<void> {
  if (t.kind === "commit") return openCommit(t.sha, ctx);
  const server = useServerStore.getState();

  if (t.kind === "worktree") {
    if (!server.worktrees.some((w) => w.id === t.id)) {
      emitLinkNotice("This worktree no longer exists");
      return;
    }
    if (focusTileInCurrentDoc((tile, key) => (tile.worktreeId ?? key) === t.id)) return;
    if (openPlaceFromMap({ kind: "worktree", id: t.id, dir: "" })) return;
    if (!navigateTo(`/worktree/${t.id}`)) emitLinkNotice("Could not open link");
    return;
  }

  if (t.kind === "project") {
    if (!server.projects.some((p) => p.id === t.id)) {
      emitLinkNotice("This project no longer exists");
      return;
    }
    if (openPlaceFromMap({ kind: "project", id: t.id, dir: "" })) return;
    if (!navigateTo(pathForBase({ kind: "project", id: t.id, dir: "" }))) emitLinkNotice("Could not open link");
    return;
  }

  const target = server.sessions.find((s) => s.id === t.id);
  if (!target) {
    emitLinkNotice("This session no longer exists");
    return;
  }
  if (focusTileInCurrentDoc((tile) => tile.sessionId === t.id)) return;
  if (openSessionFromMap(target)) return;

  const origin = ctx.sessionId ? server.sessions.find((s) => s.id === ctx.sessionId) : undefined;
  if (origin && !window.location.pathname.startsWith("/workspaces/")) {
    openSubagentSession(target, origin, useWorkspaceStore.getState(), (to) => {
      navigateTo(to);
    });
    return;
  }
  if (!navigateTo(routeForSession(target))) emitLinkNotice("Could not open link");
}
