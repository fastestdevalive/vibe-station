/** Convert a mono recording to the service's 16 kHz signed PCM16LE format. */
export function pcm16le(samples: Float32Array, sampleRate: number): Uint8Array {
  const length = Math.floor(samples.length * 16000 / sampleRate);
  const bytes = new Uint8Array(length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < length; i++) {
    // Average each source interval to limit aliasing while downsampling.
    const start = Math.floor(i * sampleRate / 16000);
    const end = Math.max(start + 1, Math.floor((i + 1) * sampleRate / 16000));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[Math.min(j, samples.length - 1)] ?? 0;
    const sample = Math.max(-1, Math.min(1, sum / (end - start)));
    view.setInt16(i * 2, sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767), true);
  }
  return bytes;
}
