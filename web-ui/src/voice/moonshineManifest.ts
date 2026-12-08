/**
 * Pinned Moonshine v1 Tiny English INT8 pack, mirroring rust/vst-voice/data/models.toml
 * (manifest_id `sherpa-moonshine-v1-tiny-en-int8-dev`). Every file is SHA-256/size
 * verified by modelCache.verifiedModel before inference; never edit one field
 * without the other (the Rust loader would then disagree).
 */
export interface MoonshineFile {
  name: string;
  url: string;
  size: number;
  sha256: string;
}

const base = "https://huggingface.co/csukuangfj/sherpa-onnx-moonshine-tiny-en-int8/resolve/bf2b762c076d8ea61e2af0b3851c9564fb77552e/";

export const MOONSHINE_FILES: MoonshineFile[] = [
  {
    name: "preprocessor.onnx",
    url: base + "preprocess.onnx",
    size: 6800738,
    sha256: "f33addce61a143460fe753b5ee5b7db255e5140b5b779c065b94f6c83ff0bf4e",
  },
  {
    name: "encoder.onnx",
    url: base + "encode.int8.onnx",
    size: 18249187,
    sha256: "8774dfba578de027ec6595c2c654a0836434489bc963a0db124a7f181f571acb",
  },
  {
    name: "cached_decoder.onnx",
    url: base + "cached_decode.int8.onnx",
    size: 45264830,
    sha256: "2aff28bba6a03d8dcf5c9feac45462629bae37317442299f28115ad09da773f6",
  },
  {
    name: "uncached_decoder.onnx",
    url: base + "uncached_decode.int8.onnx",
    size: 53216096,
    sha256: "216737000dd5881a17aa043f6bbd286add33e4c3b0ae257153e2ec15438bdc41",
  },
  {
    name: "tokens.txt",
    url: base + "tokens.txt",
    size: 436688,
    sha256: "1165c2aeb9f72f457a83be2d459a09054f27490acd9b41bd43794dfd25e296ea",
  },
];

export const MOONSHINE_MODEL_ID = "moonshine-v1-tiny-en-int8";

/** Silero VAD v5 pin from the same models.toml; the gate's single source. */
export const VAD_FILE: MoonshineFile = {
  name: "vad.onnx",
  url: "https://raw.githubusercontent.com/snakers4/silero-vad/v5.0/files/silero_vad.onnx",
  size: 2313101,
  sha256: "6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396",
};

export function moonshineFile(name: string): MoonshineFile {
  const file = MOONSHINE_FILES.find((entry) => entry.name === name);
  if (!file) throw new Error(`Unknown Moonshine file: ${name}`);
  return file;
}
