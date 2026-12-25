import type { ApiInstance } from "@/api";
import { useDevicesStore } from "@/store/devicesStore";
import { DeviceTabBody } from "./DeviceTabBody";
import "@/styles/devices.css";

/** A device full screen over the workspace, where there are no tabs to open it in (phones). */
export function DeviceSurface({ api }: { api: ApiInstance }) {
  const id = useDevicesStore((s) => s.surfaceId);
  if (!id) return null;
  return (
    <div className="dv-surface" role="dialog" aria-modal="true" aria-label="Device">
      <DeviceTabBody api={api} deviceIds={[id]} onClose={() => useDevicesStore.getState().setSurface(null)} />
    </div>
  );
}
