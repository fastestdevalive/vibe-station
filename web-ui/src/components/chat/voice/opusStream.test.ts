import { afterEach, describe, expect, it, vi } from "vitest";
import { OpusStream, openOpusStream } from "./opusStream";

describe("Opus voice stream", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("falls back when WebCodecs is unavailable", async () => {
    vi.stubGlobal("AudioEncoder", undefined);
    expect(await openOpusStream(new AbortController().signal)).toBeNull();
  });
  it("sends 20ms packets and accepts only draft finals", async () => {
    const sent: unknown[] = [];
    const socket = { readyState: 1, bufferedAmount: 0, send: (value: unknown) => sent.push(value), close: vi.fn(), onmessage: null, onerror: null, onclose: null };
    vi.stubGlobal("WebSocket", { OPEN: 1 });
    const frames: number[] = [];
    class Frame { constructor(init: object) { frames.push((init as { numberOfFrames: number }).numberOfFrames); } close() {} }
    class Encoder {
      static async isConfigSupported() { return { supported: true }; }
      encodeQueueSize = 0;
      constructor(private init: { output: (chunk: { byteLength: number; copyTo: (a: Uint8Array) => void }) => void }) {}
      configure() {}
      encode() { this.init.output({ byteLength: 1, copyTo: (a) => { a[0] = 42; } }); }
      async flush() {}
      close() {}
    }
    const stream = new OpusStream(socket as unknown as WebSocket, Encoder, Frame, {});
    stream.push(new Float32Array(400), 16000);
    const result = stream.finish();
    await Promise.resolve();
    (socket as unknown as WebSocket).onmessage!({ data: JSON.stringify({ type: "final", text: "hello", is_draft: true }) } as MessageEvent);
    expect(await result).toBe("hello");
    expect(frames).toEqual([320, 320]);
    expect(sent[0]).toEqual(new Uint8Array([42]));
    expect(sent[2]).toBe('{"type":"finish"}');
  });
});
