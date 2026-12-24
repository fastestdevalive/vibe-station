import { useEffect, useRef } from "react";
import { useLocation, useNavigate, type Location } from "react-router-dom";
import type { ApiInstance } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { openAppDialog } from "@/lib/appDialogs";
import { visibleTabs, groupOrder, type BaseRef } from "@/lib/baseLayout";
import { baseOfSession, parseBasePath } from "@/lib/baseRoutes";
import { registerCommand } from "@/lib/commands";
import { importWorkspaces } from "@/lib/importWorkspaces";
import { showToast } from "@/lib/toast";
import { getBaseView } from "@/store/baseLayoutStore";
import { useSpacesStore } from "@/store/spacesStore";
import { createEmptySpace } from "./spaceActions";
import { getOrderedSpaces } from "./spaceData";
import { registerSpaceDrops } from "./spaceDrop";

/** The base on screen: from the route, or the place of the session a `/session/:id` route shows. */
export function currentBase(location: Pick<Location, "pathname" | "search">): BaseRef | null {
  const base = parseBasePath(location.pathname, location.search);
  if (base) return base;
  const id = location.pathname.match(/^\/session\/([^/]+)/)?.[1];
  const session = id && useServerStore.getState().sessions.find((s) => s.id === decodeURIComponent(id));
  return session ? baseOfSession(session) : null;
}

/** ⇧⌘S and every "Save layout as space" entry. Says why when there is nothing to save. */
export function saveLayoutAsSpace(base: BaseRef | null): void {
  if (!base || base.kind === "vibe") {
    showToast("Open a place or a space first: there is no layout here to save.");
    return;
  }
  const view = getBaseView(base);
  if (!view || !groupOrder(view).some((g) => visibleTabs(view, g).some((t) => t.kind === "agent"))) {
    showToast("No agent tabs on screen to save. Open a few agents, arrange them, then save.");
    return;
  }
  openAppDialog({ kind: "save-space", base });
}

/** ⌃⌘A: add agents to the space on screen, else the first one, else a new one. */
function addAgentsToCurrentSpace(api: ApiInstance, base: BaseRef | null): void {
  const spaceId = base?.kind === "space" ? base.id : getOrderedSpaces()[0]?.id;
  if (spaceId) openAppDialog({ kind: "add-agents", spaceId });
  else void createEmptySpace(api);
}

/** Registers the saveSpace / addToSpace commands and drop rules, and imports saved Workspaces once. */
export function useSpaceIntegration(api: ApiInstance): void {
  const location = useLocation();
  const navigate = useNavigate();
  const locationRef = useRef(location);
  locationRef.current = location;

  useEffect(() => {
    const offs = [
      registerCommand("saveSpace", { run: () => saveLayoutAsSpace(currentBase(locationRef.current)) }),
      registerCommand("addToSpace", { run: () => addAgentsToCurrentSpace(api, currentBase(locationRef.current)) }),
      registerSpaceDrops(api),
    ];
    return () => offs.forEach((off) => off());
  }, [api]);

  const sessionsLoaded = useServerStore((s) => s.loaded);
  const spacesLoaded = useSpacesStore((s) => s.loaded);
  const imported = useRef(false);
  useEffect(() => {
    if (imported.current || !sessionsLoaded || !spacesLoaded) return;
    imported.current = true;
    if (Object.keys(useWorkspaceStore.getState().workspaceDocs).length === 0) return;
    void importWorkspaces(api, useServerStore.getState().sessions);
  }, [api, sessionsLoaded, spacesLoaded]);

  // An old `/workspaces/:id` link goes to the space it became.
  const oldId = location.pathname.match(/^\/workspaces\/([^/]+)/)?.[1];
  const newId = useSpacesStore((s) => (oldId ? s.spaces.find((x) => x.importKey === decodeURIComponent(oldId))?.id : undefined));
  useEffect(() => {
    if (newId) navigate(`/spaces/${encodeURIComponent(newId)}`, { replace: true });
  }, [newId, navigate]);
}
