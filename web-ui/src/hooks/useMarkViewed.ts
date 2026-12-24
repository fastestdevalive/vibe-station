import { useEffect } from "react";
import { api } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { isUnread } from "@/lib/unread";

const DWELL_MS = 1000;
/** Turn already reported per session, so an unchanged row is never posted twice. */
const posted = new Map<string, string>();

/**
 * Mark a session viewed once its pane has been on screen, in a focused window, for 1 s. Only posts when
 * the session is unread; a new turn ending while visible posts again.
 */
export function useMarkViewed(sessionId: string | null | undefined, visible: boolean): void {
  const turn = useServerStore((s) => {
    const x = sessionId ? s.sessions.find((y) => y.id === sessionId) : undefined;
    return x && isUnread(x) ? x.lastTurnEndedAt! : null;
  });

  useEffect(() => {
    if (!sessionId || !visible || !turn) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const looking = () => document.visibilityState === "visible" && document.hasFocus();
    const stop = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const check = () => {
      if (!looking()) return stop();
      if (timer || posted.get(sessionId) === turn) return;
      timer = setTimeout(() => {
        timer = null;
        if (!looking()) return;
        posted.set(sessionId, turn);
        api
          .markSessionViewed(sessionId)
          .then((r) => useServerStore.getState().applySessionUpdated(sessionId, { lastViewedAt: r.lastViewedAt }))
          .catch(() => posted.delete(sessionId)); // retried on the next focus change
      }, DWELL_MS);
    };
    check();
    window.addEventListener("focus", check);
    window.addEventListener("blur", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      stop();
      window.removeEventListener("focus", check);
      window.removeEventListener("blur", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [sessionId, visible, turn]);
}
