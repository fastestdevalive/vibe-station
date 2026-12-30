/** The small drawing on an agent row whose view holds more than that agent: the splits of the view, its own in full. */
import type { ReactNode } from "react";
import type { Session } from "@/api/types";
import { tabName } from "@/components/layout/GroupTabsStrip";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey } from "@/lib/baseLayout";
import { baseOfSession } from "@/lib/baseRoutes";
import { hasViews, viewOfTab, type BaseView } from "@/lib/baseViews";
import type { LayoutNode } from "@/lib/tiling";
import { getFullBaseView, useBaseLayoutStore } from "@/store/baseLayoutStore";

const W = 13;
const H = 10;
const GAP = 1;
const TAB_H = 2;
const MAX_TABS = 4;

export interface AgentView {
  view: BaseView;
  tabId: string;
  /** What else is in the view, for tooltips. */
  title: string;
}

/** The view of an agent, when it shares it with other tabs. Null for a place whose layout was not loaded yet. */
export function useSharedView(session: Session, off: boolean): AgentView | null {
  const own = off ? null : baseOfSession(session);
  const base = own && hasViews(own) ? own : null;
  useBaseLayoutStore((s) => (base ? s.entries[baseKey(base)] : undefined));
  const sessions = useServerStore((s) => s.sessions);
  const full = base && getFullBaseView(base);
  const tabId = `agent:${session.id}`;
  const id = full && viewOfTab(full, tabId);
  const view = id ? full.views![id]! : null;
  const others = view ? Object.values(view.groups).flatMap((g) => g.tabs.filter((t) => t !== tabId)) : [];
  if (!view || others.length === 0) return null;
  const names = others.flatMap((t) => (full!.tabs[t] ? [tabName(full!.tabs[t]!, sessions)] : []));
  return { view, tabId, title: `Shares its view with ${names.join(", ")}` };
}

export function ViewMark({ shared }: { shared: AgentView }) {
  const { view, tabId } = shared;
  const part = (key: string, x: number, y: number, w: number, h: number, own: boolean) => (
    <rect key={key} x={x} y={y} width={Math.max(0.5, w)} height={h} rx={0.8} opacity={own ? 1 : 0.35} />
  );
  const draw = (n: LayoutNode, x: number, y: number, w: number, h: number): ReactNode[] => {
    if (n.type === "split") {
      const row = n.axis === "row";
      const each = ((row ? w : h) - GAP * (n.children.length - 1)) / n.children.length;
      return n.children.flatMap((c, i) =>
        row ? draw(c, x + i * (each + GAP), y, each, h) : draw(c, x, y + i * (each + GAP), w, each),
      );
    }
    const tabs = view.groups[n.tileId]?.tabs ?? [];
    const own = tabs.indexOf(tabId);
    if (tabs.length < 2) return [part(n.tileId, x, y, w, h, own >= 0)];
    const count = Math.min(tabs.length, MAX_TABS);
    const each = (w - GAP * (count - 1)) / count;
    return [
      ...tabs
        .slice(0, count)
        .map((t, i) => part(t, x + i * (each + GAP), y, each, TAB_H, i === Math.min(own, count - 1))),
      part(n.tileId, x, y + TAB_H + GAP, w, h - TAB_H - GAP, own >= 0),
    ];
  };
  return (
    <svg className="sb-view" width={W} height={H} viewBox={`0 0 ${W} ${H}`} fill="currentColor" role="img" aria-label={shared.title}>
      {draw(view.root, 0, 0, W, H)}
    </svg>
  );
}
