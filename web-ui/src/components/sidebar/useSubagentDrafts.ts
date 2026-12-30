/**
 * "New subagent" drafts for the sidebar. Unlike the other drafts they have no session on the server, only text kept
 * under their parent's scope, so their rows are made here: while the composer is on screen, and for as long as there
 * is text.
 */
import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { draftTextsUnder, subagentDraftScope, useDraftTextSelector } from "@/components/draftsync";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionDir } from "@/lib/sessionDir";
import { draftLabel } from "@/lib/sessionLabel";

const PREFIX = subagentDraftScope("");

/** The parent of a row made here; null for a real session. */
export const subagentDraftParent = (s: Session): string | null =>
  s.id.startsWith(PREFIX) ? s.id.slice(PREFIX.length) : null;

/** The parent whose "New subagent" composer a path shows. */
export function subagentParentOfPath(pathname: string): string | null {
  const id = /^\/draft\/subagent\/([^/]+)$/.exec(pathname)?.[1];
  return id ? decodeURIComponent(id) : null;
}

export function useSubagentDrafts(api: ApiInstance): Session[] {
  const { pathname } = useLocation();
  const sessions = useServerStore((s) => s.sessions);
  const open = subagentParentOfPath(pathname);
  // Labels only: the sidebar re-renders when a row's name changes, not on every keystroke.
  const typed = useDraftTextSelector(api, () =>
    JSON.stringify(draftTextsUnder(api, PREFIX).map(([scope, text]) => [scope.slice(PREFIX.length), draftLabel(text)])),
  );
  return useMemo(() => {
    const names = new Map(JSON.parse(typed) as [string, string][]);
    if (open && !names.has(open)) names.set(open, "New subagent…");
    return sessions.flatMap((parent): Session[] => {
      const name = names.get(parent.id);
      if (!name || parent.type !== "agent") return [];
      return [
        {
          id: subagentDraftScope(parent.id),
          worktreeId: parent.worktreeId,
          projectId: parent.projectId,
          ...(parent.vibeId ? { vibeId: parent.vibeId } : {}),
          dir: sessionDir(parent),
          type: "agent",
          state: "drafting",
          name,
          modeId: null,
          parentSessionId: parent.id,
          // Last among its parent's subagents, where a started one goes.
          sortOrder: Number.MAX_SAFE_INTEGER,
        } as Session,
      ];
    });
  }, [sessions, typed, open]);
}
