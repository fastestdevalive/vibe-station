/** The text that says where an agent lives: its worktree, its folder, or its project. */
import type { Project, Session, Vibe, Worktree } from "@/api/types";
import { sessionDir } from "@/lib/sessionDir";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { resolveSupersededChain } from "@/lib/sessionVisibility";

export interface PlaceLabel {
  icon: "worktree" | "folder" | "project" | "vibe";
  parts: string[];
  /** For its own icon. */
  project?: Project;
}

/** The lists a place is named from. */
export interface PlaceNames {
  worktrees: Worktree[];
  projects: Project[];
  vibes?: Vibe[];
}

/** The same checkout (or Vibe), whatever the folder. */
const sameCheckout = (a: Session, b: Session): boolean =>
  (a.vibeId ?? null) === (b.vibeId ?? null) && a.worktreeId === b.worktreeId && a.projectId === b.projectId;

export const samePlace = (a: Session, b: Session): boolean => sameCheckout(a, b) && sessionDir(a) === sessionDir(b);

/**
 * A worktree by its name (plus `/dir` for a folder in it), a project's folder as `/dir`, a direct agent by its project.
 * `beside` is an agent named next to this one: in the same checkout only the folder is said. Null while the place is
 * not loaded.
 */
export function placeLabel(s: Session, names: PlaceNames, beside?: Session): PlaceLabel | null {
  if (s.vibeId) {
    const vibe = names.vibes?.find((v) => v.id === s.vibeId);
    return { icon: "vibe", parts: [vibe?.name ?? "Vibe"] };
  }
  const dir = sessionDir(s);
  const folder = dir ? [`/${dir}`] : [];
  if (dir && beside && sameCheckout(s, beside)) return { icon: "folder", parts: folder };
  if (s.worktreeId) {
    const w = names.worktrees.find((x) => x.id === s.worktreeId);
    return w ? { icon: "worktree", parts: [worktreeLabel(w), ...folder] } : null;
  }
  if (dir) return { icon: "folder", parts: folder };
  const p = names.projects.find((x) => x.id === s.projectId);
  return p ? { icon: "project", parts: [p.name], project: p } : null;
}

export const placeText = (place: PlaceLabel): string => place.parts.join(" / ");

/** Called "main" ("Main 2" too): a name that says nothing without its place. */
const isMainName = (s: Session): boolean => /^main( \d+)?$/i.test(sessionLabel(s));

/** The agent this one reports to, following a reset. */
export function parentSession(s: Session, sessions: Session[]): Session | undefined {
  if (!s.parentSessionId) return undefined;
  const id = resolveSupersededChain(s.parentSessionId, sessions);
  return sessions.find((x) => x.id === id);
}

/** For a list that mixes places: the place to put before the name, or null when the name is enough. */
export function listPlace(s: Session, sessions: Session[], names: PlaceNames): PlaceLabel | null {
  if (s.type !== "agent" || s.vibeId || s.state === "drafting") return null;
  const parent = parentSession(s, sessions);
  return isMainName(s) || (parent && !samePlace(s, parent)) ? placeLabel(s, names) : null;
}
