/**
 * Pure Moonshine decode helpers (no ORT import, so vitest can cover them).
 * Ports: sherpa-onnx offline-moonshine greedy decode + token join,
 * and rust/vst-voice/src/onnx.rs chunking/punctuation rules.
 */

export const SAMPLE_RATE = 16000;
const MIN_SPLIT_SAMPLES = 5 * SAMPLE_RATE;
const MAX_CHUNK_SAMPLES = 8 * SAMPLE_RATE;
const PAUSE_WINDOW = 512;
// Sum-of-squares threshold for a 32 ms window at -40 dBFS RMS (onnx.rs).
const QUIET_WINDOW_ENERGY = 0.0512;

/** Parse tokens.txt lines (`token\tid`) into an id → token map. */
export function parseTokens(text: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const tab = line.lastIndexOf("\t");
    if (tab <= 0) continue;
    const id = Number(line.slice(tab + 1));
    if (Number.isInteger(id) && id >= 0) map.set(id, line.slice(0, tab));
  }
  return map;
}

/** Join decoder ids back to text (sherpa-onnx test.py: join, ▁ → space, strip). */
export function decodeTokens(ids: number[], id2token: Map<number, string>): string {
  const words = ids.map((id) => id2token.get(id) ?? "");
  return words.join("").replaceAll("▁", " ").replace(/\s+/g, " ").trim();
}

/**
 * Moonshine returns unpunctuated text. Only mark an apparently complete,
 * multi-word English utterance (mirrors rust/vst-voice finish_punctuation).
 */
export function finishPunctuation(text: string): string {
  const trimmed = text.trim();
  if (
    trimmed.split(/\s+/).filter(Boolean).length >= 4 &&
    /[A-Za-z]$/.test(trimmed) &&
    !/[.?!\n]/.test(trimmed)
  ) {
    return `${trimmed}.`;
  }
  return text;
}

/**
 * Split long audio into <=8 s chunks, moving the forced split to the
 * quietest 32 ms window after 5 s when one exists (mirrors onnx.rs speech_chunks).
 * Without VAD this only bounds a single call's decoder length; no samples drop.
 */
export function speechChunks(samples: Float32Array | readonly number[]): number[][] {
  const data = samples instanceof Float32Array ? samples : Float32Array.from(samples);
  const chunks: number[][] = [];
  let offset = 0;
  while (offset < data.length) {
    const remaining = data.length - offset;
    let cut = Math.min(remaining, MAX_CHUNK_SAMPLES);
    if (remaining > MAX_CHUNK_SAMPLES) {
      let quietest = QUIET_WINDOW_ENERGY;
      for (let i = 0; i < MAX_CHUNK_SAMPLES - MIN_SPLIT_SAMPLES; i += PAUSE_WINDOW) {
        let power = 0;
        for (let j = 0; j < PAUSE_WINDOW; j++) {
          const sample = data[offset + MIN_SPLIT_SAMPLES + i + j] ?? 0;
          power += sample * sample;
        }
        if (power <= quietest) {
          quietest = power;
          cut = MIN_SPLIT_SAMPLES + i + PAUSE_WINDOW / 2;
        }
      }
    }
    chunks.push(Array.from(data.subarray(offset, offset + cut)));
    offset += cut;
  }
  return chunks;
}
