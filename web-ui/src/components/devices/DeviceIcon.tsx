import { Columns2, Smartphone, Tablet } from "lucide-react";
import type { Device } from "@/api/types";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { isTablet } from "@/lib/devices/format";
import { useDevicesStore } from "@/store/devicesStore";
import { useDeviceAgent } from "./agent";

export function DeviceIcon({ device, size = 16, className }: { device: Device | undefined; size?: number; className?: string }) {
  const Icon = device && isTablet(device) ? Tablet : Smartphone;
  return <Icon size={size} strokeWidth={1.6} className={className} aria-hidden />;
}

/** The icon on a device tab; spins a badge while an agent drives the device. */
export function DeviceTabIcon({ deviceIds, active }: { deviceIds: string[]; active: boolean }) {
  const device = useDevicesStore((s) => s.list?.devices.find((d) => d.id === deviceIds[0]));
  const agent = useDeviceAgent(device);
  if (deviceIds.length > 1) return <Columns2 size={13} className="tab__icon" aria-hidden />;
  const icon = <DeviceIcon device={device} size={13} className="tab__icon" />;
  if (!agent) return icon;
  return (
    <StatusBadge status="working" detail={`${agent.name} is driving`} size={13} surface={active ? "tab-active" : "tab"}>
      {icon}
    </StatusBadge>
  );
}
