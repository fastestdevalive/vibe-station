/**
 * Which page tabs have a live frame: every shown one, then the most recently shown or asked for, up to the limit;
 * a held one (open comment box) is never dropped.
 */

export const MAX_LOADED_PAGES = 5;

export interface LoadedTabs {
  /** Frame order in the DOM. Only appended to and removed from: moving an iframe node reloads it. */
  mounted: string[];
  /** Most recently used first. */
  recent: string[];
}

export function nextLoaded(
  prev: LoadedTabs,
  input: { existing: ReadonlySet<string>; shown: readonly string[]; requested: readonly string[]; held: readonly string[] },
): LoadedTabs {
  const used = [...input.shown, ...input.requested, ...prev.recent];
  const recent = [...new Set(used)].filter((id) => input.existing.has(id));
  const keep = new Set(recent.slice(0, Math.max(MAX_LOADED_PAGES, input.shown.length)));
  for (const id of input.held) if (input.existing.has(id)) keep.add(id);
  const mounted = prev.mounted.filter((id) => keep.has(id));
  return { mounted: [...mounted, ...[...keep].filter((id) => !mounted.includes(id))], recent };
}
