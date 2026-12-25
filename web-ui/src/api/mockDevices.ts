/**
 * Mock of the daemon's devices: a small fleet in every list state, and a fake video source that draws a sample app.
 * Frames go out in the daemon's wire format (H.264 AVCC) where the browser can encode it, else as ready-drawn pictures.
 * What is typed is only drawn, never logged.
 */
import { createMockDeviceControl } from "./mockDeviceControl";
import { paintMockScreen, mockElements, mockPress, mockTouch, mockWheel, newMockScreen, type MockScreen } from "./mockDeviceScreen";
import type { DeviceSocket } from "./deviceSocket";
import { ApiError } from "./errors";
import type {
  Device,
  DeviceAction,
  DeviceCaptureRequest,
  DeviceList,
  DeviceRecording,
  DeviceSettings,
  DeviceUiResponse,
  DeviceViewerMessage,
  ToolingNotice,
  WSEvent,
} from "./types";

const BOOT_MS = 1500;
const FRAME_MS = 100;
const KEY_EVERY = 30;

function seedDevices(): Device[] {
  return [
    { id: "avd:Pixel_9", name: "Pixel 9", kind: "emulator", platform: "android", status: "live", osVersion: "16", width: 412, height: 915, rotation: 0, app: "Daytrips", screen: "Trips" },
    { id: "avd:Pixel_Tablet", name: "Pixel Tablet", kind: "emulator", platform: "android", status: "stopped", osVersion: "15", width: 800, height: 1280 },
    { id: "sim:IPHONE-17", name: "iPhone 17", kind: "simulator", platform: "ios", status: "stopped", osVersion: "26.0", width: 402, height: 874 },
    { id: "avd:Pixel_6", name: "Pixel 6", kind: "emulator", platform: "android", status: "failed", osVersion: "14", width: 412, height: 892, failure: "Not enough free memory on Mock machine. Stop another device, then try again." },
    { id: "phone:R5CT10", name: "Galaxy S24", kind: "phone", platform: "android", status: "unauthorized", width: 384, height: 832 },
  ];
}

