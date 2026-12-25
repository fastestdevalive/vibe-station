/**
 * Group tabs: 2 to 4 devices in one tab. A single device's tab is `device:<id>`, a group's `device:+<token>`. Every
 * edit is a pure `LayoutOp`; a group left with one device becomes a single tab again, in the same place.
 */
import {
  deviceTab,
  isDeviceTab,
  normalize,
  type BaseLayoutV1,
  type DeviceTab,
  type LayoutOp,
} from "@/lib/baseLayout";
import { randomToken } from "@/lib/tiling";

export const MAX_GROUP = 4;
export const TOO_MANY = "Four devices at most in one tab. Open another tab for more.";

export const newGroupTabId = (): DeviceTab["id"] => `device:+${randomToken()}`;

export const deviceTabs = (l: BaseLayoutV1): DeviceTab[] => Object.values(l.tabs).filter(isDeviceTab);

/** The tab that shows a device, its own or a group's. */
export const tabWithDevice = (l: BaseLayoutV1, deviceId: string): DeviceTab | undefined =>
  deviceTabs(l).find((t) => t.deviceIds.includes(deviceId));

const edit = (change: (draft: BaseLayoutV1) => void): LayoutOp => (l) => {
  const draft: BaseLayoutV1 = {
    ...l,
    groups: Object.fromEntries(Object.entries(l.groups).map(([id, g]) => [id, { ...g, tabs: [...g.tabs] }])),
    tabs: { ...l.tabs },
  };
  change(draft);
  return normalize(draft, Boolean(l.tabs.dashboard));
};

/** Put `tabs` where `tabId` is, in its strip. None = the tab is removed. */
function swap(l: BaseLayoutV1, tabId: string, tabs: DeviceTab[]): void {
  delete l.tabs[tabId];
  for (const t of tabs) l.tabs[t.id] = t;
  for (const g of Object.values(l.groups)) {
    const at = g.tabs.indexOf(tabId);
    if (at >= 0) g.tabs.splice(at, 1, ...tabs.map((t) => t.id));
  }
}

/** Take devices out of every device tab but `keep`. */
function take(l: BaseLayoutV1, ids: string[], keep?: string): void {
  for (const tab of deviceTabs(l)) {
    if (tab.id === keep || !tab.deviceIds.some((id) => ids.includes(id))) continue;
    const left = tab.deviceIds.filter((id) => !ids.includes(id));
    if (left.length === 0) swap(l, tab.id, []);
    else if (left.length === 1) swap(l, tab.id, [deviceTab(left[0]!)]);
    else l.tabs[tab.id] = { ...tab, deviceIds: left };
  }
}

/** The devices that adding `ids` to this tab would bring; `full` = it would pass four. */
export function addition(tab: DeviceTab, ids: string[]): { add: string[]; full: boolean } {
  const add = ids.filter((id) => !tab.deviceIds.includes(id));
  return { add, full: tab.deviceIds.length + add.length > MAX_GROUP };
}

/** Add devices to a tab; they leave their other tabs. A single tab turns into the group `groupTabId`. */
export const addDevices = (tabId: string, ids: string[], groupTabId: DeviceTab["id"]): LayoutOp =>
  edit((l) => {
    const tab = l.tabs[tabId];
    if (!isDeviceTab(tab)) return;
    const { add, full } = addition(tab, ids);
    if (full || add.length === 0) return;
    take(l, add, tabId);
    const id = tab.deviceIds.length > 1 ? tab.id : groupTabId;
    const next: DeviceTab = { ...tab, id, deviceIds: [...tab.deviceIds, ...add] };
    if (id === tabId) l.tabs[tabId] = next;
    else swap(l, tabId, [next]);
  });

/** Take devices out of whatever tabs show them (before putting one in a tab of its own). */
export const detachDevices = (ids: string[]): LayoutOp => edit((l) => take(l, ids));

export const removeDevice = (tabId: string, deviceId: string): LayoutOp =>
  edit((l) => {
    const tab = l.tabs[tabId];
    if (!isDeviceTab(tab) || !tab.deviceIds.includes(deviceId)) return;
    const left = tab.deviceIds.filter((id) => id !== deviceId);
    if (left.length === 1) swap(l, tabId, [deviceTab(left[0]!)]);
    else l.tabs[tabId] = { ...tab, deviceIds: left };
  });

export const splitIntoTabs = (tabId: string): LayoutOp =>
  edit((l) => {
    const tab = l.tabs[tabId];
    if (isDeviceTab(tab) && tab.deviceIds.length > 1) swap(l, tabId, tab.deviceIds.map(deviceTab));
  });

export const setFit = (tabId: string, fit: boolean): LayoutOp =>
  edit((l) => {
    const tab = l.tabs[tabId];
    if (!isDeviceTab(tab)) return;
    const next: DeviceTab = { ...tab };
    if (fit) next.fit = true;
    else delete next.fit;
    l.tabs[tabId] = next;
  });
