import type { Session } from "@/api/types";

/** Unread = an agent turn ended after the user last looked. Sessions with no recorded turn are read. */
export function isUnread(s: Pick<Session, "type" | "lastTurnEndedAt" | "lastViewedAt">): boolean {
  if (s.type !== "agent" || !s.lastTurnEndedAt) return false;
  if (!s.lastViewedAt) return true;
  return Date.parse(s.lastTurnEndedAt) > Date.parse(s.lastViewedAt);
}
