import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceSocket } from "@/api/deviceSocket";
import type { DeviceViewerMessage } from "@/api/types";
import { createDeviceStream, MAX_BACKLOG, type VideoSink } from "./stream";

function fakes() {
  const sockets: Array<DeviceSocket & { sent: DeviceViewerMessage[] }> = [];
  const open = () => {
    const sent: DeviceViewerMessage[] = [];
    const s = {
      sent,
      send: (m: DeviceViewerMessage) => void sent.push(m),
      close: vi.fn(),
      onopen: null,
      onevent: null,
      onpacket: null,
      onclose: null,
      onpicture: null,
    } as DeviceSocket & { sent: DeviceViewerMessage[] };
    sockets.push(s);
    return s;
  };
  let backlog = 0;
  const sink: VideoSink & { pushed: number[] } = {
    pushed: [],
    configure: vi.fn(),
    push: (_d, _k, seq) => void sink.pushed.push(seq),
    backlog: () => backlog,
    reset: vi.fn(),
    close: vi.fn(),
  };
  const handlers = { onPhase: vi.fn(), onError: vi.fn() };
  return { sockets, open, sink, handlers, setBacklog: (n: number) => (backlog = n) };
}

function packet(seq: number, key: boolean): ArrayBuffer {
  const buf = new ArrayBuffer(6);
  const view = new DataView(buf);
  view.setUint8(0, key ? 1 : 0);
  view.setUint32(1, seq);
  return buf;
}

describe("device stream", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("waits for a key frame, acks, and restarts when the decoder falls behind", () => {
    const f = fakes();
    const stream = createDeviceStream(f.open, f.sink, f.handlers);
    const s = f.sockets[0]!;
    s.onopen!();
    s.onpacket!(packet(1, false));
    s.onpacket!(packet(2, true));
    s.onpacket!(packet(3, false));
    expect(f.sink.pushed).toEqual([2, 3]);
    vi.advanceTimersByTime(100);
    expect(s.sent).toContainEqual({ type: "ack", seq: 3, backlog: 0 });

    s.sent.length = 0;
    f.setBacklog(MAX_BACKLOG + 1);
    s.onpacket!(packet(4, false));
    expect(s.sent).toEqual([
      { type: "visible", visible: false },
      { type: "visible", visible: true },
    ]);
    f.setBacklog(0);
    s.onpacket!(packet(5, false));
    expect(f.sink.pushed).toEqual([2, 3]);
    stream.close();
  });

  it("reconnects after a drop but not after 4401 or 4403", () => {
    for (const code of [4401, 4403]) {
      const f = fakes();
      const stream = createDeviceStream(f.open, f.sink, f.handlers);
      f.sockets[0]!.onclose!(1006);
      expect(f.handlers.onPhase).toHaveBeenLastCalledWith("reconnecting");
      vi.advanceTimersByTime(600);
      expect(f.sockets).toHaveLength(2);
      // The daemon sends no video until told, so every new socket is told.
      f.sockets[1]!.onopen!();
      expect(f.sockets[1]!.sent).toContainEqual({ type: "visible", visible: true });
      f.sockets[1]!.onclose!(code);
      vi.advanceTimersByTime(60_000);
      expect(f.sockets).toHaveLength(2);
      expect(f.handlers.onPhase).toHaveBeenLastCalledWith("ended");
      stream.close();
    }
  });

  it("keeps input errors off the video strip", () => {
    const f = fakes();
    const onInputError = vi.fn();
    const stream = createDeviceStream(f.open, f.sink, { ...f.handlers, onInputError });
    f.sockets[0]!.onevent!({ type: "error", code: "input_held" });
    expect(onInputError).toHaveBeenCalledWith("input_held");
    f.sockets[0]!.onevent!({ type: "error", code: "control_ended" });
    expect(onInputError).toHaveBeenCalledWith("control_ended");
    expect(f.handlers.onError).not.toHaveBeenCalled();
    f.sockets[0]!.onevent!({ type: "error", code: "not_live" });
    expect(f.handlers.onError).toHaveBeenCalledWith("not_live");
    stream.close();
  });

  it("tells a new connection whether the screen is visible", () => {
    const f = fakes();
    const stream = createDeviceStream(f.open, f.sink, f.handlers);
    stream.setVisible(false);
    f.sockets[0]!.onopen!();
    expect(f.sockets[0]!.sent.at(-1)).toEqual({ type: "visible", visible: false });
    stream.close();
  });
});
