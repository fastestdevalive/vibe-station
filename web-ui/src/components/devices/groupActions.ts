/** Changing which devices share a tab. */
import { isDeviceTab, type BaseRef, type DeviceTab } from "@/lib/baseLayout";
import { addDevices, addition, newGroupTabId, removeDevice, splitIntoTabs, TOO_MANY } from "@/lib/devices/group";
import { showToast } from "@/lib/toast";
import { activeTabOf, focusedGroupId, getBaseView, getBaseWindow, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useDevicesStore } from "@/store/devicesStore";
import { useDeviceUiStore } from "@/store/deviceUiStore";

const store = () => useBaseLayoutStore.getState();

export const getDeviceTab = (base: BaseRef, tabId: string): DeviceTab | null => {
  const tab = getBaseView(base)?.tabs[tabId];
  return isDeviceTab(tab) ? tab : null;
};

/** Show these devices beside the tab's own. */
export function compareInto(base: BaseRef, tabId: string, ids: string[]): void {
  const tab = getDeviceTab(base, tabId);
  if (!tab) return;
  const { add, full } = addition(tab, ids);
  if (full) return showToast(TOO_MANY);
  if (add.length === 0) return store().activateTab(base, tabId);
  const groupId = newGroupTabId();
  store().applyOp(base, addDevices(tabId, ids, groupId));
  store().activateTab(base, tab.deviceIds.length > 1 ? tabId : groupId);
}

export function removeFromGroup(base: BaseRef, tabId: string, deviceId: string): void {
  const tab = getDeviceTab(base, tabId);
  if (!tab) return;
  store().applyOp(base, removeDevice(tabId, deviceId));
  const left = tab.deviceIds.filter((id) => id !== deviceId);
  store().activateTab(base, left.length === 1 ? `device:${left[0]}` : tabId);
}

export function splitTabs(base: BaseRef, tabId: string): void {
  const tab = getDeviceTab(base, tabId);
  if (!tab) return;
  store().applyOp(base, splitIntoTabs(tabId));
  store().activateTab(base, `device:${tab.deviceIds[0]}`);
}

/** The device tab of the focused split, for "Compare with the open device". */
export function focusedDeviceTab(base: BaseRef): DeviceTab | null {
  const view = getBaseView(base);
  if (!view) return null;
  const win = getBaseWindow(base);
  const tab = activeTabOf(view, win, focusedGroupId(view, win));
  return isDeviceTab(tab) ? tab : null;
}

/** "Show side by side with": the live devices that are not in the tab yet. */
export function openCompareMenu(base: BaseRef, tabId: string, at: { x: number; y: number }): void {
  const inTab = getDeviceTab(base, tabId)?.deviceIds ?? [];
  const others = (useDevicesStore.getState().list?.devices ?? []).filter(
    (d) => d.status === "live" && !inTab.includes(d.id),
  );
  if (others.length === 0) return showToast("No other device is running.");
  useDeviceUiStore.setState({
    subMenu: {
      ...at,
      label: "Show side by side with",
      items: [
        { label: "Show side by side with", caption: true },
        ...others.map((d) => ({ label: d.name, hint: d.kind === "phone" ? "USB" : d.kind, onSelect: () => compareInto(base, tabId, [d.id]) })),
      ],
    },
  });
}