export function createMockDevices(emit: (ev: WSEvent) => void) {
  const machine = "Mock machine";
  let devices = seedDevices();
  let notices: ToolingNotice[] = [];
  let settings: DeviceSettings = {};
  const recording = new Map<string, DeviceRecording>();
  const screens = new Map<string, MockScreen>();
  const sockets = new Map<DeviceSocket, string>();
  const boots = new Map<string, ReturnType<typeof setTimeout>>();

  const list = (): DeviceList => structuredClone({ machine, devices, notices, recording: [...recording.values()] });
  const changed = () => emit({ type: "devices:changed", list: list() });
  const find = (id: string): Device => {
    const d = devices.find((x) => x.id === id);
    if (!d) throw new ApiError("No such device", 404, "no_such_device");
    return d;
  };
  const patch = (id: string, next: Partial<Device>): Device => {
    find(id);
    devices = devices.map((d) => (d.id === id ? { ...d, ...next } : d));
    changed();
    const device = find(id);
    for (const [socket, watched] of sockets) if (watched === id) socket.onevent?.({ type: "state", device: { ...device } });
    return { ...device };
  };
  const screenOf = (id: string) => {
    let s = screens.get(id);
    if (!s) screens.set(id, (s = newMockScreen()));
    return s;
  };
  const stopBoot = (id: string) => {
    clearTimeout(boots.get(id));
    boots.delete(id);
  };
  const control = createMockDeviceControl({ find, patch, screenOf });

  const liveDevice = (id: string): Device => {
    const d = find(id);
    if (d.status !== "live") throw new ApiError("Not live", 409, "not_live");
    return d;
  };
  const captured = (id: string, scope: DeviceCaptureRequest, ext: string): string => {
    const at = new Date();
    const hhmm = `${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}`;
    return `/mock/${scope.scopeId}/${liveDevice(id).name.toLowerCase().replace(/\W+/g, "-")}-${hhmm}.${ext}`;
  };

  /** One action that control let through. */
  function apply(id: string, a: DeviceAction) {
    const screen = screenOf(id);
    if (a.type === "rotate") patch(id, { rotation: find(id).rotation === 90 ? 0 : 90 });
    else if (a.type === "tap") {
      mockTouch(screen, "down", a);
      mockTouch(screen, "up", a);
    } else if (a.type === "press") mockPress(screen, a.button);
    else if (a.type === "scroll") mockWheel(screen, a.dy);
    else if (a.type === "type") screen.typed += a.text;
    else if (a.type === "key" && a.code === "Backspace") screen.typed = screen.typed.slice(0, -1);
    else if (a.type === "appearance") screen.light = a.mode === "light";
    else if (a.type === "openLink") screen.view = "detail";
    settle(id);
  }

  /** Tell everyone which screen the app is on now. */
  function settle(id: string) {
    const { view } = screenOf(id);
    const name = view === "trips" ? "Trips" : view === "detail" ? "Trip" : view === "home" ? "Home screen" : "Recents";
    if (find(id).screen !== name) patch(id, { screen: name });
  }

  function openDeviceSocket(id: string): DeviceSocket {
    let timer: ReturnType<typeof setInterval> | undefined;
    let encoder: VideoEncoder | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let visible = false;
    let seq = 0;
    let drawn = "";
    let size = "";
    let needKey = true;
    let encodable: boolean | null = null;

    const socket: DeviceSocket = {
      send,
      close() {
        clearInterval(timer);
        if (encoder && encoder.state !== "closed") encoder.close();
        encoder = null;
        sockets.delete(socket);
      },
      onopen: null,
      onevent: null,
      onpacket: null,
      onclose: null,
      onpicture: null,
    };
    sockets.set(socket, id);

    const gate = control.viewer(id);

    function input(message: DeviceViewerMessage) {
      const device = devices.find((d) => d.id === id);
      if (!device || device.status !== "live" || !gate(message)) return;
      if (message.type === "touch") {
        mockTouch(screenOf(id), message.phase, message);
        settle(id);
      } else if (message.type === "input") apply(id, message.action);
    }

    function send(message: DeviceViewerMessage) {
      if (message.type === "visible") {
        visible = message.visible;
        needKey = true;
        drawn = "";
        void frame();
      } else if (message.type === "touch" || message.type === "input") {
        input(message);
        void frame();
      }
    }

    async function frame() {
      const device = devices.find((d) => d.id === id);
      if (!visible || !device || device.status !== "live" || typeof document === "undefined") return;
      const turned = device.rotation === 90 || device.rotation === 270;
      // Even sizes: H.264 has no odd ones.
      const w = 2 * Math.round((turned ? (device.height ?? 915) : (device.width ?? 412)) / 2);
      const h = 2 * Math.round((turned ? (device.width ?? 412) : (device.height ?? 915)) / 2);
      canvas ??= document.createElement("canvas");
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const screen = screenOf(id);
      const state = JSON.stringify([screen, w, h, new Date().getMinutes()]);
      if (state === drawn) return;
      drawn = state;
      paintMockScreen(ctx, w, h, screen, device);
      encodable ??= await canEncode(w, h);
      if (!sockets.has(socket) || !visible) return;
      if (!encodable) return socket.onpicture?.(canvas, w, h);
      if (size !== `${w}x${h}` || !encoder || encoder.state === "closed") {
        if (encoder && encoder.state !== "closed") encoder.close();
        size = `${w}x${h}`;
        needKey = true;
        encoder = new VideoEncoder({
          output: (chunk, meta) => {
            const config = meta?.decoderConfig;
            if (config?.description) {
              socket.onevent?.({ type: "config", codec: config.codec, description: base64(config.description), width: w, height: h });
            }
            const packet = new Uint8Array(5 + chunk.byteLength);
            const view = new DataView(packet.buffer);
            view.setUint8(0, chunk.type === "key" ? 1 : 0);
            view.setUint32(1, (seq += 1));
            chunk.copyTo(packet.subarray(5));
            socket.onpacket?.(packet.buffer);
          },
          error: () => {
            encodable = false;
            drawn = "";
          },
        });
        encoder.configure({ codec: "avc1.42001f", width: w, height: h, avc: { format: "avc" }, latencyMode: "realtime" });
      }
      const picture = new VideoFrame(canvas, { timestamp: seq * 16667 });
      encoder.encode(picture, { keyFrame: needKey || seq % KEY_EVERY === 0 });
      needKey = false;
      picture.close();
    }

    setTimeout(() => {
      if (!sockets.has(socket)) return;
      socket.onevent?.({ type: "state", device: { ...find(id) } });
      socket.onopen?.();
      timer = setInterval(() => void frame(), FRAME_MS);
    }, 0);
    return socket;
  }

  return {
    async listDevices(): Promise<DeviceList> {
      return list();
    },
    async startDevice(id: string): Promise<Device> {
      const d = find(id);
      if (d.status === "live" || d.status === "booting") throw new ApiError("Already running", 409, "already_running");
      stopBoot(id);
      const booting = patch(id, { status: "booting", failure: undefined });
      boots.set(id, setTimeout(() => void patch(id, { status: "live", rotation: 0, app: "Daytrips", screen: "Trips" }), BOOT_MS));
      return booting;
    },
    async stopDevice(id: string, force?: boolean): Promise<Device> {
      if (find(id).kind === "phone") throw new ApiError("Phones cannot be stopped", 409, "not_stoppable");
      if (find(id).holder?.by === "agent" && !force) throw new ApiError("An agent is using it", 409, "held");
      stopBoot(id);
      screens.delete(id);
      return patch(id, { status: "stopped", app: undefined, screen: undefined, holder: undefined });
    },
    async cancelDeviceStart(id: string): Promise<Device> {
      stopBoot(id);
      return patch(id, { status: "stopped" });
    },
    async captureDeviceScreenshot(id: string, scope: DeviceCaptureRequest): Promise<{ path: string }> {
      return { path: captured(id, scope, "png") };
    },
    async startDeviceRecording(id: string, scope: DeviceCaptureRequest): Promise<{ path: string }> {
      const path = captured(id, scope, "mp4");
      recording.set(id, { id, since: Date.now(), ...scope });
      changed();
      return { path };
    },
    async stopDeviceRecording(id: string, scope: DeviceCaptureRequest): Promise<{ path: string }> {
      recording.delete(id);
      changed();
      return { path: captured(id, scope, "mp4") };
    },
    async deviceUi(id: string): Promise<DeviceUiResponse> {
      // A view-only device (no helper on it) has no element tree.
      if (liveDevice(id).viewOnly) throw new ApiError("No element info", 409, "no_element_info");
      return { elements: mockElements(screenOf(id)), source: "accessibility" };
    },
    async deviceInput(id: string, action: DeviceAction, mirrored?: boolean): Promise<object> {
      liveDevice(id);
      if (control.action(id, action, !!mirrored)) apply(id, action);
      return {};
    },
    async fetchDeviceScreenshot(id: string): Promise<Blob> {
      if (find(id).status !== "live") throw new ApiError("Not live", 409, "not_live");
      return new Blob([], { type: "image/png" });
    },
    async getDeviceSettings(): Promise<DeviceSettings> {
      return { ...settings };
    },
    async putDeviceSettings(next: DeviceSettings): Promise<DeviceSettings> {
      if (next.adbPath !== undefined && !next.adbPath.startsWith("/")) throw new ApiError("Bad path", 400, "bad_path");
      settings = { ...next };
      return { ...settings };
    },
    openDeviceSocket,
    ...control.routes,
    /** Test hooks: put a device, or the tooling notices, into any state. */
    __devices: {
      patch: (id: string, next: Partial<Device>) => patch(id, next),
      /** An agent takes the device and works on it until the user takes over. */
      drive: control.drive,
      set(next: { devices?: Device[]; notices?: ToolingNotice[] }) {
        devices = next.devices ?? devices;
        notices = next.notices ?? notices;
        changed();
      },
      drop(id: string, code = 1006) {
        for (const [socket, watched] of sockets) {
          if (watched !== id) continue;
          socket.close();
          socket.onclose?.(code);
        }
      },
    },
  };
}

async function canEncode(width: number, height: number): Promise<boolean> {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return false;
  try {
    const { supported } = await VideoEncoder.isConfigSupported({ codec: "avc1.42001f", width, height, avc: { format: "avc" } });
    return !!supported;
  } catch {
    return false;
  }
}

function base64(data: AllowSharedBufferSource): string {
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
  return btoa(String.fromCharCode(...bytes));
}
