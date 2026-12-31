/**
 * Tab drags on a base: onto a strip (reorder or move) or onto a split's body (move there, or a new split at that edge).
 * Where agents have views, an agent's sidebar row is dragged the same way. The rules are in `lib/tabPlacement.ts`.
 */
import { useEffect } from "react";
import { comparesDevices } from "@/components/devices/useDeviceDrops";
import { registerDropHandler, type DragSource, type DropTarget } from "@/components/dnd/types";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey, groupOfTab, isSessionTab, newGroupId, visibleTabs, type BaseRef, type TabDescriptor } from "@/lib/baseLayout";
import { hasViews, type ComposedLayout } from "@/lib/baseViews";
import { empties, landing } from "@/lib/dropLanding";
import { sessionLabel } from "@/lib/sessionLabel";
import { planTabDrop, type Room, type TabPlan } from "@/lib/tabPlacement";
import { activeTabOf, getBaseView, getBaseWindow, useBaseLayoutStore } from "@/store/baseLayoutStore";

/** The dragged tab, when this base has it. */
function draggedTab(base: BaseRef, view: ComposedLayout | null, source: DragSource): TabDescriptor | null {
  if (source.kind === "tab") return baseKey(source.base) === baseKey(base) ? source.tab : null;
  if (source.kind !== "session" || !hasViews(base)) return null;
  return view?.tabs[`agent:${source.sessionId}`] ?? null;
}

/** Name of the agent whose view is on screen, for the drop label. */
function shownAgent(base: BaseRef, view: ComposedLayout, groupId: string): string {
  const win = getBaseWindow(base);
  const area = view.area ?? [];
  const active = [groupId, ...area].filter((g) => area.includes(g)).map((g) => activeTabOf(view, win, g));
  const tab = [...active, ...area.flatMap((g) => visibleTabs(view, g))].find((t) => t?.kind === "agent");
  const session = isSessionTab(tab) && useServerStore.getState().sessions.find((s) => s.id === tab.sessionId);
  return session ? sessionLabel(session) : "this agent";
}

export function useTabDrops(base: BaseRef, size: () => Room): void {
  useEffect(() => {
    const plan = (source: DragSource, target: DropTarget): { tab: TabDescriptor; plan: TabPlan } | null => {
      if (target.kind !== "strip" && target.kind !== "pane") return null;
      const view = getBaseView(base);
      const tab = draggedTab(base, view, source);
      if (!view || !tab) return null;
      const agent = view.area ? shownAgent(base, view, target.groupId) : "";
      return { tab, plan: planTabDrop(view, tab, target, size(), agent) };
    };
    const mine = (source: DragSource, target: DropTarget) =>
      (target.kind === "strip" || target.kind === "pane") &&
      baseKey(target.base) === baseKey(base) &&
      draggedTab(base, getBaseView(base), source) !== null &&
      !comparesDevices(base, source, target);
    return registerDropHandler(mine, {
      lands: (source, target) => {
        const p = plan(source, target);
        const view = getBaseView(base);
        if (!view || !p?.plan.ok || target.kind !== "pane") return null;
        const from = groupOfTab(view, p.tab.id);
        const closes =
          from &&
          empties(
            visibleTabs(view, from).filter((t) => t.id !== p.tab.id),
            { from, target: target.groupId, side: target.side, split: p.plan.split, views: hasViews(base) },
          );
        // A move that closes nothing leaves the splits as drawn: the highlight goes on the real one.
        if (!p.plan.op || (!p.plan.split && !closes)) return null;
        return view.root && landing(view.root, {
          target: target.groupId,
          side: p.plan.split ? target.side : "center",
          from: closes ? from : null,
          around: p.plan.around ? view.area : null,
        });
      },
      label: (source, target) => plan(source, target)?.plan.label ?? "",
      canDrop: (source, target) => plan(source, target)?.plan.ok ?? false,
      onDrop: (source, target) => {
        const p = plan(source, target);
        if (!p?.plan.ok) return;
        const { applyOp, focusGroup, activateTab } = useBaseLayoutStore.getState();
        // Dropped on its own spot there is nothing to move, but the tab is still opened: a click that drifted a few
        // pixels counts as a drag.
        if (p.plan.op) {
          const id = newGroupId();
          applyOp(base, p.plan.op(id));
          if (p.plan.split) focusGroup(base, id);
        }
        activateTab(base, p.tab.id);
      },
    });
  }, [base, size]);
}
