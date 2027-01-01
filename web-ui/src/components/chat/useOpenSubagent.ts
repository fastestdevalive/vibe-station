import { useCallback, useContext } from "react";
import { UNSAFE_NavigationContext } from "react-router-dom";
import type { Session } from "@/api/types";
import { openSessionFromMap } from "@/components/map/openFromMap";
import { useWorkspaceStore } from "@/hooks/useStore";
import { openSubagentSession } from "@/lib/openSession";

/**
 * The tap handler for subagent / parent chips and rows: on the map, agents select on the map
 * (or navigate keeping the map); otherwise same-worktree agents switch in place and others navigate.
 * Router-optional (reads the navigation context, never throws outside a Router).
 */
export function useOpenSubagent(from: Session | undefined): (target: Session) => void {
  const navigator = useContext(UNSAFE_NavigationContext)?.navigator;
  return useCallback(
    (target: Session) => {
      if (!from) return;
      if (openSessionFromMap(target)) return;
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
