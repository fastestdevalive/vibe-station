import * as ort from 'onnxruntime-web';
import { VAD_FILE } from './moonshineManifest';
import { verifiedModel } from './modelCache';

let session: ort.InferenceSession | undefined;
let state = new Float32Array(2 * 128);
let context = new Float32Array(64);
self.onmessage = async ({ data }: MessageEvent<{ id: number; type: string; samples?: Float32Array }>) => {
  try {
    if (data.type === 'load') {
      const model = await verifiedModel(VAD_FILE.name, VAD_FILE.url, VAD_FILE.size, VAD_FILE.sha256);
      const copy = new Uint8Array(model.byteLength);
      copy.set(model);
      session = await ort.InferenceSession.create(copy.buffer, { executionProviders: ['wasm'] });
    } else if (data.type === 'process') {
      if (!session) throw new Error('Gate is not loaded');
      if (data.samples?.length !== 512) throw new Error('Expected exactly 512 samples at 16 kHz');
      const input = new Float32Array(576); input.set(context); input.set(data.samples, 64);
      const out = await session.run({ input: new ort.Tensor('float32', input, [1, 576]), state: new ort.Tensor('float32', state, [2, 1, 128]), sr: new ort.Tensor('int64', BigInt64Array.of(16000n), []) });
      const stateOut = out.stateN;
      const output = out.output;
      if (!stateOut || !output) throw new Error('VAD returned no output');
      state = new Float32Array(stateOut.data as Float32Array);
      context = input.slice(-64);
      self.postMessage({ id: data.id, value: { speechProbability: Number(output.data[0]) } }); return;
    } else if (data.type === 'reset') { state = new Float32Array(256); context = new Float32Array(64); }
    else throw new Error('Unknown request');
    self.postMessage({ id: data.id });
  } catch (error) { self.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) }); }
};
