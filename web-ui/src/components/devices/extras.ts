/** Menu extras: the device's light or dark look, and opening a link on it. */
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { Device, DeviceAction, DeviceAppearance } from "@/api/types";
import { showToast } from "@/lib/toast";
import { useDevicesStore } from "@/store/devicesStore";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { failed } from "./actions";

async function each(api: ApiInstance, ids: string[], action: (index: number) => DeviceAction, error: string) {
  const results = await Promise.allSettled(ids.map((id, i) => api.deviceInput(id, action(i))));
  const bad = results.find((r) => r.status === "rejected");
  if (!bad) return;
  const e: unknown = bad.reason;
  failed(e instanceof ApiError && e.code === "invalid" ? "That link can't be opened." : error, e);
}

export function setAppearance(api: ApiInstance, devices: Device[], mode: (index: number) => DeviceAppearance) {
  useDeviceUiStore.setState((s) => ({
    appearance: { ...s.appearance, ...Object.fromEntries(devices.map((d, i) => [d.id, mode(i)])) },
  }));
  return each(api, devices.map((d) => d.id), (i) => ({ type: "appearance", mode: mode(i) }), "Couldn't change the appearance.");
}

export async function openLink(api: ApiInstance, ids: string[], url: string): Promise<void> {
  if (!url.trim()) return showToast("Type a link first.");
  // A link would change what an agent is looking at; its devices are left out.
  const devices = useDevicesStore.getState().list?.devices ?? [];
  const free = ids.filter((id) => devices.find((d) => d.id === id)?.holder?.by !== "agent");
  if (free.length === 0) return showToast("An agent is using it.");
  await each(api, free, () => ({ type: "openLink", url: url.trim() }), "Couldn't open the link.");
}
