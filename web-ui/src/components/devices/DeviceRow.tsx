import { useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useDraggable } from "@dnd-kit/core";
import { Bot, Columns2, LoaderCircle } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Device } from "@/api/types";
import { dndData } from "@/components/dnd/AppDndProvider";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { PointMenu, type MenuItem, type MenuState } from "@/components/layout/GroupTabsStrip";
import type { BaseRef, DeviceTab } from "@/lib/baseLayout";
import { rowStatus } from "@/lib/devices/format";
import { hasContentOpener } from "@/lib/openContent";
import { deviceTabName, useDevicesStore } from "@/store/devicesStore";
import { openDevice, setAgentsAllowed, startDevice, stopDevice } from "./actions";
import { agentsAllowedItem, useDeviceAgent } from "./agent";
import { DeviceIcon } from "./DeviceIcon";
import { compareInto } from "./groupActions";

export function DeviceRow({
  api,
  device,
  active,
  compare,
}: {
  api: ApiInstance;
  device: Device;
  active: boolean;
  /** The open device tab this one can be shown beside. */
  compare?: { base: BaseRef; tab: DeviceTab } | null;
}) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useRef(() => setMenu(null)).current;
  const agent = useDeviceAgent(device);
  const { text, warn } = rowStatus(device);
  // A phone is unplugged, never stopped or started from here.
  const phone = device.kind === "phone";

  const drag = useDraggable({
    id: `device-row:${device.id}`,
    // Only where there are splits to drop it on.
    disabled: !hasContentOpener(),
    data: dndData({
      source: { kind: "device", deviceId: device.id },
      preview: () => <span className="base-drag-ghost">{device.name}</span>,
    }),
  });
  const beside = device.status === "live" && compare && !compare.tab.deviceIds.includes(device.id) ? compare : null;
  const addBeside = () => beside && compareInto(beside.base, beside.tab.id, [device.id]);

  const open = () => openDevice(device.id);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    open();
  };

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const items: MenuItem[] = [
      { label: device.name, caption: true },
      { label: "Open", onSelect: open },
      ...(hasContentOpener()
        ? [{ label: "Open in a split to the right", onSelect: () => openDevice(device.id, { split: true }) }]
        : []),
    ];
    if (beside) {
      const name = deviceTabName(beside.tab.deviceIds, useDevicesStore.getState().list);
      items.push({ label: `Compare with ${name}`, onSelect: addBeside });
    }
    if (phone) {
      const toggle = () => void setAgentsAllowed(api, device, !device.agentsAllowed);
      items.push({ ...agentsAllowedItem(device, toggle), dividerBefore: true });
    } else if (device.status === "stopped" || device.status === "failed") {
      items.push({ label: "Start", dividerBefore: true, onSelect: () => void startDevice(api, device) });
    } else if (device.status === "live") {
      items.push({ label: `Stop ${device.name}`, dividerBefore: true, onSelect: () => void stopDevice(api, device) });
    }
    setMenu({ x: e.clientX, y: e.clientY, label: device.name, items, className: "dv-menu" });
  };

  return (
    <>
      <div
        ref={drag.setNodeRef}
        {...drag.listeners}
        className={`dv-row${active ? " dv-row--on" : ""}${device.status === "stopped" ? " dv-row--off" : ""}`}
        role="button"
        tabIndex={0}
        aria-current={active || undefined}
        title={`${device.name}: open as a tab here. Drag to a split edge, or onto an open device to compare them.`}
        onClick={open}
        onKeyDown={onKeyDown}
        onContextMenu={onContextMenu}
      >
        <DeviceIcon device={device} />
        <span className="dv-row__text">
          <span className="dv-row__name">{device.name}</span>
          <span className={`dv-row__status${warn ? " dv-row__status--warn" : ""}`}>{text}</span>
        </span>
        {agent ? (
          <span className="dv-row__who" title={`${agent.name} is driving`} role="img" aria-label={`${agent.name} is driving`}>
            <StatusBadge status="working" size={16} surface="rail">
              {agent.session ? <SessionHarnessIcon session={agent.session} size={16} /> : <Bot size={16} aria-hidden />}
            </StatusBadge>
          </span>
        ) : device.viewOnly ? (
          <span className="dv-row__tag">View only</span>
        ) : null}
        {device.status === "booting" ? (
          <LoaderCircle size={12} className="dv-spin" aria-label="Starting" />
        ) : device.status === "stopped" && !phone ? (
          <button
            type="button"
            className="btn btn--secondary dv-btn"
            onClick={(e) => {
              e.stopPropagation();
              void startDevice(api, device);
            }}
          >
            Start
          </button>
        ) : null}
        {beside ? (
          <button
            type="button"
            className="dv-ib dv-row__compare"
            title="Compare with the open device"
            aria-label="Compare with the open device"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              addBeside();
            }}
          >
            <Columns2 size={15} aria-hidden />
          </button>
        ) : null}
      </div>
      {menu ? <PointMenu menu={menu} onClose={closeMenu} /> : null}
    </>
  );
}
