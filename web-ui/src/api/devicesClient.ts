import { webDeviceSocket, type DeviceSocket } from "./deviceSocket";
import { ApiError, parseErrorBody } from "./errors";
import type {
  Device,
  DeviceAction,
  DeviceCaptureRequest,
  DeviceCaptureResponse,
  DeviceList,
  DeviceSettings,
  DeviceUiResponse,
} from "./types";

interface Deps {
  baseUrl: () => string;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** URL of `/ws/device` with the desktop token when there is one. */
  deviceWsUrl: (id: string) => string;
  onAuthExpired: () => void;
}

/** Devices REST + video socket; spread into the client object and mirrored by `mockDevices.ts`. */
export function createDevicesClient({ baseUrl, apiFetch, deviceWsUrl, onAuthExpired }: Deps) {
  const url = (id: string, rest: string) => `${baseUrl()}/devices/${encodeURIComponent(id)}/${rest}`;

  async function call<T>(target: string, method = "GET", body?: unknown): Promise<T> {
    const res = await apiFetch(target, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const { code, message } = parseErrorBody(await res.text(), res.statusText);
      throw new ApiError(message, res.status, code);
    }
    return (await res.json()) as T;
  }

  return {
    listDevices: () => call<DeviceList>(`${baseUrl()}/devices`),
    startDevice: (id: string) => call<Device>(url(id, "start"), "POST", {}),
    stopDevice: (id: string, force?: boolean) => call<Device>(url(id, "stop"), "POST", force ? { force } : {}),
    takeDevice: (id: string) => call<Device>(url(id, "take"), "POST", {}),
    releaseDevice: (id: string) => call<Device>(url(id, "release"), "POST", {}),
    /** Gives the device back to the agent that was paused. */
    handBackDevice: (id: string) => call<Device>(url(id, "hand-back"), "POST", {}),
    setDeviceAgentsAllowed: (id: string, allowed: boolean) => call<Device>(url(id, "agents-allowed"), "PUT", { allowed }),
    cancelDeviceStart: (id: string) => call<Device>(url(id, "cancel-start"), "POST", {}),
    /** Saves a screenshot to Artifacts. */
    captureDeviceScreenshot: (id: string, scope: DeviceCaptureRequest) =>
      call<DeviceCaptureResponse>(url(id, "screenshot"), "POST", scope),
    /** The picture itself; fetched so that the auth token goes with it. */
    async fetchDeviceScreenshot(id: string): Promise<Blob> {
      const res = await apiFetch(url(id, "screenshot"));
      if (!res.ok) {
        const { code, message } = parseErrorBody(await res.text(), res.statusText);
        throw new ApiError(message, res.status, code);
      }
      return res.blob();
    },
    /** The elements on screen. `source` adds their source files and lines, which takes seconds longer. */
    deviceUi: (id: string, opts?: { source?: boolean }) =>
      call<DeviceUiResponse>(`${url(id, "ui")}${opts?.source ? "?source=1" : ""}`),
    /** One action over REST; `mirrored` ("Do it on all") is refused rather than taking over from an agent. */
    deviceInput: (id: string, action: DeviceAction, mirrored?: boolean) =>
      call<object>(url(id, "input"), "POST", { action, ...(mirrored ? { mirrored } : {}) }),
    startDeviceRecording: (id: string, scope: DeviceCaptureRequest) =>
      call<DeviceCaptureResponse>(url(id, "recording"), "POST", scope),
    stopDeviceRecording: (id: string, scope: DeviceCaptureRequest) =>
      call<DeviceCaptureResponse>(url(id, "recording"), "DELETE", scope),
    getDeviceSettings: () => call<DeviceSettings>(`${baseUrl()}/devices/settings`),
    putDeviceSettings: (settings: DeviceSettings) => call<DeviceSettings>(`${baseUrl()}/devices/settings`, "PUT", settings),
    openDeviceSocket: (id: string): DeviceSocket => webDeviceSocket(deviceWsUrl(id), onAuthExpired),
  };
}
