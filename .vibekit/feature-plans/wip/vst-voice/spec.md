# VST Voice interface specification

## Browser and sidecar, v1

- The browser calls the daemon under `/api/voice`; the daemon forwards HTTP and WebSocket requests to the configured loopback sidecar under `/voice`.
- Moonshine Tiny v1 INT8 is approved for interim composer testing. Its HTTP path returns the final draft after recording stops.

| Endpoint | Contract |
|---|---|
| GET /voice/health | JSON with `ok` and `models_loaded` booleans and opaque `manifest_id` string. Both booleans must be true before recording. |
| POST /voice/transcribe | JSON `{audio_b64: string}` containing mono signed PCM16LE at 16 kHz, without a WAV header. Returns `{text: string, confidence: number or null, model_id: string, is_draft: true}`. |
| GET /voice/stream | Optional WebSocket. Server sends `{"type":"ready"}`. Client sends raw mono Opus packets, each 20 ms, then `{"type":"finish"}`. Server replies with a single draft result tagged `"type":"final"` or an error tagged `"type":"error"` with a `code`. |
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
## Feature-set review

- The daemon relays Opus over the same authenticated and origin-checked API as HTTP. The sidecar accepts up to 60 seconds per socket and runs VAD before producing the final draft. The browser retains bounded PCM for fallback if the stream fails.
- The development Moonshine path does not surface confidence. Keep the score nullable until the production backend can supply one. A conservative terminal period can be added to unpunctuated longer utterances.
- The upstream Moonshine Streaming runtime expects ORT assets. The pinned sherpa-onnx binding exposes Moonshine through its offline recognizer. Production ONNX streaming and project keyterms require a compatible export and runtime.
- The standalone browser path still needs model inference and mobile memory validation. Chromium passed a basic WASM/OPFS capability probe.
- The Moonshine v1 Base INT8 and Parakeet TDT 0.6B v2 INT8 desktop manifests select one offline recognizer at sidecar startup. Parakeet uses the existing Sherpa runtime, Silero gate and draft response. Its pinned upstream export predates the later republication with different model hashes.
- Tailscale Serve setup is documented in the sidecar README. Physical browser, direct/relay and interruption tests remain open.

## Development validation

| Check | Result |
|---|---|
| Tiny first-run download | Initialized from an empty cache with the Tiny and Piper development manifests. |
| Cached inference without outbound connections | Linux sidecar started with outbound `connect` blocked. Speech and long dictation returned draft transcripts, one second of silence returned empty text, and Piper returned WAV. |
| Tiny end-of-utterance smoke | The 6.6-second and 16.7-second Opus fixtures took 1.68 and 2.62 seconds after Finish on this run. The latter missed the 800 ms target. |
| Desktop swap | Moonshine Base INT8 loaded via its pinned manifest and transcribed the same two Opus fixtures. With outbound connections blocked, it returned speech in 0.68 and 1.85 seconds after Finish and empty text for silence. |
| Browser recovery | Chromium sent real WebCodecs Opus frames to a fixture socket. A socket drop during recording used the buffered PCM upload and inserted one editable draft. |
| Development download sizes | Tiny STT and VAD 126.3 MB, Base STT and VAD 289.2 MB, optional Piper 69.5 MB. No production pack size is claimed. |

### Desktop model swap verification

The Linux ARM64 sidecar initialized Parakeet TDT 0.6B v2 INT8 from an
empty cache and transcribed the pinned upstream sample. The pack requires
663.5 MB for STT and VAD. The comparison below used the same local HTTP
fixtures for each model, with the three-word command synthesized by Piper.
Each cell reports word edits and request duration from one run. These
measurements do not establish production latency or accuracy.

| Fixture | Tiny v1 INT8 | Base v1 INT8 | Parakeet TDT v2 INT8 |
|---|---:|---:|---:|
| Silence | empty | empty | empty |
| Three-word command | 0 edits, 69 ms | 0 edits, 121 ms | 1 edit, 186 ms |
| 18-word speech | 0 edits, 353 ms | 1 edit, 569 ms | 0 edits, 824 ms |
| 48-word, 16.7-second dictation | 3 edits, 872 ms | 2 edits, 1,515 ms | 3 edits, 2,328 ms |

These fixtures support offering Parakeet as an opt-in model. The observed
Parakeet command and dictation latencies exceeded the 150 ms and 800 ms
targets, and the sample set does not establish an accuracy improvement.

Cached Parakeet also transcribed speech and long dictation over Opus with
outbound connections blocked. After Finish, those fixtures took 851 ms and
2,212 ms. Silence returned an empty draft in 11 ms. The long transcript
preserved the final phrase and contained a misplaced period. Piper served WAV
in the same offline run.
