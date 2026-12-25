/** The ⋯ menu of a device tab: for one device, or for a group. */
import type { ApiInstance } from "@/api";
import type { Device } from "@/api/types";
import type { MenuItem } from "@/components/layout/GroupTabsStrip";
import type { BaseRef } from "@/lib/baseLayout";
import { setFit } from "@/lib/devices/group";
import { useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useDevicesStore } from "@/store/devicesStore";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { cancelStart, releaseDevice, setAgentsAllowed, startDevice, stopDevice } from "./actions";
import { agentsAllowedItem } from "./agent";
import { setAppearance } from "./extras";
import { openCompareMenu, splitTabs } from "./groupActions";
import { recordingOf, startRecording, stopRecording } from "./recording";
import type { CheckoutRef } from "@/lib/baseLayout";

export interface BarMenu {
  api: ApiInstance;
  devices: Device[];
  current: Device;
  tab: { base: BaseRef; id: string; fit: boolean } | undefined;
  checkout: CheckoutRef | null;
  at: { x: number; y: number };
  rotate: (() => void) | null;
  rotateBlocked: boolean;
  screenshot: () => void;
  keyboard: (() => void) | null;
  appSwitcher: (() => void) | null;
  showList: () => void;
}

export function barMenuItems(m: BarMenu): MenuItem[] {
  const { api, devices, current, tab, at } = m;
  const group = devices.length > 1;
  const live = devices.filter((d) => d.status === "live");
  const controlled = live.filter((d) => !d.viewOnly);
  const ui = useDeviceUiStore.getState();
  const items: MenuItem[] = [];

  if (m.rotate) items.push({ label: group ? "Rotate all" : "Rotate", disabled: m.rotateBlocked, onSelect: m.rotate });
  if (controlled.length > 0) {
    if (group) {
      items.push({
        label: "Appearance…",
        onSelect: () =>
          useDeviceUiStore.setState({
            subMenu: {
              ...at,
              label: "Appearance",
              items: [
                { label: "All light", onSelect: () => void setAppearance(api, controlled, () => "light") },
                { label: "All dark", onSelect: () => void setAppearance(api, controlled, () => "dark") },
                { label: "Every other one dark", onSelect: () => void setAppearance(api, controlled, (i) => (i % 2 ? "dark" : "light")) },
              ],
            },
          }),
      });
    } else {
      const next = ui.appearance[current.id] === "dark" ? "light" : "dark";
      items.push({ label: `Switch to ${next}`, onSelect: () => void setAppearance(api, controlled, () => next) });
    }
  }
  if (live.length > 0) items.push({ label: group ? "Screenshot all" : "Screenshot", onSelect: m.screenshot });
  if (!group && live.length > 0) {
    items.push(
      recordingOf(useDevicesStore.getState().list, current.id)
        ? { label: "Stop recording", onSelect: () => void stopRecording(api, current.id) }
        : { label: "Record", onSelect: () => void startRecording(api, current, m.checkout) },
    );
  }
  if (group && tab) {
    const fit = (on: boolean) => () => useBaseLayoutStore.getState().applyOp(tab.base, setFit(tab.id, on));
    items.push(
      { label: "Same scale", ...(tab.fit ? {} : { hint: "✓" }), dividerBefore: true, onSelect: fit(false) },
      { label: "Fit each device", ...(tab.fit ? { hint: "✓" } : {}), onSelect: fit(true) },
      { label: "Split into separate tabs", onSelect: () => splitTabs(tab.base, tab.id) },
    );
  }
  if (tab && (group || live.length > 0)) {
    items.push({
      label: group ? "Add a device…" : "Compare with…",
      dividerBefore: true,
      onSelect: () => openCompareMenu(tab.base, tab.id, at),
    });
  }
  if (m.appSwitcher) items.push({ label: "App switcher", onSelect: m.appSwitcher });
  if (m.keyboard) items.push({ label: "Keyboard", onSelect: m.keyboard });
  if (controlled.length > 0) {
    items.push({
      label: group ? "Open a link on all…" : "Open a link on it…",
      onSelect: () => useDeviceUiStore.setState({ linkIds: controlled.map((d) => d.id) }),
    });
  }

  if (!group && current.kind !== "phone") {
    if (current.status === "live") {
      items.push({ label: `Stop ${current.name}`, dividerBefore: true, onSelect: () => void stopDevice(api, current) });
    } else {
      items.push(
        current.status === "booting"
          ? { label: "Cancel start", onSelect: () => void cancelStart(api, current) }
          : { label: `Start ${current.name}`, onSelect: () => void startDevice(api, current) },
      );
    }
  }
  if (!group && current.status !== "live") {
    items.push({
      label: "Show in the Devices list",
      onSelect: () => {
        useDevicesStore.getState().setSurface(null);
        m.showList();
      },
    });
  }
  const userHeldAlone = current.holder?.by === "user" && !current.holder.pausedSessionId;
  if (userHeldAlone) items.push({ label: "Release control", onSelect: () => void releaseDevice(api, current) });
  if (current.kind === "phone") {
    items.push(agentsAllowedItem(current, () => void setAgentsAllowed(api, current, !current.agentsAllowed)));
  }
  return items;
}
