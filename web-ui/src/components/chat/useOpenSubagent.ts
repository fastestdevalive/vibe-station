import { useCallback, useContext } from "react";
import { UNSAFE_NavigationContext } from "react-router-dom";
import type { Session } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { openSubagentSession } from "@/lib/openSession";

/**
 * The tap handler for subagent / parent chips and rows: same-worktree agents switch in place,
 * anything else (another worktree, project or direct agent) is reached by navigating.
 * Router-optional (reads the navigation context, never throws outside a Router).
 */
export function useOpenSubagent(from: Session | undefined): (target: Session) => void {
  const navigator = useContext(UNSAFE_NavigationContext)?.navigator;
  return useCallback(
    (target: Session) => {
      if (!from) return;
      const st = useWorkspaceStore.getState();
      openSubagentSession(
        target,
        from,
        st,
        navigator ? (to) => navigator.push(to) : undefined,
      );
    },
    [from, navigator],
  );
}
