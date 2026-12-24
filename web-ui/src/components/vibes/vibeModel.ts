/** Pure helpers for the Vibe pages. */
import type { Session, SessionState, Vibe } from "@/api/types";
import { sessionStatus, type WorktreeRolledUpStatus } from "@/lib/worktreeStatus";
import { vibeRollup } from "@/store/vibesStore";

export const MEMORY_CAP = 200;

/** The folder New Vibe will likely get (the daemon may add a suffix for a folder only it can see). */
export function previewVibeFolder(name: string, vibes: Pick<Vibe, "folder">[]): { path: string; taken: boolean } {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "vibe";
  const taken = new Set(vibes.map((v) => v.folder.replace(/\/+$/, "").split("/").pop()));
  let next = slug;
  for (let n = 2; taken.has(next); n++) next = `${slug}-${n}`;
  return { path: `~/vibes/${next}`, taken: next !== slug };
}

/** A Vibe's agent chats, latest activity first. */
export function vibeChats(vibeId: string, sessions: Session[], states: Record<string, SessionState>): Session[] {
  const time = (s: Session) => s.lastActivityAt ?? s.createdAt;
  return vibeRollup(vibeId, sessions, states)
    .chats.filter((s) => s.type === "agent")
    .sort((a, b) => time(b).localeCompare(time(a)));
}

export function chatStatus(chat: Session, states: Record<string, SessionState>): WorktreeRolledUpStatus {
  return sessionStatus(states[chat.id] ?? chat.state, chat.pendingApprovals, chat.stateReason);
}

/** The badge of a Vibe: its most urgent chat (needs you, then working). */
export function vibeStatus(chats: Session[], states: Record<string, SessionState>): WorktreeRolledUpStatus {
  const all = chats.map((c) => chatStatus(c, states));
  if (all.includes("needs_approval")) return "needs_approval";
  if (all.includes("waiting_for_human")) return "waiting_for_human";
  return all.includes("working") ? "working" : "none";
}

/** A typed topic name as the daemon accepts it. */
export function topicSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Wire file id (`VIBE.md`, `MEMORY.md`, `topic:<name>`) as shown to the user. */
export function fileLabel(file: string): string {
  return file.startsWith("topic:") ? `memory/${file.slice("topic:".length)}.md` : file;
}

/** A working folder as shown: the home directory written as `~`. */
export function tildePath(path: string): string {
  return path.replace(/^(?:\/(?:home|Users)\/[^/]+|\/root)(?=\/)/, "~");
}
