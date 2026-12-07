---
feature: vst-voice
status: wip
---

<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY
2. REQUIREMENTS: One crisp line each
3. CHECKLIST: Mark items [x] as you complete them
4. READING TIME: Optimize for fast human scanning
-->

# Plan: VST Voice

- **Branch** `feat/vst-voice` from upstream `main`
- **Status** WIP
- **Specification** [Interface contracts and verification evidence](spec.md)

## Problem & Concept

- Remote users need a hands-free way to dictate agent prompts on phones and desktops.
- Fast short commands and readable long dictation should share one local voice engine.
- The backend runs as a separate process and hands editable text to the existing composer.

## Out of Scope

- Wake words, always-on capture, diarization and multilingual recognition.
- Cloud inference, public endpoints and automatic agent sends.
- Tailscale-specific setup before Phase 4.

## Requirements

| ID | Requirement |
|---|---|
| R1 | Offer accessible push-to-talk, recording feedback and editable English transcription. |
| R2 | Use Silero VAD to discard silence and split long utterances into ordered chunks. |
| R3 | Keep inference in one opt-in Rust ONNX sidecar and distribute one default manifest. |
| R4 | Verify exact model lengths and SHA-256 before loading or caching models. |
| R5 | Support project vocabulary, short status playback and streaming partials. |
| R6 | Keep mobile thin-client mode free of STT and TTS model downloads. |
| R7 | Keep audio on user-controlled devices and support cached offline inference. |
| R8 | Target a ~149 MB base pack, <150 ms short-command STT and <800 ms long-dictation STT on the reference desktop. |

## Change Map

```text
rust/vst-voice/src/
  main.rs                       + Loopback process entry
  lib.rs                        + Voice HTTP contract
  onnx.rs                       + Native VAD and STT
  model.rs                      + Pinned manifest schema
  loader.rs                     + Verified model cache
  bin_support/models.rs         + HTTPS model transport
web-ui/src/components/chat/
  Composer.tsx                  ~ Editable voice drafts
```

| Today | After this plan |
|---|---|
| Prompts are composed with text input. | Voice adds editable text through the existing composer. |
| Agent status is visual. | Users can play short spoken status messages. |

## Research

