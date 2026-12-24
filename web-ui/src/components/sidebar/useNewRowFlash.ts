import { useEffect, useRef, type RefObject } from "react";
import { canAnimate, reducedMotion, sbMs } from "./motion";

/** Briefly tint the row of an agent or worktree that just appeared (not the ones there at load). */
export function useNewRowFlash(rootRef: RefObject<HTMLElement | null>, ids: string[]) {
  const seen = useRef<Set<string> | null>(null);
  const key = [...ids].sort().join(",");
  useEffect(() => {
    if (ids.length === 0) return;
    const before = seen.current;
    seen.current = new Set([...(before ?? []), ...ids]);
    const root = rootRef.current;
    if (!before || !root || !canAnimate() || reducedMotion()) return;
    for (const id of ids.filter((i) => !before.has(i))) {
      const row = root.querySelector(`[data-sb-source*='"${CSS.escape(id)}"'] .tree-row`);
      row?.animate([{ backgroundColor: "color-mix(in srgb, var(--status-working) 25%, transparent)" }, {}], {
        duration: sbMs(row, "--sb-dur-flash"),
        easing: "ease-out",
      });
    }
  }, [key]);
}
