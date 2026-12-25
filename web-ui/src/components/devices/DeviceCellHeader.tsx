/** The line naming one device of a group, with why "Do it on all" leaves it out and the button that removes it. */
import { Bot, X } from "lucide-react";
import type { Device } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { screenRatio, sizeLabel } from "@/lib/devices/format";
import { useDeviceAgent } from "./agent";
import { DeviceIcon } from "./DeviceIcon";

export function DeviceCellHeader({
  device,
  current,
  note,
  onSelect,
  onRemove,
}: {
  device: Device;
  current: boolean;
  note: { text: string; title: string } | null;
  onSelect: () => void;
  onRemove: () => void;
}) {
  const agent = useDeviceAgent(device);
  // A device that never reported its screen has no size to show.
  const size = sizeLabel(device) ? sizeLabel({ ...device, ...screenRatio(device) }) : "";
  return (
    <div className={`dv-ch${current ? " dv-ch--on" : ""}`} onClick={onSelect}>
      {agent ? (
        <StatusBadge status="working" detail={`${agent.name} is driving`} size={14} surface="tab">
          {agent.session ? <SessionHarnessIcon session={agent.session} size={14} /> : <Bot size={14} aria-hidden />}
        </StatusBadge>
      ) : (
        <DeviceIcon device={device} size={13} />
      )}
      <button type="button" className="dv-ch__name" aria-pressed={current} onClick={onSelect}>
        {device.name}
      </button>
      <span className="dv-ch__size">{size}</span>
      {note ? (
        <span className="dv-ch__note" title={note.title}>
          {note.text}
        </span>
      ) : null}
      <button
        type="button"
        className="dv-ib dv-ch__remove"
        title={`Remove ${device.name} from this group`}
        aria-label={`Remove ${device.name} from this group`}
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}
