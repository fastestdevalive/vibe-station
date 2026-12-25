import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import type { Device } from "@/api/types";
import { useDevicesStore } from "@/store/devicesStore";
import { recordingOf, stopRecording } from "./recording";

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** In the bar while one of the tab's devices is being recorded. */
export function RecordingChip({ api, devices }: { api: ApiInstance; devices: Device[] }) {
  const list = useDevicesStore((s) => s.list);
  const device = devices.find((d) => recordingOf(list, d.id));
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!device) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [device?.id]);
  if (!device) return null;
  return (
    <button
      type="button"
      className="btn dv-btn dv-btn--ghost dv-recb"
      title={`Stop recording ${device.name}`}
      aria-label={`Stop recording ${device.name}`}
      onClick={() => void stopRecording(api, device.id)}
    >
      <i aria-hidden />
      <span className="dv-recb__time">{elapsed(now - recordingOf(list, device.id)!.since)}</span>
      <span className="dv-recb__word">Stop</span>
    </button>
  );
}
