/**
 * Dropping devices on the splits: a list row or a device tab onto the middle of an open device compares them; a list row
 * on an edge splits, and on a tab strip opens a tab. Other drags of a device tab stay ordinary tab drags.
 */
import { useEffect } from "react";
import { empties, landing } from "@/lib/dropLanding";
import { hasViews } from "@/lib/baseViews";
import { registerDropHandler, type DragSource, type DropTarget } from "@/components/dnd/types";
import { addTab, baseKey, deviceTab, groupOfTab, isDeviceTab, moveTab, newGroupId, splitArea, splitGroup, visibleTabs, type BaseRef } from "@/lib/baseLayout";
import { detachDevices, tabWithDevice } from "@/lib/devices/group";
import { isAreaGroup } from "@/lib/baseViews";
import { canSplit, canSplitArea } from "@/lib/fitTree";
import { STAYS } from "@/lib/tabPlacement";
import { showToast } from "@/lib/toast";
import { activeTabOf, getBaseView, getBaseWindow, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { selectDevice } from "@/store/deviceUiStore";
import { compareInto } from "./groupActions";

const store = () => useBaseLayoutStore.getState();

/** The open device tab a drop on the middle of a split would compare with. */
function comparedTab(base: BaseRef, source: DragSource, target: DropTarget) {
  if (target.kind !== "pane" || target.side !== "center" || baseKey(target.base) !== baseKey(base)) return null;
  const view = getBaseView(base);
  if (!view) return null;
  const open = activeTabOf(view, getBaseWindow(base), target.groupId);
  if (!isDeviceTab(open)) return null;
  if (source.kind === "device") return open.deviceIds.includes(source.deviceId) ? null : open;
  if (source.kind !== "tab" || !isDeviceTab(source.tab) || source.tab.id === open.id) return null;
  return baseKey(source.base) === baseKey(base) ? open : null;
}

/** True when this drop is ours and not an ordinary tab move. */
export const comparesDevices = (base: BaseRef, source: DragSource, target: DropTarget) =>
  comparedTab(base, source, target) !== null;

export function useDeviceDrops(base: BaseRef, size: () => { w: number; h: number }) {
  useEffect(() => {
    const mine = (source: DragSource, target: DropTarget) =>
      comparesDevices(base, source, target) ||
      (source.kind === "device" &&
        (target.kind === "pane" || target.kind === "strip") &&
        baseKey(target.base) === baseKey(base));

    /** Over an agent's view a device can only go to an edge, and then beside the whole agent area. */
    const overAgent = (target: DropTarget) => {
      const view = getBaseView(base);
      return !!view && (target.kind === "pane" || target.kind === "strip") && isAreaGroup(view, target.groupId);
    };
    const fits = (target: DropTarget) => {
      const view = getBaseView(base);
      if (!view) return true;
      if (target.kind !== "pane" || target.side === "center") return !overAgent(target);
      const { w, h } = size();
      return overAgent(target)
        ? canSplitArea(view.root, view.area!, target.side, w, h)
        : canSplit(view.root, target.groupId, target.side, w, h);
    };

    return registerDropHandler(mine, {
      lands: (source, target) => {
        const view = getBaseView(base);
        if (!view || target.kind !== "pane" || target.side === "center") return null;
        // A tab of its own moves, and the split it was alone in closes.
        const has = source.kind === "device" ? tabWithDevice(view, source.deviceId) : null;
        const from = has && has.deviceIds.length === 1 ? groupOfTab(view, has.id) : null;
        const rest = from && has ? visibleTabs(view, from).filter((t) => t.id !== has.id) : null;
        const closes =
          from && rest && empties(rest, { from, target: target.groupId, side: target.side, split: true, views: hasViews(base) });
        return (
          view.root &&
          landing(view.root, {
            target: target.groupId,
            side: target.side,
            from: closes ? from : null,
            around: overAgent(target) ? view.area : null,
          })
        );
      },
      label: (source, target) => {
        if (comparesDevices(base, source, target)) return "Compare side by side";
        if (target.kind !== "pane" || target.side === "center") {
          return overAgent(target) ? "Drop it at an edge" : "Open here";
        }
        if (!fits(target)) return "No room to split";
        return overAgent(target) ? STAYS : `Split ${target.side}`;
      },
      canDrop: (_source, target) => fits(target),
      onDrop: (source, target) => {
        const open = comparedTab(base, source, target);
        if (open) {
          const ids = source.kind === "device" ? [source.deviceId] : source.kind === "tab" && isDeviceTab(source.tab) ? source.tab.deviceIds : [];
          return compareInto(base, open.id, ids);
        }
        const view = getBaseView(base);
        if (!view || source.kind !== "device" || (target.kind !== "pane" && target.kind !== "strip")) return;
        const has = tabWithDevice(view, source.deviceId);
        // Dropped on the middle of the group it is already in: nothing to move.
        if (has && target.kind === "pane" && target.side === "center") {
          if (activeTabOf(view, getBaseWindow(base), target.groupId)?.id === has.id) return selectDevice(source.deviceId);
        }
        // Already in a tab of its own: move that. In a group: it leaves the group for a new tab.
        const own = has && has.deviceIds.length === 1 ? has : null;
        const tab = own ?? deviceTab(source.deviceId);
        const leave = () => {
          if (has && !own) store().applyOp(base, detachDevices([source.deviceId]));
        };
        if (target.kind === "pane" && target.side !== "center") {
          if (own && visibleTabs(view, target.groupId).some((t) => t.id === own.id) && visibleTabs(view, target.groupId).length <= 1) {
            return showToast("This is the only tab in its split. Drag it into another split instead.");
          }
          leave();
          const id = newGroupId();
          store().applyOp(
            base,
            overAgent(target) ? splitArea(target.side, tab, id) : splitGroup(target.groupId, target.side, tab, id),
          );
          store().focusGroup(base, id);
        } else {
          const before = target.kind === "strip" ? (visibleTabs(view, target.groupId)[target.index]?.id ?? null) : null;
          leave();
          store().applyOp(base, own ? moveTab(tab.id, target.groupId, before) : addTab(tab, { groupId: target.groupId, before }));
        }
        store().activateTab(base, tab.id);
      },
    });
  }, [base, size]);
}
