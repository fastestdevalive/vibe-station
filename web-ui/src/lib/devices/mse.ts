/*
 * Ported from zoes-device (server/web/mse.js).
 * MIT License, Copyright (c) 2026 mingo023.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
 * permit persons to whom the Software is furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
 * Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
 * WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS
 * OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
 * OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
/**
 * Plays the stream through Media Source Extensions where WebCodecs is missing (it needs a secure context, so plain
 * http over the network has none). Each frame becomes one fragmented-MP4 fragment.
 */

const TIMESCALE = 60000;
const FRAME = 1000; // a 60 fps timeline; arrival gaps just stall the player until the next frame

type Bytes = Uint8Array<ArrayBuffer>;

function join(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function box(type: string, ...parts: Uint8Array[]): Bytes {
  const out = join(new Uint8Array(8), ...parts);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  return out;
}

/** `[value, size in bytes]` pairs, big-endian. */
function w(...words: Array<[number, 1 | 2 | 3 | 4 | 8]>): Bytes {
  const out = new Uint8Array(words.reduce((n, [, s]) => n + s, 0));
  const dv = new DataView(out.buffer);
  let at = 0;
  for (const [v, s] of words) {
    if (s === 1) dv.setUint8(at, v);
    else if (s === 2) dv.setUint16(at, v);
    else if (s === 3) {
      dv.setUint8(at, v >>> 16);
      dv.setUint16(at + 1, v & 0xffff);
    } else if (s === 4) dv.setUint32(at, v);
    else {
      dv.setUint32(at, Math.floor(v / 2 ** 32));
      dv.setUint32(at + 4, v >>> 0);
    }
    at += s;
  }
  return out;
}

const text = (s: string) => new TextEncoder().encode(s);
const full = (version: number, flags: number) => w([version, 1], [flags, 3]);
const zeros = (n: number) => new Uint8Array(n);
const matrix = () => w([0x10000, 4], [0, 4], [0, 4], [0, 4], [0x10000, 4], [0, 4], [0, 4], [0, 4], [0x40000000, 4]);

export function initSegment(avcC: Uint8Array, width: number, height: number): Bytes {
  const ftyp = box("ftyp", text("isom"), w([0x200, 4]), text("isomiso6avc1mp41"));
  const mvhd = box("mvhd", full(0, 0), w([0, 4], [0, 4], [TIMESCALE, 4], [0, 4], [0x10000, 4], [0x100, 2]), zeros(10), matrix(), zeros(24), w([2, 4]));
  const tkhd = box("tkhd", full(0, 3), w([0, 4], [0, 4], [1, 4], [0, 4], [0, 4]), zeros(8), w([0, 2], [0, 2], [0, 2], [0, 2]), matrix(), w([width * 65536, 4], [height * 65536, 4]));
  const mdhd = box("mdhd", full(0, 0), w([0, 4], [0, 4], [TIMESCALE, 4], [0, 4], [0x55c4, 2], [0, 2]));
  const hdlr = box("hdlr", full(0, 0), w([0, 4]), text("vide"), zeros(12), text("Video\0"));
  const avc1 = box("avc1", zeros(6), w([1, 2]), zeros(16), w([width, 2], [height, 2], [0x480000, 4], [0x480000, 4], [0, 4], [1, 2]), zeros(32), w([0x18, 2], [0xffff, 2]), box("avcC", avcC));
  const stbl = box(
    "stbl",
    box("stsd", full(0, 0), w([1, 4]), avc1),
    box("stts", full(0, 0), w([0, 4])),
    box("stsc", full(0, 0), w([0, 4])),
    box("stsz", full(0, 0), w([0, 4], [0, 4])),
    box("stco", full(0, 0), w([0, 4])),
  );
  const dinf = box("dinf", box("dref", full(0, 0), w([1, 4]), box("url ", full(0, 1))));
  const minf = box("minf", box("vmhd", full(0, 1), zeros(8)), dinf, stbl);
  const trex = box("trex", full(0, 0), w([1, 4], [1, 4], [0, 4], [0, 4], [0, 4]));
  const moov = box("moov", mvhd, box("trak", tkhd, box("mdia", mdhd, hdlr, minf)), box("mvex", trex));
  return join(ftyp, moov);
}

export function fragment(seq: number, time: number, data: Uint8Array, key: boolean): Bytes {
  const trun = (offset: number) =>
    box("trun", full(0, 0x701), w([1, 4], [offset, 4], [FRAME, 4], [data.length, 4], [key ? 0x02000000 : 0x01010000, 4]));
  const traf = (offset: number) =>
    box("traf", box("tfhd", full(0, 0x20000), w([1, 4])), box("tfdt", full(1, 0), w([time, 8])), trun(offset));
  const mfhd = () => box("mfhd", full(0, 0), w([seq, 4]));
  const moofLength = box("moof", mfhd(), traf(0)).length;
  return join(box("moof", mfhd(), traf(moofLength + 8)), box("mdat", data));
}

type Item = { init: Bytes; type: string } | { data: Uint8Array; key: boolean };

type MediaSourceCtor = typeof MediaSource;
const mediaSource = (): MediaSourceCtor | undefined =>
  (globalThis as { ManagedMediaSource?: MediaSourceCtor }).ManagedMediaSource ?? globalThis.MediaSource;

/** Feeds a `<video>` one frame at a time and keeps it at the live edge. */
export class MsePlayer {
  static supported(): boolean {
    return !!mediaSource();
  }

  private queue: Item[] = [];
  private buffer: SourceBuffer | null = null;
  private source: MediaSource;
  private url: string;
  private seq = 0;
  private time = 0;
  private type = "";
  private closed = false;

  constructor(
    private video: HTMLVideoElement,
    private onError: () => void,
  ) {
    const Source = mediaSource()!;
    this.source = new Source();
    video.disableRemotePlayback = true;
    video.muted = true;
    video.playsInline = true;
    this.url = URL.createObjectURL(this.source);
    video.src = this.url;
    this.source.addEventListener("sourceopen", () => this.pump(), { once: true });
  }

  get backlog(): number {
    return this.queue.length;
  }

  configure(codec: string, avcC: Uint8Array, width: number, height: number): void {
    this.queue.push({ init: initSegment(avcC, width, height), type: `video/mp4; codecs="${codec}"` });
    this.pump();
  }

  push(data: Uint8Array, key: boolean): void {
    // Copied: the frame is appended later.
    this.queue.push({ data: data.slice(), key });
    this.pump();
  }

  /** Forgets queued frames, so the next key frame starts clean. */
  drop(): void {
    this.queue = this.queue.filter((item) => "init" in item);
  }

  close(): void {
    this.closed = true;
    this.queue = [];
    this.buffer = null;
    URL.revokeObjectURL(this.url);
    this.video.removeAttribute("src");
  }

  private pump(): void {
    const video = this.video;
    if (this.closed || this.source.readyState !== "open" || this.buffer?.updating) return;
    const head = this.queue[0];
    try {
      if (!this.buffer) {
        if (!head) return;
        if (!("init" in head)) return void this.queue.shift();
        this.buffer = this.source.addSourceBuffer(head.type);
        this.buffer.mode = "segments";
        this.buffer.addEventListener("updateend", () => this.pump());
        // A decode failure arrives as an event, not as a throw from appendBuffer.
        this.buffer.addEventListener("error", () => this.fail());
        this.type = head.type;
      }
      const buffered = video.buffered;
      if (buffered.length) {
        // Buffered video is latency: a small lead is played off faster, a long one is skipped.
        const lead = buffered.end(buffered.length - 1) - video.currentTime;
        if (lead > 0.5) video.currentTime = buffered.end(buffered.length - 1) - 0.03;
        else video.playbackRate = lead > 0.1 ? 1.5 : lead > 0.05 ? 1.1 : 1;
        if (video.currentTime - buffered.start(0) > 10) return this.buffer.remove(0, video.currentTime - 5);
        if (video.paused) void video.play()?.catch(() => {});
      }
      // Checked after the catch-up above: the last append of a still screen must still be played.
      if (!head) return;
      this.queue.shift();
      if ("init" in head) {
        if (head.type !== this.type) this.buffer.changeType?.(head.type);
        this.type = head.type;
        this.buffer.appendBuffer(head.init);
      } else {
        // Times are given out on append, so a dropped frame leaves no gap to stall on.
        this.buffer.appendBuffer(fragment(++this.seq, this.time, head.data, head.key));
        this.time += FRAME;
      }
    } catch {
      this.fail();
    }
  }

  private fail(): void {
    if (this.closed) return;
    this.queue = [];
    this.onError();
  }
}
