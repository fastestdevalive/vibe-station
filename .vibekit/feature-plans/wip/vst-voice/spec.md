# VST Voice interface specification

## Browser and sidecar, v1

| Endpoint | Contract |
|---|---|
| GET /voice/health | JSON with `ok` and `models_loaded` booleans and opaque `manifest_id` string. Both booleans must be true before recording. |
| POST /voice/transcribe | JSON `{audio_b64: string}` containing mono signed PCM16LE at 16 kHz, without a WAV header. Returns `{text: string, confidence: number or null, model_id: string, is_draft: true}`. |
| GET /voice/stream | WebSocket binary Opus frames in, JSON partial, final and error events out. Reserved until supported. |
| POST /voice/speak | JSON `{text: string}` and an `audio/wav` response for bounded status phrases. |

- Clamp confidence to the range 0–1 only for models with a supported score. Report the lowest chunk score when all chunks provide one.
- Reject oversized payloads and utterances, invalid base64 and odd-length PCM. Empty transcription leaves the draft unchanged.
- Partial text stays local to the recording UI. Insert a final result exactly once into the draft scope that initiated recording.
- Use the existing draft-text API and composer sync. Manual send follows the existing composer path.
- Forward browser requests through the app's same-origin authenticated boundary to an explicitly enabled loopback sidecar.
- Keep audio out of logs. Retain audio for optional retry only in memory and clear it on scope change.

## Engine and models, v1

- Model inference and speech processing belong to the sidecar. The host app has no inference dependency.
- Use a shared pluggable engine interface for transcription, per-stream vocabulary and synthesis. Use a fixture engine in contract tests.
- The base pack targets Silero VAD v5, Moonshine v2 Tiny Streaming INT8 and Piper en_US-lessac-low.
- Manifest entries pin artifact ID, version, HTTPS URL, byte length and SHA-256. Verify before loading and atomically publish verified cache entries.
- Load only one pack by default. Larger packs use the same contract and stay opt-in.
- Thin clients download zero STT or TTS weights. The standalone worker must pass browser runtime and memory checks before enabling it.
- Treat the approximate 149 MB pack and desktop latency figures as acceptance targets until measured with verified artifacts.

## Development backend verification

- Linux loopback smoke used the pinned Moonshine v1 Tiny INT8 manifest with the model publisher's speech samples.
- Ten seconds of silence returned empty in 112 ms. The short sample returned its expected transcript in 365 ms.
- The 16.7-second sample returned 48 words in 1.65 seconds with its beginning and ending present. Accuracy parity and the 800 ms target remain open.
- Readiness and inference succeeded with model downloads routed through an unreachable proxy after the cache was populated.
- The upstream Moonshine Tiny Streaming distribution uses ORT artifacts. Preserve ONNX-only production weights while evaluating a compatible export.
- Piper synthesis still needs a compatible phonemizer with sherpa-onnx 2.0.3. The inspected upstream Lessac low ONNX artifact is about 63 MB, so recompute the base-pack budget when choosing the production voice.

- The pause-aware backend kept empty silence and returned 47 words from the 16.7-second sample in 847 ms on one repeat. This is a smoke measurement.
- The workspace suite stopped at vst-diff::tests::one_megabyte_file_still_trims. The same test failed from the PR base, 83ae60c8, and the focused voice tests passed.
