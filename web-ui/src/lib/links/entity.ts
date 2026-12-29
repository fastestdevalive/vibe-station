import type { Project, Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { listPlace, placeLabel, placeText } from "@/lib/placeLabel";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import type { EntityKind } from "./types";

/**
 * An agent/terminal session, worktree or project the server store knows, as text can refer to it.
 * `place` is set where the name alone says nothing out of context (`lib/placeLabel.ts`), and for an unnamed session.
 */
export type EntityRef =
  | { kind: "session"; record: Session; place?: string }
  | { kind: "worktree"; record: Worktree }
  | { kind: "project"; record: Project };

/**
 * One id index per store array reference, so each candidate is an O(1) lookup instead of a scan on every
 * store update (a long message can hold dozens of candidates).
 */
const indexes = new WeakMap<ReadonlyArray<{ id: string }>, Map<string, unknown>>();
function findById<T extends { id: string }>(list: ReadonlyArray<T>, id: string): T | undefined {
  let index = indexes.get(list) as Map<string, T> | undefined;
  if (!index) {
    index = new Map(list.map((x) => [x.id, x]));
    indexes.set(list, index);
  }
  return index.get(id);
}

/** Hook: what `id` refers to, or undefined while the store does not know it. Re-renders only when that record changes. */
export function useEntity(kind: EntityKind | undefined, id: string): EntityRef | undefined {
  const session = useServerStore((s) => (kind === "session" ? findById(s.sessions, id) : undefined));
  const worktree = useServerStore((s) => (kind === "worktree" ? findById(s.worktrees, id) : undefined));
  const project = useServerStore((s) => (kind === "project" ? findById(s.projects, id) : undefined));
  const place = useServerStore((s) => {
    if (!session) return undefined;
    // The rule of every list that mixes places; an unnamed session (terminals too) has nothing but its place.
    const at = listPlace(session, s.sessions, s) ?? (session.name ? null : placeLabel(session, s));
    return at ? placeText(at) : undefined;
  });
  if (session) return { kind: "session", record: session, place };
  if (worktree) return { kind: "worktree", record: worktree };
  if (project) return { kind: "project", record: project };
  return undefined;
}

/** The name people know it by, as its tab or sidebar row shows it; an unnamed or "Main" agent reads `feat/x / main`. */
export function entityLabel(entity: EntityRef): string {
  switch (entity.kind) {
    case "session": return [entity.place, sessionLabel(entity.record)].filter(Boolean).join(" / ");
    case "worktree": return worktreeLabel(entity.record);
    case "project": return entity.record.name;
  }
}
