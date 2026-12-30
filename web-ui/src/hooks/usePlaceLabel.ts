import { useMemo } from "react";
import type { Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { listPlace, type PlaceLabel, type PlaceNames } from "@/lib/placeLabel";
import { useVibesStore } from "@/store/vibesStore";

export function usePlaceNames(): PlaceNames {
  const worktrees = useServerStore((s) => s.worktrees);
  const projects = useServerStore((s) => s.projects);
  const vibes = useVibesStore((s) => s.vibes);
  return useMemo(() => ({ worktrees, projects, vibes }), [worktrees, projects, vibes]);
}

/** `listPlace` from what the stores hold now. */
export function listPlaceNow(s: Session): PlaceLabel | null {
  const { sessions, worktrees, projects } = useServerStore.getState();
  return listPlace(s, sessions, { worktrees, projects });
}
