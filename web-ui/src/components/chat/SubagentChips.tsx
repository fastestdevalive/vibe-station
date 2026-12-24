import type { Session } from "@/api/types";

/** needs-you first, then working, then the rest (stable within a group). `rankOf`: 0 needs you, 1 working, 2 rest. */
export function orderChips(children: Session[], rankOf: (s: Session) => number): Session[] {
  return children
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rankOf(a.c) - rankOf(b.c) || a.i - b.i)
    .map((x) => x.c);
}

/**
 * Keeps the order the user last saw while the pointer/focus is in the chips or the list is open:
 * known ids keep their place, an agent that is gone leaves at once, a new one goes last.
 */
export function freezeOrder(fresh: Session[], frozenIds: readonly string[] | null): Session[] {
  if (!frozenIds) return fresh;
  const byId = new Map(fresh.map((s) => [s.id, s]));
  const kept = frozenIds.flatMap((id) => {
    const s = byId.get(id);
    return s ? [s] : [];
  });
  const known = new Set(frozenIds);
  return [...kept, ...fresh.filter((s) => !known.has(s.id))];
}