- `rust/vst-daemon/src/draft_text/routes.rs` owns authenticated draft-text writes and revisioned sync.
- `rust/vst-voice/src/onnx.rs` uses sherpa-onnx for Moonshine and Silero without adding native dependencies to the daemon.
- Moonshine's published Tiny Streaming bundle uses ORT artifacts. [Upstream model formats](https://github.com/moonshine-ai/moonshine/blob/main/docs/models/available-models.md)
- Sherpa provides an offline Tiny v1 INT8 ONNX set for development verification. [Sherpa model documentation](https://k2-fsa.github.io/sherpa/onnx/moonshine/models.html)

## Architecture Diagram

```mermaid
flowchart LR
    Browser["Desktop or phone composer"] -->|"Authenticated same-origin voice requests"| Host["Vibe-station HTTP boundary"]
    Host -->|"Loopback voice API"| Sidecar["Rust voice sidecar"]
    Sidecar -->|"Verified pins and cache"| Models["ONNX models"]
    Sidecar -->|"Editable result"| Browser
    Browser -->|"Existing draft-text sync"| Host
```

## Design Details

### System Boundaries

| Boundary | Fields and types | Failure behavior | Owner |
|---|---|---|---|
| Browser → sidecar | PCM16LE base64 or Opus frames → draft text, nullable confidence, model ID | Preserve existing draft on error, silence or stale response | Sidecar owns inference and returns results |
| Browser → draft-text API | Scope and revisioned editable text | Use existing sync and scope handling | Draft-text service |
| Sidecar → cache | HTTPS URL, byte length, SHA-256 and model-file name | Retry incomplete downloads and reject corrupt artifacts | Sidecar cache loader |
| Sidecar → ONNX engine | Verified model paths and bounded PCM windows | Report unavailable models or bounded engine failure | Voice engine |

- [Versioned request shapes, endpoint status and readiness semantics](spec.md)
- User journey. Open composer → toggle recording → review draft → edit → send manually.
- Recovery. A denied microphone, interrupted capture or model failure leaves the existing draft available.

### Key Decisions

1. Keep audio and ONNX inference in a local sidecar. The daemon owns authentication and draft sync.
2. Keep the final composer draft editable. Partial text is recording feedback.
3. Use Moonshine Tiny v1 INT8 as the approved interim backend for Phase 3. Keep the production streaming model decision open.
4. Keep phone thin-client mode as the first browser path. Evaluate the standalone worker behind explicit opt-in.
5. Keep Tailscale Serve and relay testing in hardening.

## Risks & Open Questions

| Item | Acceptance decision |
|---|---|
| Production streaming weights | Select a verified ONNX export or approve a temporary ONNX model before setting a default. |
| Piper | Validate status vocabulary coverage and recompute the production pack size. |
| Latency and long dictation | Measure against the target on reference hardware with command and bug-report fixtures. |

## Implementation Phases

### Phase 1 — Backend foundations

- [x] **1.1** Add the loopback HTTP sidecar and injectable engine.
- [x] **1.2** Implement the manifest, pinned HTTPS download and atomic cache publication.
- [x] **1.3** Run Silero VAD and bounded Moonshine transcription with the development manifest.

**Verify Phase 1**

- [x] **1.T1** Test wire shape, readiness, payload bounds and loopback binding.
- [x] **1.T2** Test resume, cache reuse and corruption rejection.
- [x] **1.T3** Smoke real-model speech, silence and cached inference on Linux loopback.

### Phase 2 — Production inference

- [ ] **2.1** Verify and pin the production Silero, Moonshine Streaming and Piper pack.
- [x] **2.2a** Verify the development Piper Lessac Low manifest and short status synthesis.
- [x] **2.2b** Compare Moonshine Tiny v1 with an exploratory English Zipformer candidate.
- [ ] **2.2c** Verify the production native streaming model and per-stream project vocabulary.
- [x] **2.3** Prefer a quiet boundary between five and eight seconds when VAD emits a long speech segment.
- [x] **2.4a** Add conservative punctuation to long development transcripts.
- [ ] **2.4b** Validate confidence aggregation and pause-based punctuation on production fixtures.

**Verify Phase 2**

- [ ] **2.T1** Check short and long latency, dictation accuracy, accent, noise and domain terms.
- [ ] **2.T2** Check production partials, final ordering and spoken status on the reference desktop.
- [x] **2.T3** Smoke Moonshine Tiny v1 and Piper through loopback using verified cached artifacts.

### Phase 3 — Composer and phone

- The approved interim flow records and uploads a complete utterance; native streaming remains a separate acceptance item.

- [x] **3.1** Mount authenticated same-origin forwarding and reuse existing draft sync.
- [x] **3.2** Add accessible push-to-talk, recording feedback and editable draft insertion.
- [x] **3.3a** Add manual Piper status playback in Rich Chat.
- [x] **3.3b** Add optional thin-client Opus transport with one final draft and an HTTP fallback.
- [ ] **3.3c** Add client-side VAD, live partials and optional re-transcription.
- [ ] **3.4** Validate an opt-in standalone worker with the same ONNX weights and OPFS cache.

**Verify Phase 3**

- [x] **3.T1a** Verify the desktop Chromium composer with a fake microphone and a fixture transcript, and test daemon auth and CSRF.
- [ ] **3.T1b** Verify recording and playback on physical phone browsers.
- [ ] **3.T2** Measure mobile memory, prove thin-client model downloads are zero and test cached standalone inference.

### Phase 4 — Network and model swaps

- [x] **4.1** Document Tailscale Serve HTTPS for tailnet access.
- [x] **4.2a** Pin an opt-in Moonshine Base INT8 desktop manifest.
- [x] **4.2b** Add the opt-in Parakeet TDT 0.6B v2 INT8 desktop manifest and recognizer configuration.
- [ ] **4.2c** Qualify a streaming desktop swap against the same interface.

**Verify Phase 4**

- [ ] **4.T1** Verify direct and relayed voice connections and recovery from a five-second interruption.
- [x] **4.T2a** Compare Tiny, Base and Parakeet on the same local fixtures and verify cached Parakeet over Opus with outbound connections blocked.
- [ ] **4.T2b** Run the full release fixtures through the qualified alternate manifests.

### Phase 5 — Release

- [x] **5.1a** Document opt-in installation, verified downloads, model selection and offline smoke steps.
- [ ] **5.1b** Document project vocabulary and final release troubleshooting.
- [ ] **5.2** Record final model sizes, latency and device support.

**Verify Phase 5**

- [x] **5.T1a** Verify the development packs from a fresh cache and reuse the verified cache with outbound connections blocked.
- [ ] **5.T1b** Test the production install and first-run workflow on a clean supported desktop and phone.

## Files & Phase Impact

| File | Status | Phase | Contract or responsibility |
|---|---|---|---|
| `rust/Cargo.toml`, `rust/Cargo.lock` | Modified | 1.1 | Register the isolated sidecar and resolve its optional feature dependencies. |
| `rust/vst-voice/src/main.rs` | New | 1.1 | Bind the service to loopback and load an explicitly chosen manifest. |
| `rust/vst-voice/src/lib.rs` | New | 1.1 | `VoiceEngine` and bounded `/voice` routes. |
| `rust/vst-voice/src/model.rs` | New | 1.2 | Validate manifest fields and model-file pins. |
| `rust/vst-voice/src/loader.rs` | New | 1.2 | Resume and verify cache entries before publishing. |
| `rust/vst-voice/src/bin_support/models.rs` | New | 1.2 | Own HTTPS range requests and cache locking. |
| `rust/vst-voice/data/models.toml` | New | 1.3 | Pin the development-only Tiny INT8 and Silero artifacts. |
| `rust/vst-voice/src/onnx.rs` | New | 1.3, 2.2 | Own recognizer and VAD state and serialize inference. |
| `rust/vst-voice/src/tts.rs`, `rust/vst-voice/data/piper-dev.toml` | New | 2.2a | Verify and synthesize short status messages. |
| `rust/vst-daemon/src/server.rs`, `rust/vst-daemon/src/voice.rs` | Modified / New | 3.1 | Mount bounded loopback forwarding through existing auth. |
| `web-ui/src/components/chat/Composer.tsx`, `web-ui/src/components/chat/voice/` | Modified / New | 3.2, 3.3a | Mount voice controls and manage microphone, draft and playback state. |
