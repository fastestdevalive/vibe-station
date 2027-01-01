/*
 * Who may lead whom, with the words shown when the answer is no. The daemon decides
 * (`vst-routes/src/session_parent.rs`); this says so before you drop.
 */
import type { Session } from "@/api/types";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { sessionLabel } from "@/lib/sessionLabel";

export type RefusalReason = "self" | "loop" | "lead" | "terminal" | "draft" | "archived";

export interface Refusal {
  reason: RefusalReason;
  /** Short: on the dragged chip and beside a row of the picker. */
  title: string;
  /** A full sentence: the toast. */
  text: string;
}

const no = (reason: RefusalReason, title: string, text: string): Refusal => ({ reason, title, text });

/** The agent `s` reports to now, past replaced sessions. */
export function currentLead(s: Session, sessions: Session[]): Session | null {
  if (!s.parentSessionId) return null;
  const id = resolveSupersededChain(s.parentSessionId, sessions);
  return sessions.find((x) => x.id === id) ?? null;
}

/** Whether `id` is met on the way up from `from`, through leads and replacements. */
function isAbove(id: string, from: Session, sessions: Session[]): boolean {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length) {
    const s = queue.pop()!;
    for (const next of [s.parentSessionId, s.supersededBy]) {
      if (!next || seen.has(next)) continue;
      if (next === id) return true;
      seen.add(next);
      const found = byId.get(next);
      if (found) queue.push(found);
    }
  }
  return false;
}

/** Why `child` cannot report to `target`, or null when it can. */
export function leadRefusal(child: Session, target: Session, sessions: Session[]): Refusal | null {
  if (target.type !== "agent") return no("terminal", "Terminals can't lead", "A terminal can't lead an agent.");
  if (target.state === "drafting") return no("draft", "Drafts can't lead", "A draft can't lead an agent. Start it first.");
  if (target.archivedAt || target.supersededBy) return no("archived", "Archived, can't lead", "An archived agent can't lead.");
  const c = sessionLabel(child);
  const p = sessionLabel(target);
  if (child.state === "drafting") return no("draft", "Drafts can't report", "A draft can't report to anyone. Start it first.");
  if (child.archivedAt || child.supersededBy) return no("archived", "Archived, can't report", "An archived agent can't report to anyone.");
  if (child.id === target.id) return no("self", "Can't lead itself", `${c} can't report to itself.`);
  if (isAbove(child.id, target, sessions)) {
    const up = currentLead(target, sessions);
    const through = up && up.id !== child.id ? ` through ${sessionLabel(up)}` : "";
    return no("loop", "Would make a loop", `${p} already reports to ${c}${through}, so that would make a loop.`);
  }
  if (currentLead(child, sessions)?.id === target.id) return no("lead", "Its lead now", `${c} already reports to ${p}.`);
  return null;
}
