/**
 * Two hosts (tabs, panels, reports) on one address share a `targetId`, and the daemon sends a command to the window,
 * not to one of them. So per target they are kept most recently focused first, and only the first one answers.
 *
 * The daemon drops a window's focus when its socket closes, so the targets this window was on are also kept oldest
 * first: reporting them again in that order leaves the same one current.
 */

interface Host {
  /** Tell the daemon this host is the focused one. */
  report: () => void;
}

const hostsByTarget = new Map<string, Host[]>();
/** Targets this window has focused, oldest first. */
let recent: string[] = [];
let replayQueued = false;

const forget = (targetId: string) => (recent = recent.filter((id) => id !== targetId));

export interface TargetClaim {
  isFirst: () => boolean;
  /** The user (or an agent's open) is now on this host. */
  promote: () => void;
  /** Leave; true when this was the target's last host. */
  release: () => boolean;
}

export function claimTarget(targetId: string, report: () => void): TargetClaim {
  const host: Host = { report };
  const others = () => (hostsByTarget.get(targetId) ?? []).filter((h) => h !== host);
  hostsByTarget.set(targetId, [...others(), host]);
  return {
    isFirst: () => hostsByTarget.get(targetId)?.[0] === host,
    promote: () => {
      hostsByTarget.set(targetId, [host, ...others()]);
      forget(targetId);
      recent.push(targetId);
    },
    release: () => {
      const rest = others();
      if (rest.length) {
        hostsByTarget.set(targetId, rest);
        return false;
      }
      hostsByTarget.delete(targetId);
      forget(targetId);
      return true;
    },
  };
}

/** After a reconnect: report every focused target again. Every host asks; it runs once. */
export function replayFocus(): void {
  if (replayQueued) return;
  replayQueued = true;
  queueMicrotask(() => {
    replayQueued = false;
    for (const id of recent) hostsByTarget.get(id)?.[0]?.report();
  });
}
