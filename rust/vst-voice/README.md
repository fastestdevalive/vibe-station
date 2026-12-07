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
- Build with `--features onnx,opus-stream` to enable `GET /voice/stream` as a WebSocket behind the daemon. The Opus build uses system libopus development files or CMake to build libopus.

## Try status playback

- Set `VST_VOICE_PIPER_MANIFEST=vst-voice/data/piper-dev.toml` alongside the recognizer manifest to enable `POST /voice/speak`. The request is `{"text":"Done. This needs you."}` and the response is mono PCM16 WAVE. Input is limited to 512 UTF-8 bytes.
- Keep `VST_VOICE_MANIFEST=vst-voice/data/models.toml` to try the development Moonshine Tiny v1 model with Piper.

## Enable the Rich Chat composer

Start the sidecar on a fixed loopback port using the command above. Set
`VST_VOICE_PORT=7422` in the daemon's launch environment and restart the daemon.
The daemon forwards authenticated requests from `/api/voice` to that fixed port.
In Rich Chat, use **Record voice** and **Stop recording** to append a transcript
to the current draft. Edit or send it using the ordinary composer controls.

With Opus support enabled on both ends, the browser sends mono Opus packets
over the authenticated `/api/voice/stream` socket during recording. The
development model returns one final draft after Stop. The existing HTTP path
uploads PCM after Stop when streaming is unavailable. The browser needs
microphone permission on localhost or HTTPS. On
desktop, Ctrl/Cmd+Shift+V toggles recording while the composer has focus.
**Play status** requests audio from the sidecar when Piper is configured.

## Select the desktop model

Set `VST_VOICE_MANIFEST=vst-voice/data/models-desktop.toml` and restart the
sidecar to switch to Moonshine v1 Base INT8. The voice API stays the same.
The desktop manifest pins 289 MB of STT and VAD artifacts. The Tiny development
manifest pins 126 MB, and the optional Piper manifest adds 70 MB. These are
development downloads measured from the manifests. The production pack has
its own size target.

## Try Parakeet on desktop

Set `VST_VOICE_MANIFEST=vst-voice/data/models-parakeet.toml` and restart the
sidecar to switch to Parakeet TDT 0.6B v2 INT8. The first run downloads about
664 MB of STT and VAD artifacts to the desktop model cache. The existing HTTP
and Opus endpoints return the same editable draft shape. The sidecar runs the
recognizer after recording ends and leaves confidence unset. Switch the manifest
back to `vst-voice/data/models.toml` to use Moonshine Tiny again.

## Remote access and smoke review

For HTTPS microphone access from another device on a tailnet, expose the **daemon**
with Tailscale Serve, not the unauthenticated voice sidecar. With the daemon on
its actual loopback port (7421 is the default), run on the daemon host:

```sh
tailscale serve --bg 127.0.0.1:7421
tailscale serve status
```

Enable HTTPS certificates in the tailnet if prompted. See the [Serve command reference](https://tailscale.com/docs/reference/tailscale-cli/serve).
Open the HTTPS `*.ts.net` URL reported by Tailscale on a device in the same
tailnet, authenticate to vibe-station, and grant microphone permission. Use the
actual daemon port if it chose another one. In the tailnet policy, grant the
authorized device or user access to the daemon host on TCP 443. Inspect existing Serve configuration
before changing it. See [authentication guidance](../../docs/AUTH.md) for pairing
and origin restrictions. Keep the sidecar on loopback; do not expose port 7422
or enable Funnel for it. Consult `tailscale serve --help` for removal instructions
for the installed version.

For a clean-install review, use an isolated model cache and a build with the
`onnx` feature. Start online with the manifests above, confirm health reports
`models_loaded: true`, then record speech and verify that the transcript appears
in the draft without being sent. If Piper is enabled, verify status playback.
Stop the sidecar and restart with the same cache and network access disabled;
repeat health and transcription. Restore network access afterward. An empty cache
while offline cannot download models; native build dependencies must already be
available for an offline build. Test the missing-cache failure separately rather
than deleting an existing user's cache.

Physical device checks still required: verify microphone permission, recording,
draft insertion and optional playback on the target mobile browsers over the
actual tailnet HTTPS URL, including reconnect and denied-permission behavior.
The clean-install and disconnected-network checks above are a manual checklist,
not a claim that those environments have been tested.
