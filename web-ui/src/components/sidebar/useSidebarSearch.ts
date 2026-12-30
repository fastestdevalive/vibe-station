import { useCallback, useMemo } from "react";
import type { Project, Session, Worktree } from "@/api/types";
import { useVisibleWorktrees } from "@/components/bulk-worktrees";
import { fuzzyScore } from "@/lib/fuzzyMatch";
import { draftLabel, sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { isSupersededSession } from "@/lib/sessionVisibility";
import { useAgentsOnScreen } from "./useAgentsOnScreen";
import type { useSidebarData } from "./useSidebarData";

/** What a search query matches, and the lists filtered by it. An empty query passes everything. */
export function useSidebarSearch(
  data: ReturnType<typeof useSidebarData>,
  trimmedQuery: string,
  hideInactiveWorktrees: boolean,
) {
  const {
    projects,
    worktreeMap,
    agentsByWorktree,
    subagentDrafts,
    sessionById,
    directSessionMap,
    projectById,
    draftsByProject,
    orderedPinnedItems,
    orderedTopLevelItems,
  } = data;

  const matchText = useCallback(
    (text: string | null | undefined): boolean => {
      if (!text || !trimmedQuery) return false;
      return fuzzyScore(trimmedQuery, text) !== null;
    },
    [trimmedQuery],
  );

  const sessionMatchesQuery = useCallback(
    (s: Session): boolean => {
      if (!trimmedQuery) return true;
      // Deliberately NOT matching `s.id`/`s.modeId` — both are opaque hex-ish
      // strings, so a short query like "add" or "cafe" fuzzy-subsequence-matches
      // almost every row and floods the results (found in review).
      return matchText(sessionLabel(s)) || matchText(s.name);
    },
    [trimmedQuery, matchText],
  );

  const worktreeMatchesQuery = useCallback(
    (w: Worktree): boolean => {
      if (!trimmedQuery) return true;
      // `w.id` deliberately excluded — same id-flooding reasoning as `sessionMatchesQuery`.
      if (matchText(worktreeLabel(w)) || matchText(w.branch)) {
        return true;
      }
      const wtSessions = agentsByWorktree[w.id] ?? [];
      return wtSessions.some((s) => !isSupersededSession(s, sessionById) && sessionMatchesQuery(s));
    },
    [trimmedQuery, matchText, agentsByWorktree, sessionMatchesQuery, sessionById],
  );

  const filteredPinnedItems = useMemo(() => {
    if (!trimmedQuery) return orderedPinnedItems;
    return orderedPinnedItems.filter((item) => {
      if (item.kind === "session") {
        const sess = item.data;
        const proj = sess.projectId != null ? projectById[sess.projectId] : undefined;
        return (
          sessionMatchesQuery(sess) ||
          matchText(proj?.name)
        );
      } else {
        const w = item.data;
        const proj = projectById[w.projectId];
        return (
          worktreeMatchesQuery(w) ||
          matchText(proj?.name)
        );
      }
    });
  }, [orderedPinnedItems, trimmedQuery, sessionMatchesQuery, worktreeMatchesQuery, matchText, projectById]);


  const projectDirectlyMatches = useCallback(
    (p: Project) => {
      if (!trimmedQuery) return true;
      return matchText(p.name); // `p.id` excluded — same id-flooding reasoning as above
    },
    [trimmedQuery, matchText],
  );

  const agentsOnScreen = useAgentsOnScreen();
  // "Hide done" keeps a worktree that holds a draft; a "New subagent" one counts through its parent.
  const onScreen = useMemo(
    () => new Set([...agentsOnScreen, ...subagentDrafts.map((d) => d.parentSessionId!)]),
    [agentsOnScreen, subagentDrafts],
  );

  /** projectId -> the worktree rows this render would show (hide-done +
   *  search, archived excluded). Hoisted out of the per-project IIFE so the
   *  project row can offer "Select all" over exactly the visible rows, whether
   *  or not the project is expanded (bulk-worktrees Phase 2). */
  const visibleWorktrees = useVisibleWorktrees({
    projects,
    hideInactiveWorktrees,
    trimmedQuery,
    projectDirectlyMatches,
    worktreeMatchesQuery,
    onScreen,
  });

  const projectHasMatchingChild = useCallback(
    (p: Project) => {
      const directSessions = directSessionMap[p.id] ?? [];
      if (directSessions.some(sessionMatchesQuery)) return true;
      const directDrafts = draftsByProject[p.id]?.direct ?? [];
      if (directDrafts.some((d) => matchText(d.name) || matchText(draftLabel(d.draftPrompt)))) return true;
      const wtList = worktreeMap[p.id] ?? [];
      if (wtList.some(worktreeMatchesQuery)) return true;
      const wtDrafts = draftsByProject[p.id]?.worktree ?? [];
      if (wtDrafts.some((d) => matchText(d.name) || matchText(draftLabel(d.draftPrompt)))) return true;
      return false;
    },
    [directSessionMap, sessionMatchesQuery, draftsByProject, matchText, worktreeMap, worktreeMatchesQuery],
  );

  const projectMatchesQuery = useCallback(
    (p: Project) => {
      if (!trimmedQuery) return true;
      return projectDirectlyMatches(p) || projectHasMatchingChild(p);
    },
    [trimmedQuery, projectDirectlyMatches, projectHasMatchingChild],
  );

  const filteredTopLevelItems = useMemo(() => {
    if (!trimmedQuery) return orderedTopLevelItems;
    return orderedTopLevelItems.filter((item) => {
      if (item.kind === "global_draft") {
        const s = item.data;
        return matchText(s.name) || matchText(draftLabel(s.draftPrompt));
      }
      return projectMatchesQuery(item.data);
    });
  }, [orderedTopLevelItems, trimmedQuery, matchText, projectMatchesQuery]);

  return {
    matchText,
    sessionMatchesQuery,
    filteredPinnedItems,
    projectDirectlyMatches,
    visibleWorktrees,
    filteredTopLevelItems,
  };
}
