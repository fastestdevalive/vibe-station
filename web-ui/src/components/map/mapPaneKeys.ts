import type { Session } from "@/api/types";
import type { PaneKey } from "@/components/layout/PaneHostLayer";
import { resolveSupersededChain } from "@/lib/sessionVisibility";

export interface MapPaneKeysOptions {
  mapOpen: boolean;
  selectedAgentId: string | null;
  heldPanes: string[];
  sessions: Pick<Session, "id" | "state" | "supersededBy">[];
}

/**
 * Computes the effective `paneKeys` for `PaneHostLayer` by appending (deduped):
 * 1. the map's selected agent when the map is open (if its session exists and is not drafting), and
 * 2. any held agent panes from the LRU (if their sessions exist and are not drafting).
 */
export function mergeMapPaneKeys(rawPaneKeys: PaneKey[], opts: MapPaneKeysOptions): PaneKey[] {
  const { mapOpen, selectedAgentId, heldPanes, sessions } = opts;
  const seen = new Set<string>(rawPaneKeys);
  const extra: PaneKey[] = [];

  const pushAgent = (id: string | null | undefined) => {
    if (!id) return;
    const resolved = resolveSupersededChain(id, sessions as Session[]);
    const s = sessions.find((x) => x.id === resolved);
    if (!s || s.state === "drafting") return;
    const key: PaneKey = `agent:${s.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    extra.push(key);
  };

  if (mapOpen) pushAgent(selectedAgentId);
  for (const id of heldPanes) pushAgent(id);

  return extra.length > 0 ? [...rawPaneKeys, ...extra] : rawPaneKeys;
}
