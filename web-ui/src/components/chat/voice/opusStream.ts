import { baseUrl } from "@/api/client";
import { pcm16le } from "./pcm";

type Encoded = { byteLength: number; copyTo(destination: Uint8Array): void };
type Encoder = { readonly encodeQueueSize: number; configure(config: object): void; encode(data: AudioFrame): void; flush(): Promise<void>; close(): void };
type AudioFrame = { close(): void };
type CodecGlobals = {
  AudioEncoder?: { new(init: { output(chunk: Encoded): void; error(error: Error): void }): Encoder; isConfigSupported(config: object): Promise<{ supported?: boolean }> };
  AudioData?: new(init: object) => AudioFrame;
};

/** A bounded optional transport. Any failure leaves the caller's PCM recording available. */
export async function openOpusStream(signal: AbortSignal, onPartial?: (text: string) => void): Promise<OpusStream | null> {
  const { AudioEncoder: Encoder, AudioData } = globalThis as unknown as CodecGlobals;
  if (!Encoder || !AudioData || typeof WebSocket === "undefined") return null;
  const config = { codec: "opus", sampleRate: 16000, numberOfChannels: 1, bitrate: 24000, opus: { frameDuration: 20000 } };
  try {
    if (!(await Encoder.isConfigSupported(config)).supported || signal.aborted) return null;
    const url = new URL(`${baseUrl()}/voice/stream`, window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url.href);
    return await new Promise<OpusStream | null>((resolve) => {
      let settled = false;
      const timeout = setTimeout(() => finish(null), 3000);
      const abort = () => finish(null);
      function finish(value: OpusStream | null) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        if (!value) socket.close();
        resolve(value);
      }
      signal.addEventListener("abort", abort, { once: true });
      socket.onerror = () => finish(null);
      socket.onclose = () => finish(null);
      socket.onmessage = (event) => {
        try {
          const msg: unknown = JSON.parse(event.data as string);
          if (msg && typeof msg === "object" && "type" in msg && msg.type === "ready") {
            try { finish(new OpusStream(socket, Encoder, AudioData, config, onPartial)); }
            catch { finish(null); }
          }
        } catch { finish(null); }
      };
    });
  } catch { return null; }
}

export class OpusStream {
  private encoder: Encoder;
  metadata: { modelId: string; confidence: number | null } | null = null;
  private pending: number[] = [];
  private timestamp = 0;
  private sampleRate = 16000;
  private failed = false;
  private response: Promise<string>;
  private finishTimer: ReturnType<typeof setTimeout> | null = null;
  private rejectResponse!: (error: Error) => void;
  constructor(private socket: WebSocket, Encoder: NonNullable<CodecGlobals["AudioEncoder"]>, private AudioData: NonNullable<CodecGlobals["AudioData"]>, config: object, onPartial?: (text: string) => void) {
    this.response = new Promise((resolve, reject) => {
      this.rejectResponse = reject;
      socket.onmessage = (event) => {
        try {
          const msg: unknown = JSON.parse(event.data as string);
          if (!msg || typeof msg !== "object" || !("type" in msg)) return;
          if (msg.type === "partial" && "text" in msg && typeof msg.text === "string") {
            onPartial?.(msg.text);
          } else if (msg.type === "final" && "text" in msg && typeof msg.text === "string" && "is_draft" in msg && msg.is_draft === true) {
            if ("model_id" in msg && typeof msg.model_id === "string") {
              this.metadata = { modelId: msg.model_id, confidence: "confidence" in msg && typeof msg.confidence === "number" ? msg.confidence : null };
            }
            resolve(msg.text);
          }
          else if (msg.type === "error" || msg.type === "final") reject(new Error("Invalid voice stream response"));
        } catch { reject(new Error("Invalid voice stream response")); }
      };
      socket.onerror = () => reject(new Error("Voice stream failed"));
      socket.onclose = () => reject(new Error("Voice stream closed"));
    });
    // The response can fail while recording, before finish starts awaiting it.
    void this.response.catch(() => { this.failed = true; });
    this.encoder = new Encoder({ output: (chunk) => {
      try {
        if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 256 * 1024) throw new Error("Voice stream congested");
        const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes); socket.send(bytes);
      } catch { this.failed = true; }
    }, error: () => { this.failed = true; } });
    this.encoder.configure(config);
  }
  push(samples: Float32Array, sampleRate: number) {
    if (this.failed) return;
    this.sampleRate = sampleRate;
    this.pending.push(...samples);
    const frameLength = sampleRate / 50;
    if (!Number.isInteger(frameLength)) { this.failed = true; return; }
    while (this.pending.length >= frameLength) {
      const input = new Float32Array(this.pending.splice(0, frameLength));
      const pcm = pcm16le(input, sampleRate);
      const view = new DataView(pcm.buffer);
      const frame = new Float32Array(320);
      for (let i = 0; i < frame.length; i++) frame[i] = view.getInt16(i * 2, true) / 32768;
      try {
        if (this.encoder.encodeQueueSize > 256) throw new Error("Voice encoder congested");
        const data = new this.AudioData({ format: "f32", sampleRate: 16000, numberOfFrames: 320, numberOfChannels: 1, timestamp: this.timestamp, data: frame });
        try { this.encoder.encode(data); } finally { data.close(); }
      } catch { this.failed = true; return; }
      this.timestamp += 20000;
    }
  }
  async finish(): Promise<string> {
    try {
      if (this.pending.length) {
        // Pad the final packet to the protocol's fixed 20 ms duration.
        const padding = new Float32Array(this.sampleRate / 50 - this.pending.length);
        this.push(padding, this.sampleRate);
      }
      await this.encoder.flush();
      if (this.failed || this.socket.readyState !== WebSocket.OPEN || !this.timestamp) throw new Error("Voice stream failed");
      this.socket.send(JSON.stringify({ type: "finish" }));
      return await Promise.race([this.response, new Promise<never>((_, reject) => { this.finishTimer = setTimeout(() => reject(new Error("Voice stream timed out")), 40000); })]);
    } finally { this.close(); }
  }
  close() {
    if (this.finishTimer !== null) clearTimeout(this.finishTimer);
    this.finishTimer = null;
    this.rejectResponse(new Error("Voice stream closed"));
    try { this.encoder.close(); } catch { /* already closed */ }
    this.socket.close();
  }
}
