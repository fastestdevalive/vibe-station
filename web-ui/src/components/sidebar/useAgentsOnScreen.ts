import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useIsMobile } from "@/hooks/useIsMobile";
import { parseBasePath } from "@/lib/baseRoutes";
import { hasViews } from "@/lib/baseViews";
import { useBaseView } from "@/store/baseLayoutStore";

const NONE: ReadonlySet<string> = new Set();

/** Ids of the agents in the view a project, worktree or folder shows (desktop). "Hide done" keeps their rows. */
export function useAgentsOnScreen(): ReadonlySet<string> {
  const { pathname, search } = useLocation();
  const phone = useIsMobile();
  const base = useMemo(() => {
    const ref = phone ? null : parseBasePath(pathname, search);
    return ref && hasViews(ref) ? ref : null;
  }, [phone, pathname, search]);
  const view = useBaseView(base);
  return useMemo(() => {
    const tabs = (view?.area ?? []).flatMap((g) => view!.groups[g]?.tabs ?? []);
    const ids = tabs.filter((t) => t.startsWith("agent:")).map((t) => t.slice("agent:".length));
    return ids.length ? new Set(ids) : NONE;
  }, [view]);
}
