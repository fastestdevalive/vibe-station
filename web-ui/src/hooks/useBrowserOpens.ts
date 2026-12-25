/**
 * Agent `vst browser open` requests (`browser:open`). The daemon keeps each one until a window showing its scope
 * takes it, so this window takes a scope's opens only while that scope is on screen.
 */
import { useEffect, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { BrowserOpen, FileScope } from "@/api/types";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { openerKey, usePageOpenerStore } from "@/components/browser/comments/pageCommentStore";
import { checkoutOf } from "@/hooks/contentBridge";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useSpacesStore } from "@/store/spacesStore";
import { spaceSessionIds } from "@/lib/spaceMembership";
import { openReport, reportRow } from "@/lib/openReport";

/** The worktrees and projects of a space: its rules' bases and its sessions' checkouts. */
function spaceCheckouts(spaceId: string): string[] {
  const { sessions } = useServerStore.getState();
  const space = useSpacesStore.getState().spaces.find((s) => s.id === spaceId);
  if (!space) return [];
  const ids = new Set<string>();
  for (const m of space.members) if (m.kind !== "session" && m.baseId) ids.add(m.baseId);
  const members = new Set(spaceSessionIds(space, sessions));
  for (const s of sessions) {
    const id = members.has(s.id) ? (s.worktreeId ?? s.projectId) : null;
    if (id) ids.add(id);
  }
  return [...ids];
}

async function apply(api: ApiInstance, open: BrowserOpen): Promise<void> {
  // Comments on this page go to the agent that opened it.
  const key = open.kind === "dev" ? openerKey(open.url ?? "") : open.path;
  if (open.openedBy && key) usePageOpenerStore.getState().setOpenedBy(open.scopeId, key, open.openedBy);
  if (open.kind === "dev") {
    if (open.url) useWorkspaceStore.getState().openBrowserUrl(open.url, open.scopeId, "agent");
    return;
  }
  if (!open.path) return;
  // The artifact list decides which tab the report gets. It may not be loaded yet, or not list the report yet:
  // `vst artifact add` followed at once by the open gets here before `artifact:upserted`.
  if (!reportRow(open.scopeId, open.path)) {
    try {
      const res = await api.listArtifacts(open.scopeId, open.scopeKind);
      useArtifactsStore.getState().replace(open.scopeId, open.scopeKind, res);
    } catch {
      /* without the list the report opens as a file */
    }
  }
  openReport(open.scopeId, open.path, open.scopeKind, "agent");
}

/**
 * `contextId`: the checkout on screen, null until its splits are ready or when none is selected. `spaceId`: set
 * while a space's splits are on screen (desktop), whose checkouts show their opens too, on its Dashboard as well.
 */
export function useBrowserOpens(api: ApiInstance, contextId: string | null, spaceId: string | null): void {
  const seenRef = useRef(new Set<string>());
  // Both stores decide the member checkouts, so re-render (and recompute) when either changes.
  useServerStore((s) => (spaceId ? s.sessions : null));
  useSpacesStore((s) => (spaceId ? s.spaces : null));
  const scopesKey = [...new Set([...(contextId ? [contextId] : []), ...(spaceId ? spaceCheckouts(spaceId) : [])])].join(
    "\n",
  );

  useEffect(() => {
    if (!scopesKey) return undefined;
    const scopes = scopesKey.split("\n");
    const take = (scopeKind: FileScope, scopeId: string) => {
      void api.takeBrowserOpens({ scopeKind, scopeId }).then(
        async ({ opens }) => {
          for (const open of opens) {
            if (seenRef.current.has(open.openId)) continue;
            seenRef.current.add(open.openId);
            await apply(api, open);
          }
        },
        () => {
          /* best-effort: it stays queued on the daemon */
        },
      );
    };
    const takeAll = () => {
      for (const id of scopes) take(checkoutOf(id).kind as FileScope, id);
    };
    takeAll();
    const offOpen = api.on("browser:open", (ev) => {
      if (ev.type !== "browser:open") return;
      if (scopes.includes(ev.scopeId)) take(ev.scopeKind, ev.scopeId);
    });
    const offOpenWs = api.on("ws:open", takeAll);
    return () => {
      offOpen();
      offOpenWs();
    };
  }, [api, scopesKey]);
}
