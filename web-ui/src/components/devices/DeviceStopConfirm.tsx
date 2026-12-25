import type { ApiInstance } from "@/api";
import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { useDevicesStore } from "@/store/devicesStore";
import { forceStopDevice } from "./actions";
import { useDeviceAgent } from "./agent";

/** Asked before stopping a device an agent holds, naming it. */
export function DeviceStopConfirm({ api }: { api: ApiInstance }) {
  const device = useDevicesStore((s) => s.list?.devices.find((d) => d.id === s.stopAskId));
  const agent = useDeviceAgent(device);
  if (!device) return null;
  const close = () => useDevicesStore.setState({ stopAskId: null });
  return (
    <ConfirmDialog
      open
      title={`Stop ${device.name}?`}
      message={`${agent?.name ?? "An agent"} is using it. Stopping the device interrupts that work.`}
      confirmLabel={`Stop ${device.name}`}
      onCancel={close}
      onConfirm={() => {
        close();
        void forceStopDevice(api, device);
      }}
    />
  );
}
