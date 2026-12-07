# VST Voice backend

`vst-voice` is an opt-in Rust process. It binds to a loopback address and has no inference dependency in the vibe-station daemon. Build the sidecar with `--features onnx` to enable native sherpa-onnx inference.

## Run Moonshine Tiny v1

Run from the `rust` directory:

```sh
VST_VOICE_MANIFEST=vst-voice/data/models.toml \
VST_VOICE_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/vst-voice/models" \
cargo run -p vst-voice --features onnx -- --listen 127.0.0.1:7422
```

This manifest explicitly opts into offline Moonshine v1 Tiny INT8 and Silero v5 for development. Models are downloaded by the sidecar. The sidecar verifies SHA-256 and length before initializing the engine. Verified cached models are reused without a network connection. First builds of the native feature require the sherpa-onnx native build artifacts.

- `GET /voice/health` reports whether model initialization completed.
- `POST /voice/transcribe` accepts JSON `{ "audio_b64": "…" }` with up to 2 MiB of raw mono PCM16LE at 16 kHz. A result always carries `is_draft: true`, and silence returns empty text.
- The backend runs VAD before inference and caps each recognizer input at eight seconds. Recognition starts after the upload, so this path delivers a final result.
- `GET /voice/stream` is reserved for WebSocket streaming. The authenticated browser bridge remains pending.

## Try status playback

- Set `VST_VOICE_PIPER_MANIFEST=vst-voice/data/piper-dev.toml` alongside the recognizer manifest to enable `POST /voice/speak`. The request is `{"text":"Done. This needs you."}` and the response is mono PCM16 WAVE. Input is limited to 512 UTF-8 bytes.
- Keep `VST_VOICE_MANIFEST=vst-voice/data/models.toml` to try the development Moonshine Tiny v1 model with Piper.

## Enable the Rich Chat composer

Start the sidecar on a fixed loopback port using the command above. Set
`VST_VOICE_PORT=7422` in the daemon's launch environment and restart the daemon.
The daemon forwards authenticated requests from `/api/voice` to that fixed port.
In Rich Chat, use **Record voice** and **Stop recording** to append a transcript
to the current draft. Edit or send it using the ordinary composer controls.

The interim browser flow uploads a complete recording as 16 kHz mono PCM after
recording stops. It needs microphone permission on localhost or HTTPS. On
desktop, Ctrl/Cmd+Shift+V toggles recording while the composer has focus.
**Play status** requests audio from the sidecar when Piper is configured.
