/**
 * One-time import of the Workspaces saved on this device into Spaces. `importKey` makes a repeat (another window, a
 * retry) return the existing space. A local doc is removed only after its space exists.
 */
import type { ApiInstance } from "@/api";
import type { CreateSpaceBody, Session } from "@/api/types";
import { useWorkspaceStore, type TileSpec, type WorkspaceDoc } from "@/hooks/useStore";
import { agentTab, BASE_LAYOUT_VERSION, normalize, terminalTab, type BaseLayoutV1, type TabGroup, type TabDescriptor } from "@/lib/baseLayout";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { buildBalancedTree, collectTileIds, randomToken } from "@/lib/tiling";

/** Tiles in the order they are read on screen (tree order, or top to bottom then left to right when free). */
function tilesInOrder(doc: WorkspaceDoc): TileSpec[] {
  const byId = new Map(doc.tiles.map((t) => [t.id, t]));
  const at = (t: TileSpec) => doc.freeRects?.[t.id] ?? { x: 0, y: 0 };
  const ordered = doc.tree
    ? collectTileIds(doc.tree).flatMap((id) => byId.get(id) ?? [])
    : [...doc.tiles].sort((a, b) => at(a).y - at(b).y || at(a).x - at(b).x);
  return [...ordered, ...doc.tiles.filter((t) => !ordered.includes(t))];
}

/** The space to create for a doc; null when it has session tiles and none of them exist here (keep the doc). */
export function planWorkspaceImport(doc: WorkspaceDoc, sessions: Session[]): CreateSpaceBody | null {
  const tabs: TabDescriptor[] = [];
  const agentIds: string[] = [];
  let sessionTiles = 0;
  for (const tile of tilesInOrder(doc)) {
    if ((tile.kind !== "agent" && tile.kind !== "terminal") || !tile.sessionId) continue;
    sessionTiles += 1;
    const id = resolveSupersededChain(tile.sessionId, sessions);
    const session = sessions.find((s) => s.id === id);
    if (!session) continue;
    const tab = session.type === "terminal" ? terminalTab(id) : agentTab(id);
    if (tabs.some((t) => t.id === tab.id)) continue;
    tabs.push(tab);
    if (tab.kind === "agent") agentIds.push(id);
  }
  if (sessionTiles > 0 && tabs.length === 0) return null;
  const groups: Record<string, TabGroup> = {};
  for (const tab of tabs) {
    const id = `g_${randomToken()}`;
    groups[id] = { id, tabs: [tab.id] };
  }
  const layout: BaseLayoutV1 | null = tabs.length
    ? normalize({
        version: BASE_LAYOUT_VERSION,
        root: buildBalancedTree(Object.keys(groups)),
        groups,
        tabs: Object.fromEntries(tabs.map((t) => [t.id, t])),
      })
    : null;
  return {
    name: doc.name,
    importKey: doc.id,
    members: agentIds.map((id) => ({ kind: "session", sessionId: id })),
    ...(layout ? { layout } : {}),
  };
}

type ImportApi = Pick<ApiInstance, "createSpace" | "getOrderedList" | "setOrderedList">;

/** Import every saved Workspace, in the order the sidebar showed them. */
export async function importWorkspaces(api: ImportApi, sessions: Session[]): Promise<void> {
  const { workspaceDocs, workspaceOrder } = useWorkspaceStore.getState();
  const order = Object.values(workspaceOrder).flat();
  const rank = (id: string) => (order.indexOf(id) + 1 || order.length + 1);
  const docs = Object.values(workspaceDocs).sort((a, b) => rank(a.id) - rank(b.id));
  const created: string[] = [];
  for (const doc of docs) {
    const body = planWorkspaceImport(doc, sessions);
    if (!body) continue;
    try {
      const space = await api.createSpace(body);
      created.push(space.id);
      useWorkspaceStore.getState().deleteWorkspace(doc.id);
    } catch {
      /* keep the doc; the next launch tries again */
    }
  }
  if (created.length === 0) return;
  try {
    const { itemIds } = await api.getOrderedList("spaces");
    const next = [...itemIds, ...created.filter((id) => !itemIds.includes(id))];
    await api.setOrderedList("spaces", next);
    useWorkspaceStore.getState().setSortOrder("spaces", next);
  } catch {
    /* default order is fine */
  }
}
