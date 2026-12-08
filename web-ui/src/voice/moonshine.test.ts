import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeTokens,
  finishPunctuation,
  parseTokens,
  speechChunks,
} from "./moonshineDecode";
import { MOONSHINE_FILES, moonshineFile, VAD_FILE } from "./moonshineManifest";

describe("moonshineDecode", () => {
  it("parses tokens.txt lines into an id map", () => {
    const map = parseTokens("<unk>\t0\n<s>\t1\n</s>\t2\nhello\t3\n");
    expect(map.get(0)).toBe("<unk>");
    expect(map.get(1)).toBe("<s>");
    expect(map.get(2)).toBe("</s>");
    expect(map.get(3)).toBe("hello");
    expect(map.size).toBe(4);
  });

  it("joins tokens and converts the word separator", () => {
    const map = parseTokens("▁hello\t3\n▁world\t4\n");
    // sherpa-onnx test.py: join then replace ▁ with space.
    expect(decodeTokens([3, 4], map)).toBe("hello world");
  });

  it("punctuates only long unpunctuated utterances", () => {
    expect(finishPunctuation("this is a longer sentence")).toBe("this is a longer sentence.");
    for (const text of ["open the file", "is this a question?", "already done. next sentence", ""]) {
      expect(finishPunctuation(text)).toBe(text);
    }
  });

  it("chunks long audio without dropping samples", () => {
    const samples = new Float32Array(8 * 16000 + 23).fill(0.5);
    const parts = speechChunks(samples);
    expect(parts.map((p) => p.length)).toEqual([128000, 23]);
    expect(parts.flat()).toEqual(Array.from(samples));
  });

  it("keeps short audio in one chunk", () => {
    const samples = new Float32Array(16000).fill(0.1);
    expect(speechChunks(samples).map((p) => p.length)).toEqual([16000]);
  });
});

describe("moonshineManifest", () => {
  it("pins five verified files matching models.toml roles", () => {
    expect(MOONSHINE_FILES.map((f) => f.name)).toEqual([
      "preprocessor.onnx",
      "encoder.onnx",
      "cached_decoder.onnx",
      "uncached_decoder.onnx",
      "tokens.txt",
    ]);
    for (const file of MOONSHINE_FILES) {
      expect(file.url.startsWith("https://huggingface.co/")).toBe(true);
      expect(file.size).toBeGreaterThan(0);
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(moonshineFile("encoder.onnx").sha256).toBe(
      "8774dfba578de027ec6595c2c654a0836434489bc963a0db124a7f181f571acb",
    );
    expect(() => moonshineFile("nope.onnx")).toThrow();
  });

  it("pins the Silero VAD file from the same manifest", () => {
    expect(VAD_FILE.name).toBe("vad.onnx");
    expect(VAD_FILE.sha256).toBe("6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396");
    expect(VAD_FILE.size).toBe(2313101);
  });
});

describe("moonshine manifest parity with models.toml (Rank 7)", () => {
  // Rust is the source of truth; the browser pins must match it field-for-field.
  const toml = readFileSync(
    join(process.cwd(), "..", "rust", "vst-voice", "data", "models.toml"),
    "utf8",
  );
  const tomlFiles = new Map(
    [...toml.matchAll(/\[\[files\]\]\s*\nname = "([^"]+)"\s*\nurl = "([^"]+)"\s*\nsha256 = "([^"]+)"\s*\nlength = (\d+)/g)].map(
      (match) => [
        match[1],
        { url: match[2], sha256: match[3], size: Number(match[4]) },
      ],
    ) as [string, { url: string; sha256: string; size: number }][] as Iterable<
      [string, { url: string; sha256: string; size: number }]
    >,
  );

  it("matches every MOONSHINE_FILES pin against models.toml", () => {
    for (const file of MOONSHINE_FILES) {
      expect(tomlFiles.get(file.name)).toEqual({
        url: file.url,
        sha256: file.sha256,
        size: file.size,
      });
    }
  });

  it("matches the VAD pin against models.toml", () => {
    expect(tomlFiles.get(VAD_FILE.name)).toEqual({
      url: VAD_FILE.url,
      sha256: VAD_FILE.sha256,
      size: VAD_FILE.size,
    });
  });

  it("covers every models.toml file with no extras", () => {
    const manifestNames = [...MOONSHINE_FILES.map((file) => file.name), VAD_FILE.name].sort();
    expect([...tomlFiles.keys()].sort()).toEqual(manifestNames);
  });
});
