/**
 * The one device list (devices belong to the machine, not to a project): filled on first use, replaced by
 * `devices:changed`, refetched when the socket comes back. `surfaceId` is the device shown full screen where there
 * are no tabs (phones).
 */
import { useEffect } from "react";
import { create } from "zustand";
import type { ApiInstance } from "@/api";
import type { Device, DeviceList } from "@/api/types";

interface DevicesState {
  list: DeviceList | null;
  failed: boolean;
  surfaceId: string | null;
  /** The device whose stop waits for a yes, because an agent holds it. */
  stopAskId: string | null;
  /** The api the list is bound to (in the state, so a store reset binds again). */
  api: ApiInstance | null;
  setList: (list: DeviceList) => void;
  upsert: (device: Device) => void;
  setSurface: (id: string | null) => void;
}

export const useDevicesStore = create<DevicesState>()((set) => ({
  list: null,
  failed: false,
  surfaceId: null,
  stopAskId: null,
  api: null,
  setList: (list) => set({ list, failed: false }),
  upsert: (device) =>
    set((s) =>
      s.list && s.list.devices.some((d) => d.id === device.id)
        ? { list: { ...s.list, devices: s.list.devices.map((d) => (d.id === device.id ? device : d)) } }
        : s,
    ),
  setSurface: (surfaceId) => set({ surfaceId }),
}));

/** Bumped by every list from the socket, so a slower fetch never puts an older one back. */
let generation = 0;
let unbind: Array<() => void> = [];

/**
 * Runs a request that answers with a device and takes the answer only if no list arrived from the socket meanwhile:
 * that list is newer, and the daemon reports every change there.
 */
export async function applyDevice(request: () => Promise<Device>): Promise<void> {
  const at = generation;
  const device = await request();
  if (at === generation) useDevicesStore.getState().upsert(device);
}

export async function refreshDevices(api: ApiInstance): Promise<void> {
  const at = generation;
  try {
    const list = await api.listDevices();
    if (at === generation) useDevicesStore.getState().setList(list);
  } catch {
    if (at === generation) useDevicesStore.setState({ failed: true });
  }
}

export function bindDevices(api: ApiInstance): void {
  if (useDevicesStore.getState().api === api) return;
  unbind.forEach((off) => off());
  useDevicesStore.setState({ api, list: null, failed: false });
  unbind = [
    api.on("devices:changed", (e) => {
      if (e.type !== "devices:changed") return;
      generation += 1;
      useDevicesStore.getState().setList(e.list);
    }),
    api.on("ws:open", () => void refreshDevices(api)),
  ];
  void refreshDevices(api);
}

/** The list, loading it on first use (`enabled` = false: only read what is there). */
export function useDevices(api: ApiInstance, enabled = true): DeviceList | null {
  useEffect(() => {
    if (enabled) bindDevices(api);
  }, [api, enabled]);
  return useDevicesStore((s) => s.list);
}

export function deviceTabName(ids: string[], list: DeviceList | null): string {
  const first = list?.devices.find((d) => d.id === ids[0]);
  if (!first) return "Device";
  return ids.length > 1 ? `${first.name} + ${ids.length - 1}` : first.name;
}
