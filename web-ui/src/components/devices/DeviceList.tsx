import { MonitorSmartphone, RotateCcw } from "lucide-react";
import type { ApiInstance } from "@/api";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { isDeviceTab } from "@/lib/baseLayout";
import { deviceSections } from "@/lib/devices/format";
import { activeTabOf, focusedGroupId, useBaseView, useBaseWindow } from "@/store/baseLayoutStore";
import { refreshDevices, useDevices, useDevicesStore } from "@/store/devicesStore";
import { DeviceNotices } from "./DeviceNotices";
import { DeviceRow } from "./DeviceRow";

/** Ids shown by the focused split's active tab (or the full-screen surface), and that tab. */
function useActiveDevices() {
  const base = useToolsBaseStore((s) => s.base);
  const view = useBaseView(base);
  const win = useBaseWindow(base);
  const surface = useDevicesStore((s) => s.surfaceId);
  if (surface) return { ids: [surface], compare: null };
  if (!base || !view) return { ids: [], compare: null };
  const tab = activeTabOf(view, win, focusedGroupId(view, win));
  return isDeviceTab(tab) ? { ids: tab.deviceIds, compare: { base, tab } } : { ids: [], compare: null };
}

export function DeviceList({ api }: { api: ApiInstance }) {
  const list = useDevices(api);
  const failed = useDevicesStore((s) => s.failed);
  const { ids: active, compare } = useActiveDevices();

  if (!list) {
    return (
      <div className="dv-list__body">
        {failed ? (
          <div className="dv-none">
            <span>Couldn’t load the devices.</span>
            <button type="button" className="btn btn--secondary dv-btn" onClick={() => void refreshDevices(api)}>
              Try again
            </button>
          </div>
        ) : (
          <div className="dv-none">
            <span>Loading…</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="dv-list__body">
      <DeviceNotices api={api} notices={list.notices} />
      {list.devices.length === 0 ? (
        <div className="dv-none">
          <MonitorSmartphone size={22} strokeWidth={1.6} aria-hidden />
          <b>No devices on {list.machine}</b>
          <span>Plug in a phone, or create an emulator or simulator. They show up here by themselves.</span>
        </div>
      ) : null}
      {deviceSections(list.devices).map((section) => (
        <section key={section.title} aria-label={section.title}>
          <h3 className="dv-list__section">{section.title}</h3>
          {section.devices.map((d) => (
            <DeviceRow key={d.id} api={api} device={d} active={active.includes(d.id)} compare={compare} />
          ))}
        </section>
      ))}
      {list.notices.length > 0 ? (
        <button type="button" className="btn dv-btn dv-btn--ghost dv-again" onClick={() => void refreshDevices(api)}>
          <RotateCcw size={13} aria-hidden />
          Check again
        </button>
      ) : null}
    </div>
  );
}
