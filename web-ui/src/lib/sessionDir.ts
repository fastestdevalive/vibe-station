import type { Session } from "@/api/types";

/**
 * The folder (relative to its checkout) a session belongs to.
 * The daemon stores a draft with `dir: ""` until it starts, so the draft's own config wins while drafting;
 * afterwards the config is the fallback for start events that carry no `dir`.
 */
export function sessionDir(s: Pick<Session, "dir" | "state" | "draftConfig">): string {
  if (s.state === "drafting") return s.draftConfig?.dir ?? s.dir ?? "";
  return s.dir || s.draftConfig?.dir || "";
}
