import { AlertTriangle } from "lucide-react";
import type { DiffStatEntry } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";

/** `+N −N` LOC indicator (item 10, Decision 11, poller-redesign Phase 5.4).
 *  Renders:
 *  - "ok": +N −N (nothing if zero-diff)
 *  - "unknown": muted …
 *  - "unavailable": – (with tooltip)
 *  - "broken": warning icon (with repair hint tooltip) */
function DiffStatBadge({
  stat,
}: {
  stat: DiffStatEntry | { insertions: number; deletions: number; state?: string; hint?: string } | null | undefined;
}) {
  if (!stat) return null;
  const state = stat.state ?? "ok";
  if (state === "ok") {
    if (stat.insertions === 0 && stat.deletions === 0) return null;
    return (
      <span className="wt-row__diffstat">
        {stat.insertions > 0 ? <span className="vcs-graph__add">+{stat.insertions}</span> : null}
        {stat.deletions > 0 ? <span className="vcs-graph__del">−{stat.deletions}</span> : null}
      </span>
    );
  }
  if (state === "unknown") {
    return (
      <span className="wt-row__diffstat wt-row__diffstat--unknown" title="Diffstat unknown">
        …
      </span>
    );
  }
  if (state === "unavailable") {
    return (
      <span className="wt-row__diffstat wt-row__diffstat--unavailable" title={stat.hint ?? "Diffstat unavailable"}>
        –
      </span>
    );
  }
  if (state === "broken") {
    return (
      <span className="wt-row__diffstat wt-row__diffstat--broken" title={stat.hint ?? "git worktree repair"}>
        <AlertTriangle size={12} className="wt-row__broken-icon" aria-label={stat.hint ?? "git worktree repair"} />
      </span>
    );
  }
  return null;
}

/** Per-row slice subscription: only this badge re-renders on its worktree's push. */
export function WorktreeDiffStatBadge({ worktreeId }: { worktreeId: string }) {
  const stat = useServerStore((s) => s.diffStats[worktreeId]);
  return <DiffStatBadge stat={stat ?? null} />;
}
