import * as ort from "onnxruntime-web";
import { moonshineFile } from "./moonshineManifest";
import { decodeTokens, finishPunctuation, parseTokens, speechChunks } from "./moonshineDecode";
import { verifiedModel } from "./modelCache";

interface Models {
  preprocessor: ort.InferenceSession;
  encoder: ort.InferenceSession;
  cached: ort.InferenceSession;
  uncached: ort.InferenceSession;
  id2token: Map<number, string>;
}

let models: Models | undefined;
let busy = false;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function inputName(session: ort.InferenceSession, index: number): string {
  const name = session.inputNames[index];
  if (!name) throw new Error(`Missing model input ${index}`);
  return name;
}

function outputName(session: ort.InferenceSession, index: number): string {
  const name = session.outputNames[index];
  if (!name) throw new Error(`Missing model output ${index}`);
  return name;
}

async function loadModels(): Promise<Models> {
  const load = async (name: string) => {
    const file = moonshineFile(name);
    return verifiedModel(file.name, file.url, file.size, file.sha256);
  };
  const [pre, enc, cachedBytes, uncachedBytes, tokensBytes] = await Promise.all([
    load("preprocessor.onnx"),
    load("encoder.onnx"),
    load("cached_decoder.onnx"),
    load("uncached_decoder.onnx"),
    load("tokens.txt"),
  ]);
  const options = { executionProviders: ["wasm"] } as const;
  const [preprocessor, encoder, cached, uncached] = await Promise.all([
    ort.InferenceSession.create(toArrayBuffer(pre), options),
    ort.InferenceSession.create(toArrayBuffer(enc), options),
    ort.InferenceSession.create(toArrayBuffer(cachedBytes), options),
    ort.InferenceSession.create(toArrayBuffer(uncachedBytes), options),
  ]);
  const id2token = parseTokens(new TextDecoder().decode(toArrayBuffer(tokensBytes)));
  return { preprocessor, encoder, cached, uncached, id2token };
}

async function transcribeChunk(models: Models, samples: Float32Array): Promise<string> {
  const featuresOut = await models.preprocessor.run({
    [inputName(models.preprocessor, 0)]: new ort.Tensor("float32", samples, [1, samples.length]),
  } as Record<string, ort.Tensor>);
  const features = featuresOut[outputName(models.preprocessor, 0)];
  if (!features) throw new Error("Preprocessor returned no output");
  const dims = features.dims ?? [];
  const width = dims.length >= 3 ? (dims[1] ?? samples.length) : samples.length;

  const encoderOut = await models.encoder.run({
    [inputName(models.encoder, 0)]: features,
    [inputName(models.encoder, 1)]: new ort.Tensor("int32", Int32Array.of(width), [1]),
  } as Record<string, ort.Tensor>);
  const encoderResult = encoderOut[outputName(models.encoder, 0)];
  if (!encoderResult) throw new Error("Encoder returned no output");

  const int32Tensor = (value: number, shape: number[]) =>
    new ort.Tensor("int32", Int32Array.of(value), shape);

  const uncachedInputs: Record<string, ort.Tensor> = {
    [inputName(models.uncached, 0)]: int32Tensor(1, [1, 1]),
    [inputName(models.uncached, 1)]: encoderResult,
    [inputName(models.uncached, 2)]: int32Tensor(1, [1]),
  };
  const uncachedOut = await models.uncached.run(uncachedInputs);
  const logits = uncachedOut[outputName(models.uncached, 0)];
  if (!logits) throw new Error("Uncached decoder returned no logits");
  let states = models.uncached.outputNames.slice(1).map((name) => uncachedOut[name]).filter((v): v is ort.Tensor => v !== undefined);

  const maxLen = Math.floor((samples.length / 16000) * 6);
  const tokens: number[] = [];
  const best = logits.data as ArrayLike<number>;
  let current = argmax(best);
  for (let i = 0; i < maxLen; i++) {
    if (current === 2) return decodeTokens(tokens, models.id2token);
    tokens.push(current);
    if (!states.length) break;
    const cachedInputs: Record<string, ort.Tensor> = {
      [inputName(models.cached, 0)]: int32Tensor(current, [1, 1]),
      [inputName(models.cached, 1)]: encoderResult,
      [inputName(models.cached, 2)]: int32Tensor(tokens.length + 1, [1]),
    };
    states.forEach((state, index) => {
      const name = models.cached.inputNames[3 + index];
      if (name) cachedInputs[name] = state;
    });
    const cachedOut = await models.cached.run(cachedInputs);
    const nextLogits = cachedOut[outputName(models.cached, 0)];
    if (!nextLogits) break;
    current = argmax(nextLogits.data as ArrayLike<number>);
    states = models.cached.outputNames.slice(1).map((name) => cachedOut[name]).filter((v): v is ort.Tensor => v !== undefined);
  }
  return decodeTokens(tokens, models.id2token);
}

function argmax(values: ArrayLike<number>): number {
  let bestIndex = 0;
  let bestValue = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const value = values[i] ?? -Infinity;
    if (value > bestValue) {
      bestValue = value;
      bestIndex = i;
    }
  }
  return bestIndex;
}

self.onmessage = async ({ data }: MessageEvent<{ id: number; type: string; samples?: Float32Array }>) => {
  try {
    if (data.type === "load") {
      models = await loadModels();
    } else if (data.type === "transcribe") {
      if (!models) throw new Error("Transcriber is not loaded");
      if (busy) throw new Error("Voice engine busy");
      if (!data.samples || data.samples.length < 1600) throw new Error("Expected at least 100 ms of 16 kHz audio");
      busy = true;
      try {
        const pieces: string[] = [];
        for (const chunk of speechChunks(data.samples)) {
          const text = await transcribeChunk(models, new Float32Array(chunk));
          if (text.trim()) pieces.push(text);
        }
        self.postMessage({ id: data.id, value: { text: finishPunctuation(pieces.join(" ")) } });
        return;
      } finally {
        busy = false;
      }
    } else {
      throw new Error("Unknown request");
    }
    self.postMessage({ id: data.id });
  } catch (error) {
    self.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
  }
};
