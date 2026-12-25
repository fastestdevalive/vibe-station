/** The two ways a device stream is drawn: WebCodecs on a canvas, or Media Source Extensions in a `<video>`. */
import { MsePlayer } from "./mse";
import type { VideoSink } from "./stream";

export type SinkKind = "webcodecs" | "mse" | "none";

/** Good frames after which an earlier decoder error no longer counts. */
const RECOVERED_FRAMES = 30;
/** More MSE rebuilds than this inside the window means this browser cannot play the stream. */
const MSE_REBUILDS = 3;
const MSE_WINDOW_MS = 10_000;

/** WebCodecs where the context is secure, else MSE. A canvas picture (mock) works either way. */
export function sinkKind(): SinkKind {
  if (typeof VideoDecoder !== "undefined") return "webcodecs";
  return MsePlayer.supported() ? "mse" : "none";
}

function paint(canvas: HTMLCanvasElement, picture: CanvasImageSource, width: number, height: number) {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  canvas.getContext("2d")?.drawImage(picture, 0, 0, width, height);
}

/**
 * `onRestart`: the decoder was rebuilt and needs a key frame. `onFatal`: it cannot decode this stream; said again on
 * every later config, because a config clears the error on screen.
 */
export function webCodecsSink(canvas: HTMLCanvasElement, onRestart: () => void, onFatal: () => void): VideoSink {
  let decoder: VideoDecoder | null = null;
  let config: VideoDecoderConfig | null = null;
  let software = false;
  let fatal = false;
  let good = 0;

  function failed() {
    decoder = null;
    if (fatal) return;
    // Software once (a machine with no usable hardware H.264 decoder), then give up.
    if (software && good < RECOVERED_FRAMES) {
      fatal = true;
      return onFatal();
    }
    software = true;
    good = 0;
    build();
    onRestart();
  }

  function build() {
    if (!config || fatal) return;
    try {
      if (!decoder || decoder.state === "closed") {
        decoder = new VideoDecoder({
          output: (frame) => {
            good += 1;
            paint(canvas, frame, frame.displayWidth, frame.displayHeight);
            frame.close();
          },
          error: failed,
        });
      }
      decoder.configure({ ...config, hardwareAcceleration: software ? "prefer-software" : "prefer-hardware" });
    } catch {
      failed();
    }
  }

  return {
    configure(codec, description) {
      config = { codec, description, optimizeForLatency: true };
      if (fatal) return onFatal();
      build();
    },
    push(data, key, seq) {
      if (decoder?.state !== "configured") return;
      decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: seq * 16667, data }));
    },
    picture: (picture, width, height) => paint(canvas, picture, width, height),
    backlog: () => (decoder?.state === "configured" ? decoder.decodeQueueSize : 0),
    reset() {
      if (decoder?.state !== "configured") return;
      decoder.reset();
      build();
    },
    close() {
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = null;
    },
  };
}

export function mseSink(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement | null,
  onRestart: () => void,
  onFatal: () => void,
): VideoSink {
  let config: [string, Uint8Array, number, number] | null = null;
  let player: MsePlayer | null = null;
  let fatal = false;
  let rebuilds: number[] = [];

  const newPlayer = () => (MsePlayer.supported() ? new MsePlayer(video, failed) : null);

  /** A broken player stays broken: a new one gets the same config, then asks for a key frame. */
  function failed() {
    player?.close();
    player = null;
    const now = Date.now();
    rebuilds = [...rebuilds.filter((t) => now - t < MSE_WINDOW_MS), now];
    if (rebuilds.length > MSE_REBUILDS) {
      fatal = true;
      return onFatal();
    }
    player = newPlayer();
    if (config) player?.configure(...config);
    onRestart();
  }

  player = newPlayer();
  return {
    configure(...next) {
      config = next;
      if (fatal) return onFatal();
      player?.configure(...next);
    },
    push: (data, key) => player?.push(data, key),
    picture: (picture, width, height) => canvas && paint(canvas, picture, width, height),
    backlog: () => player?.backlog ?? 0,
    reset: () => player?.drop(),
    close: () => player?.close(),
  };
}
