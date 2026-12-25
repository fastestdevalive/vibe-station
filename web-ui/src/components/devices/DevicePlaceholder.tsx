import { LoaderCircle, Play, TriangleAlert, WifiOff } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Device } from "@/api/types";
import { osLabel, screenRatio, sizeLabel } from "@/lib/devices/format";
import { refreshDevices } from "@/store/devicesStore";
import { cancelStart, startDevice } from "./actions";
import { DeviceIcon } from "./DeviceIcon";

/** Shown in place of a screen when there is none. */
export function DevicePlaceholder({ api, device, machine }: { api: ApiInstance; device: Device; machine: string }) {
  const retry = (
    <button
      type="button"
      className="btn btn--secondary dv-btn"
      // A phone can't be started: look again.
      onClick={() => void (device.kind === "phone" ? refreshDevices(api) : startDevice(api, device))}
    >
      Try again
    </button>
  );

  if (device.status === "booting") {
    const { width, height } = screenRatio(device);
    return (
      // The frame has the final shape, so the screen doesn't jump when it arrives.
      <div className="dv-stage">
        <div className="dv-dev dv-dev--boot" style={{ aspectRatio: `${width} / ${height}` }} role="status">
          <LoaderCircle size={16} className="dv-spin" aria-hidden />
          <b>Starting {device.name}</b>
          <span>{device.platform === "ios" ? "Waiting for the simulator" : "Waiting for Android to finish starting"}</span>
          <button type="button" className="btn btn--secondary dv-btn" onClick={() => void cancelStart(api, device)}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  if (device.status === "failed") {
    return (
      <div className="dv-msg" role="status">
        <TriangleAlert size={22} aria-hidden />
        <b>{device.name} didn’t start</b>
        <span>{device.failure ?? `It did not finish starting on ${machine}. Try again.`}</span>
        {retry}
      </div>
    );
  }
  if (device.status === "not_answering") {
    return (
      <div className="dv-msg" role="status">
        <WifiOff size={22} aria-hidden />
        <b>{device.name} is not answering</b>
        <span>adb sees the phone but gets no reply. Unplug it and plug it back in, or restart it.</span>
        {retry}
      </div>
    );
  }
  if (device.status === "unauthorized") {
    return (
      <div className="dv-msg" role="status">
        {/* A drawing of the phone's own dialog; it is answered there. */}
        <div className="dv-dlg" aria-hidden>
          <b>Allow USB debugging?</b>
          <span>The computer's key fingerprint is shown here.</span>
          <span>☑ Always allow from this computer</span>
          <span className="dv-dlg__buttons">
            <i>Cancel</i>
            <i>Allow</i>
          </span>
        </div>
        <b>Allow USB debugging on the phone</b>
        <span>
          Unlock {device.name} and tap Allow. Tick “Always allow” to skip this next time. This tab opens the screen as soon
          as you do.
        </span>
      </div>
    );
  }
  const what = device.kind === "simulator" ? "Simulator" : device.kind === "phone" ? "Phone" : "Emulator";
  return (
    <div className="dv-msg" role="status">
      <DeviceIcon device={device} size={22} />
      <b>{device.name} is stopped</b>
      <span>{[what, osLabel(device), sizeLabel(device)].filter(Boolean).join(" · ")}</span>
      {device.kind === "phone" ? null : (
        <button type="button" className="btn btn--primary dv-btn" onClick={() => void startDevice(api, device)}>
          <Play size={13} aria-hidden />
          Start
        </button>
      )}
    </div>
  );
}
