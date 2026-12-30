/** Pure "save the layout on screen as a space": what is kept, and the layout the space gets. */
import type { NewSpaceMember, Session, Space } from "@/api/types";
import {
  BASE_LAYOUT_VERSION,
  groupOrder,
  isSessionTab,
  normalize,
  resolveActiveTab,
  visibleTabs,
  type BaseLayoutV1,
  type TabDescriptor,
  type TabGroup,
} from "@/lib/baseLayout";
import type { ComposedLayout } from "@/lib/baseViews";
import { ruleCovers } from "@/lib/spaceMembership";

const shown = (l: BaseLayoutV1): TabDescriptor[] => groupOrder(l).flatMap((g) => visibleTabs(l, g));

export interface SpaceSnapshot {
  /** Agent session ids on screen, in reading order. */
  agentIds: string[];
  /** Worktree/folder rules of the space being copied that bring in any of those agents. */
  rules: NewSpaceMember[];
  terminalIds: string[];
  /** File, diff, commit and artifact tabs. */
  content: TabDescriptor[];
  splits: number;
  hiddenAgents: number;
  layout: BaseLayoutV1;
}

/**
 * What saving `view` keeps. `lastActive` (this window's active tab per group) becomes each group's hint. Hidden agents,
 * new-tab pages and tabs in no split are left out, and the splits are plain ones; the source layout is not changed.
 */
export function snapshotLayout(
  view: ComposedLayout,
  sessions: Session[],
  from: Pick<Space, "members"> | null = null,
  lastActive: Record<string, string> = {},
): SpaceSnapshot {
  const visible = shown(view);
  const agentIds = visible.flatMap((t) => (t.kind === "agent" && isSessionTab(t) ? [t.sessionId] : []));
  const terminalIds = visible.flatMap((t) => (t.kind === "terminal" && isSessionTab(t) ? [t.sessionId] : []));
  const content = visible.filter((t) => ["file", "diff", "commit", "artifact"].includes(t.kind));
  const rules = (from?.members ?? [])
    .filter((m) => m.kind !== "session")
    .filter((m) => agentIds.some((id) => sessions.some((s) => s.id === id && ruleCovers(m, s))))
    .map((m): NewSpaceMember => ({ kind: m.kind, baseKind: m.baseKind, baseId: m.baseId, ...(m.dir ? { dir: m.dir } : {}) }));
  const splits = groupOrder(view).filter((g) => visibleTabs(view, g).some((t) => t.kind === "agent" || t.kind === "terminal")).length;
  const hidden = (t: TabDescriptor) => "hidden" in t && t.hidden === true;
  const hiddenAgents = Object.values(view.tabs).filter((t) => t.kind === "agent" && hidden(t)).length;

  const inSplits = new Set(Object.values(view.groups).flatMap((g) => g.tabs));
  const tabs = Object.fromEntries(
    Object.entries(view.tabs).filter(([id, t]) => inSplits.has(id) && t.kind !== "new-tab" && !(t.kind === "agent" && hidden(t))),
  );
  const groups: Record<string, TabGroup> = Object.fromEntries(
    Object.entries(view.groups).map(([id, g]) => {
      const kept = g.tabs.filter((t) => tabs[t]);
      const active = resolveActiveTab(view, id, lastActive[id])?.id;
      const { lastActive: _old, role, ...rest } = g;
      return [id, { ...rest, tabs: kept, ...(role === "terminal" ? { role } : {}), ...(active && kept.includes(active) ? { lastActive: active } : {}) }];
    }),
  );
  const layout = normalize({ version: BASE_LAYOUT_VERSION, root: view.root, groups, tabs });
  return { agentIds, rules, terminalIds, content, splits, hiddenAgents, layout };
}

/** The members of the new space. `folder` is the "add the whole folder" rule; agents it or a kept rule covers are not listed twice. */
export function snapshotMembers(snap: SpaceSnapshot, sessions: Session[], folder: NewSpaceMember | null): NewSpaceMember[] {
  const rules = [...snap.rules, ...(folder ? [folder] : [])];
  const own = snap.agentIds.filter((id) => {
    const s = sessions.find((x) => x.id === id);
    return !s || !rules.some((r) => ruleCovers(r as Parameters<typeof ruleCovers>[0], s));
  });
  return [...rules, ...own.map((id): NewSpaceMember => ({ kind: "session", sessionId: id }))];
}

/** `<focused agent or place> and co.`, or `<space> copy` when saving from a space. */
export function defaultSpaceName(focused: string | null, place: string, fromSpace: string | null): string {
  return fromSpace ? `${fromSpace} copy` : `${focused ?? place} and co.`;
}
