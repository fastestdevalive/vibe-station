import type { CommentThread, Session } from "@/api/types";
import type { AgentRow } from "../data/agentRows";

/**
 * Who made what unattached drafts are about, as the server has it (`vst-review/src/comments/attach.rs`): the agent a thread
 * was last sent to, else the artifact's maker. A reset agent is followed to its replacement and a subagent to its
 * top-level parent; one that is no longer in the scope is skipped. There is no fallback: with no maker, nobody is
 * picked.
 */
export function likelyRecipient(
  drafted: readonly CommentThread[],
  artifactMaker: string | undefined,
  sessions: readonly Session[],
  rows: readonly AgentRow[],
): AgentRow | undefined {
  const lastSentTo = drafted
    .flatMap((t) => t.messages)
    .filter((m) => m.sentTo)
    .sort((a, b) => (a.sentAt ?? "").localeCompare(b.sentAt ?? ""))
    .pop()?.sentTo;
  const byId = (id: string | null | undefined) => sessions.find((s) => s.id === id);
  const current = (id: string | null | undefined) => {
    let s = byId(id);
    for (let i = 0; i < 32 && s?.archivedAt && byId(s.supersededBy); i++) s = byId(s.supersededBy);
    return s;
  };
  const topRow = (id: string | undefined) => {
    let s = current(id);
    for (let i = 0; i < 32; i++) {
      const parent = current(s?.parentSessionId);
      if (!parent || parent.id === s?.id) break;
      s = parent;
    }
    return rows.find((r) => r.id === s?.id);
  };
  return topRow(lastSentTo) ?? topRow(artifactMaker);
}
