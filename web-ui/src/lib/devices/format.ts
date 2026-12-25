/** Words and grouping for devices, shared by the list, the tab and the bar. */
import type { AgentAction, Device } from "@/api/types";

export const isTablet = (d: Device) => !!d.width && !!d.height && Math.min(d.width, d.height) >= 600;

export function osLabel(d: Device): string {
  const os = d.platform === "ios" ? "iOS" : "Android";
  if (!d.osVersion) return os;
  return /^\d/.test(d.osVersion) ? `${os} ${d.osVersion}` : d.osVersion;
}

export const sizeLabel = (d: Device) => (d.width && d.height ? `${d.width} × ${d.height}` : "");

/** Line 2 of a list row; `warn` = drawn in the warning colour. */
export function rowStatus(d: Device): { text: string; warn?: boolean } {
  switch (d.status) {
    case "unauthorized":
      return { text: "Allow USB debugging on the phone", warn: true };
    case "booting":
      return { text: "Starting…" };
    case "disconnected":
      return { text: "Disconnected", warn: true };
    case "failed":
      return { text: "Didn’t start" };
    case "not_answering":
      return { text: "Not answering", warn: true };
    default:
      return { text: [d.kind === "phone" ? "USB" : "", osLabel(d), sizeLabel(d)].filter(Boolean).join(" · ") };
  }
}

/** The word after the name in the bar, for a device with no live screen. */
export function statusWord(d: Device): string {
  return {
    stopped: "Stopped",
    booting: "Starting…",
    disconnected: "Disconnected",
    unauthorized: "Waiting for the phone",
    not_answering: "Not answering",
    failed: "Didn’t start",
    live: "",
  }[d.status];
}

/** Sections of the Devices list; phones stay together whatever their state. */
export function deviceSections(devices: Device[]): Array<{ title: string; devices: Device[] }> {
  return [
    { title: "Running", devices: devices.filter((d) => d.kind !== "phone" && d.status !== "stopped") },
    { title: "Phones", devices: devices.filter((d) => d.kind === "phone") },
    { title: "Stopped", devices: devices.filter((d) => d.kind !== "phone" && d.status === "stopped") },
  ].filter((s) => s.devices.length > 0);
}

/** What the driving strip says an agent is doing. */
export const ACTION_TEXT: Record<AgentAction, string> = {
  looking: "looking at the screen",
  tapping: "tapping",
  swiping: "swiping",
  typing: "typing",
  pressing: "pressing a button",
  installing: "installing the app",
  resuming: "picking up where it was",
};

/** Has a screen to draw (a dropped phone keeps its last frame). */
export const hasScreen = (d: Device) => d.status === "live" || d.status === "disconnected";

/** Width over height of the screen as it is turned now. */
export function screenRatio(d: Device): { width: number; height: number } {
  const width = d.width ?? 412;
  const height = d.height ?? 915;
  return d.rotation === 90 || d.rotation === 270 ? { width: height, height: width } : { width, height };
}

export const clockTime = (at: Date) => at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
