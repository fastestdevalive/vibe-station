# VST Voice interface specification

## Browser and sidecar, v1

- The browser calls the daemon under `/api/voice`; the daemon forwards the three HTTP operations below to the configured loopback sidecar under `/voice`.
- Moonshine Tiny v1 INT8 is approved for interim composer testing. Its HTTP path returns the final draft after recording stops.

| Endpoint | Contract |
|---|---|
| GET /voice/health | JSON with `ok` and `models_loaded` booleans and opaque `manifest_id` string. Both booleans must be true before recording. |
| POST /voice/transcribe | JSON `{audio_b64: string}` containing mono signed PCM16LE at 16 kHz, without a WAV header. Returns `{text: string, confidence: number or null, model_id: string, is_draft: true}`. |
| GET /voice/stream | WebSocket binary Opus frames in, JSON partial, final and error events out. Reserved until supported. |
| POST /voice/speak | JSON `{text: string}` up to 512 UTF-8 bytes and an `audio/wav` response for short status phrases. |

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
- The opt-in Piper development pack uses sherpa-onnx’s English lexicon frontend and downloads a 63 MB ONNX model plus a 6.3 MB lexicon. Recompute the base-pack budget before choosing the production voice.

- The pause-aware backend kept empty silence and returned 47 words from the 16.7-second sample in 847 ms on one repeat. This is a smoke measurement.
- The workspace suite stopped at vst-diff::tests::one_megabyte_file_still_trims. The same test failed from the PR base, 83ae60c8, and the focused voice tests passed.


## Phase 2 comparison

- Loopback HTTP on the development Linux host, with verified cached weights and downloads disabled.
- The command fixture was generated with Piper. The speech samples were human recordings from the Moonshine publisher.
- Word edits are insertions, deletions and substitutions after case and punctuation normalization.

| Fixture | Moonshine Tiny v1 | Zipformer INT8 |
|---|---|---|
| 10 seconds of silence | Empty, 114 ms | Empty, 110 ms |
| Three-word synthetic command | 0 edits, 70 ms | 3 edits, 170 ms |
| 18-word recording | 0 edits, 349 ms | 1 edit, 733 ms |
| 48-word, 16.7-second recording | 3 edits, 900 ms | 2 edits, 2.14 s |
| Piper short status WAV | 230 ms | 188 ms |

- A second Tiny v1 run took 64 ms and substituted “filling” for “failing” on a newly synthesized command. The long recording took 886 ms with 3 edits and preserved its final words.
- Keep Moonshine Tiny v1 available for development. Zipformer work is deferred. The production streaming ONNX export, project hotwords and browser streaming remain open.


## Phase 3 interim verification

- The daemon forwards the three HTTP endpoints only when `VST_VOICE_PORT` is set. It uses a literal loopback destination, bounded bodies and timeouts, and rejects redirects and unexpected content types.
- Tests verify cookie authentication and CSRF on the daemon API, and response validation against a loopback mock sidecar.
- Chromium used a fake microphone and a fixture transcript to verify the composer’s PCM upload, keyboard shortcut, editable draft and manual send.
- Physical phone browsers, streaming Opus, standalone inference and production hotwords remain pending.
