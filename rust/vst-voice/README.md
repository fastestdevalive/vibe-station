# VST Voice backend

`vst-voice` is an opt-in Rust process. It binds to a loopback address and has no inference dependency in the vibe-station daemon. Build the sidecar with `--features onnx` to enable native sherpa-onnx inference.

## Run the development recognizer

Run from the `rust` directory:

```sh
VST_VOICE_MANIFEST=vst-voice/data/models.toml \
VST_VOICE_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/vst-voice/models" \
cargo run -p vst-voice --features onnx -- --listen 127.0.0.1:7422
```

This manifest explicitly opts into offline Moonshine v1 Tiny INT8 and Silero v5 for development. The browser does not download these models. The sidecar verifies SHA-256 and length before initializing the engine. Verified cached models are reused without a network connection. First builds of the native feature require the sherpa-onnx native build artifacts.

- `GET /voice/health` reports whether model initialization completed.
- `POST /voice/transcribe` accepts JSON `{ "audio_b64": "…" }` with up to 2 MiB of raw mono PCM16LE at 16 kHz. A result always carries `is_draft: true`, and silence returns empty text.
- The backend runs VAD before inference and caps each recognizer input at eight seconds. Recognition starts after the upload, so this path delivers a final result.
- `GET /voice/stream` is reserved for WebSocket streaming. Piper synthesis and the authenticated browser bridge remain pending.

Run `cargo test -p vst-voice` for the HTTP and cache contract tests. Add `--features onnx` to exercise the native backend checks.
