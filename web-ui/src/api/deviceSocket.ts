import type { DeviceStreamEvent, DeviceViewerMessage } from "./types";

/**
 * One viewer connection to `/ws/device`. The real one wraps a WebSocket, the mock one produces the same frames.
 * Frames and input content are never logged.
 */
export interface DeviceSocket {
  send(message: DeviceViewerMessage): void;
  close(): void;
  onopen: (() => void) | null;
  onevent: ((event: DeviceStreamEvent) => void) | null;
  /** `[u8 flags, bit0 = key][u32 BE seq][AVCC access unit]`. */
  onpacket: ((packet: ArrayBuffer) => void) | null;
  onclose: ((code: number) => void) | null;
  /** Mock only: a ready-drawn picture, for browsers that cannot encode H.264. */
  onpicture: ((picture: CanvasImageSource, width: number, height: number) => void) | null;
}

export function webDeviceSocket(url: string, onAuthExpired: () => void): DeviceSocket {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const socket: DeviceSocket = {
    send(message) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    },
    close() {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
    },
    onopen: null,
    onevent: null,
    onpacket: null,
    onclose: null,
    onpicture: null,
  };
  ws.onopen = () => socket.onopen?.();
  ws.onmessage = (ev: MessageEvent) => {
    if (typeof ev.data !== "string") return socket.onpacket?.(ev.data as ArrayBuffer);
    try {
      socket.onevent?.(JSON.parse(ev.data) as DeviceStreamEvent);
    } catch {
      /* a frame that is not JSON is ignored */
    }
  };
  ws.onclose = (ev: CloseEvent) => {
    // Same as the main socket: 4401 = signed out.
    if (ev.code === 4401) onAuthExpired();
    socket.onclose?.(ev.code);
  };
  return socket;
}
