import { afterEach, describe, expect, it, vi } from "vitest";
import { mseSink, webCodecsSink } from "./sinks";

const { createObjectURL, revokeObjectURL } = URL;
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(URL, { createObjectURL, revokeObjectURL });
});

describe("decoder recovery", () => {
  it("WebCodecs tries software once, then reports no decoder without looping", () => {
    const decoders: Array<{ init: VideoDecoderInit; used: string[] }> = [];
    vi.stubGlobal(
      "VideoDecoder",
      class {
        state = "unconfigured";
        used: string[] = [];
        constructor(public init: VideoDecoderInit) {
          decoders.push(this);
        }
        configure(c: VideoDecoderConfig) {
          this.state = "configured";
          this.used.push(c.hardwareAcceleration!);
        }
        close() {}
      },
    );
    const restart = vi.fn();
    const fatal = vi.fn();
    const sink = webCodecsSink(document.createElement("canvas"), restart, fatal);
    const fail = () => decoders.at(-1)!.init.error(new DOMException("no"));
    sink.configure("avc1", new Uint8Array(), 2, 2);
    fail();
    expect(decoders.map((d) => d.used)).toEqual([["prefer-hardware"], ["prefer-software"]]);
    expect(restart).toHaveBeenCalledTimes(1);
    fail();
    expect(fatal).toHaveBeenCalledTimes(1);
    // The config that follows clears the strip, so it is said again; nothing is rebuilt.
    sink.configure("avc1", new Uint8Array(), 2, 2);
    expect(fatal).toHaveBeenCalledTimes(2);
    expect(decoders).toHaveLength(2);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("MSE rebuilds the player with the same config, and gives up after repeated failures", () => {
    const added: string[] = [];
    vi.stubGlobal(
      "MediaSource",
      class {
        readyState = "open";
        addEventListener() {}
        addSourceBuffer(type: string): never {
          added.push(type);
          throw new Error("cannot");
        }
      },
    );
    Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} });
    const restart = vi.fn();
    const fatal = vi.fn();
    const sink = mseSink(document.createElement("video"), null, restart, fatal);
    sink.configure("avc1", new Uint8Array([1]), 2, 2);
    expect(added).toEqual(Array(4).fill('video/mp4; codecs="avc1"'));
    expect(restart).toHaveBeenCalledTimes(3);
    expect(fatal).toHaveBeenCalledTimes(1);
  });
});
