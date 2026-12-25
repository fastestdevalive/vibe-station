/**
 * The viewer side of one device video socket: decoder gating, flow-control acks, visibility and reconnect. The socket
 * and the decoder are passed in, so this has no DOM of its own. Frame contents and input are never logged.
 */
import type { DeviceSocket } from "@/api/deviceSocket";
import type { Device, DeviceStreamEvent, DeviceViewerMessage } from "@/api/types";

export interface VideoSink {
  configure(codec: string, description: Uint8Array, width: number, height: number): void;
  push(data: Uint8Array, key: boolean, seq: number): void;
  /** A picture that needs no decoding (mock). */
  picture?(picture: CanvasImageSource, width: number, height: number): void;
  backlog(): number;
  /** Forget what is queued; the next frame pushed is a key frame. */
  reset(): void;
  close(): void;
}

/** `ended` = no more retries (signed out, or network access was turned off). */
export type StreamPhase = "connecting" | "live" | "reconnecting" | "ended";

export interface DeviceStreamHandlers {
  onPhase(phase: StreamPhase): void;
  onError(code: string | null): void;
  /** One input was not carried out; the picture is unaffected. */
  onInputError?(code: string): void;
  onDevice?(device: Device): void;
  /** Size of the video, so the frame matches what is drawn. */
  onSize?(width: number, height: number): void;
}

export const MAX_BACKLOG = 30;
export const ACK_MS = 100;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 5000;

export function parsePacket(packet: ArrayBuffer): { key: boolean; seq: number; data: Uint8Array } | null {
  if (packet.byteLength < 5) return null;
  const view = new DataView(packet);
  return { key: (view.getUint8(0) & 1) === 1, seq: view.getUint32(1), data: new Uint8Array(packet, 5) };
}

export function base64Bytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function createDeviceStream(open: () => DeviceSocket, sink: VideoSink, handlers: DeviceStreamHandlers) {
  let socket: DeviceSocket | null = null;
  let closed = false;
  let visible = true;
  let size = 0;
  let keyed = false;
  let lastSeq = 0;
  let acked = true;
  let retry = RETRY_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (m: DeviceViewerMessage) => socket?.send(m);

  const ackTimer = setInterval(() => {
    if (acked) return;
    acked = true;
    send({ type: "ack", seq: lastSeq, backlog: sink.backlog() });
  }, ACK_MS);

  /** There is no key-frame request on the wire: hiding and showing restarts the stream with one. */
  function restart() {
    sink.reset();
    keyed = false;
    if (!visible) return;
    send({ type: "visible", visible: false });
    send({ type: "visible", visible: true });
  }

  function event(e: DeviceStreamEvent) {
    if (e.type === "config") {
      keyed = false;
      handlers.onError(null);
      handlers.onSize?.(e.width, e.height);
      sink.configure(e.codec, base64Bytes(e.description), e.width, e.height);
    } else if (e.type === "state") {
      handlers.onDevice?.(e.device);
    } else if (e.type === "error") {
      if (e.code.startsWith("input_") || e.code === "control_ended") handlers.onInputError?.(e.code);
      else handlers.onError(e.code);
    }
  }

  function connect() {
    if (closed) return;
    const s = open();
    socket = s;
    keyed = false;
    const mine = () => socket === s && !closed;
    s.onopen = () => {
      if (!mine()) return;
      if (size > 0) send({ type: "size", long: size });
      send({ type: "visible", visible });
    };
    s.onevent = (e) => {
      if (mine()) event(e);
    };
    const shown = () => {
      retry = RETRY_MIN_MS;
      handlers.onPhase("live");
    };
    s.onpacket = (buffer) => {
      const packet = mine() ? parsePacket(buffer) : null;
      if (!packet) return;
      lastSeq = packet.seq;
      acked = false;
      // Delta frames are useless until a key frame has been taken.
      if (!keyed && !packet.key) return;
      if (sink.backlog() > MAX_BACKLOG) return restart();
      keyed = true;
      sink.push(packet.data, packet.key, packet.seq);
      shown();
    };
    s.onpicture = (picture, width, height) => {
      if (!mine()) return;
      handlers.onSize?.(width, height);
      sink.picture?.(picture, width, height);
      shown();
    };
    s.onclose = (code) => {
      if (!mine()) return;
      socket = null;
      sink.reset();
      if (code === 4401 || code === 4403) return handlers.onPhase("ended");
      handlers.onPhase("reconnecting");
      retryTimer = setTimeout(connect, retry);
      retry = Math.min(RETRY_MAX_MS, retry * 2);
    };
  }

  handlers.onPhase("connecting");
  connect();

  return {
    send,
    setVisible(next: boolean) {
      if (next === visible) return;
      visible = next;
      if (next) {
        sink.reset();
        keyed = false;
      }
      send({ type: "visible", visible: next });
    },
    /** Longest side of the drawn picture, in device pixels. */
    setSize(long: number) {
      const next = Math.round(long);
      if (next <= 0 || next === size) return;
      size = next;
      send({ type: "size", long: next });
    },
    /** The decoder failed: start again from a key frame. */
    restart,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(ackTimer);
      clearTimeout(retryTimer);
      socket?.close();
      socket = null;
      sink.close();
    },
  };
}

export type DeviceStream = ReturnType<typeof createDeviceStream>;
