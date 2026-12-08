use std::{sync::Arc, time::Duration};

use axum::{
    extract::{
        ws::{Message, WebSocket},
        State, WebSocketUpgrade,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;

use crate::{error, recognize_with_hotwords, VoiceEngine};

const FRAME_SAMPLES: usize = 320;
const MAX_PACKET_BYTES: usize = 1275;
const MAX_FRAMES: usize = 3000;
const RECORDING_TIMEOUT: Duration = Duration::from_secs(70);

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Control {
    Finish,
}

pub(crate) async fn upgrade(
    State(engine): State<Arc<dyn VoiceEngine>>,
    ws: WebSocketUpgrade,
    headers: HeaderMap,
) -> Response {
    if headers.contains_key(header::ORIGIN) {
        return error(
            StatusCode::FORBIDDEN,
            "voice stream requires the daemon bridge",
        );
    }
    if !engine.health().models_loaded {
        return error(StatusCode::SERVICE_UNAVAILABLE, "voice models unavailable");
    }
    let hotwords = crate::decode_hotwords_header(&headers);
    ws.max_message_size(MAX_PACKET_BYTES)
        .max_frame_size(MAX_PACKET_BYTES)
        .on_upgrade(move |socket| handle(socket, engine, hotwords))
        .into_response()
}

async fn handle(mut socket: WebSocket, engine: Arc<dyn VoiceEngine>, hotwords: Vec<String>) {
    if send(&mut socket, serde_json::json!({"type": "ready"}))
        .await
        .is_err()
    {
        return;
    }
    let reply = match tokio::time::timeout(
        RECORDING_TIMEOUT,
        receive(&mut socket, engine.clone(), &hotwords),
    )
    .await
    {
        Ok(Ok(Some(audio))) => {
            match recognize_with_hotwords(engine.as_ref(), audio, hotwords).await {
                Ok(result) => serde_json::json!({
                    "type": "final",
                    "text": result.text,
                    "confidence": result.confidence,
                    "model_id": result.model_id,
                    "is_draft": true,
                }),
                Err((_, _)) => failure("transcription_failed"),
            }
        }
        Ok(Ok(None)) => return,
        Ok(Err(code)) => failure(code),
        Err(_) => failure("recording_timeout"),
    };
    let _ = send(&mut socket, reply).await;
    let _ = tokio::time::timeout(Duration::from_secs(5), socket.send(Message::Close(None))).await;
}

fn failure(code: &'static str) -> serde_json::Value {
    serde_json::json!({"type": "error", "code": code})
}

async fn send(socket: &mut WebSocket, value: serde_json::Value) -> Result<(), ()> {
    tokio::time::timeout(
        Duration::from_secs(5),
        socket.send(Message::Text(value.to_string())),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())
}

async fn receive(
    socket: &mut WebSocket,
    engine: Arc<dyn VoiceEngine>,
    hotwords: &[String],
) -> Result<Option<Vec<u8>>, &'static str> {
    let mut decoder =
        opus::Decoder::new(16_000, opus::Channels::Mono).map_err(|_| "decoder_unavailable")?;
    let mut audio = Vec::new();
    let mut frame = [0; FRAME_SAMPLES];
    let mut speech_frames = 0usize;
    let mut last_snapshot = 0usize;
    let mut last_text = String::new();
    // Pinned-grow partial window: start pinned at the first speech frame,
    // grows with the recording up to a 60s cap, then slides. The final
    // transcript always uses the full PCM, so partials stay local feedback.
    let mut win_start: Option<usize> = None;
    // Single-flight snapshot inference: at most one spawned recognizer task
    // runs at a time; each spawn takes the next sequence number and only the
    // latest issued sequence may emit a partial (stale completions are dropped).
    let mut next_seq = 0u64;
    let mut issued_seq = 0u64;
    let mut snapshot: Option<(u64, tokio::task::JoinHandle<Result<String, ()>>)> = None;

    while let Some(Ok(message)) = socket.recv().await {
        // Reap a finished snapshot without blocking: intake never waits on
        // inference. Text dedup lives here, in the completion path.
        if let Some((seq, handle)) = snapshot.take() {
            if handle.is_finished() {
                if let Ok(Ok(text)) = handle.await {
                    if seq == issued_seq && !text.is_empty() && text != last_text {
                        last_text = text;
                        send(
                            socket,
                            serde_json::json!({"type": "partial", "text": last_text}),
                        )
                        .await
                        .map_err(|_| "connection_closed")?;
                    }
                }
            } else {
                snapshot = Some((seq, handle));
            }
        }
        match message {
            Message::Binary(packet) => {
                if audio.len() >= MAX_FRAMES * FRAME_SAMPLES * 2 {
                    return Err("recording_too_long");
                }
                decode(&mut decoder, &packet, &mut frame)?;
                audio.extend(frame.iter().flat_map(|sample| sample.to_le_bytes()));
                // A conservative energy gate avoids invoking the recognizer for silence.
                let energy = frame
                    .iter()
                    .map(|&s| i64::from(s) * i64::from(s))
                    .sum::<i64>()
                    / FRAME_SAMPLES as i64;
                if energy > 400 * 400 {
                    speech_frames += 1;
                    // Pin the partial window at the first speech frame.
                    if win_start.is_none() {
                        win_start = Some(audio.len() - FRAME_SAMPLES * 2);
                    }
                }
                let frames = audio.len() / (FRAME_SAMPLES * 2);
                if speech_frames >= 13 && frames - last_snapshot >= 50 && snapshot.is_none() {
                    last_snapshot = frames;
                    next_seq += 1;
                    issued_seq = next_seq;
                    let seq = next_seq;
                    // Pinned window, grown to a 60s cap, then slid. The engine
                    // owns its VAD and offline recognizer; inference runs in a
                    // detached single-flight task so intake never stalls on it.
                    let start = win_start
                        .unwrap_or(0)
                        .max(audio.len().saturating_sub(16_000 * 2 * 60));
                    win_start = Some(start);
                    let slice = audio[start..].to_vec();
                    let snapshot_engine = Arc::clone(&engine);
                    let snapshot_hotwords = hotwords.to_vec();
                    let handle = tokio::spawn(async move {
                        recognize_with_hotwords(
                            snapshot_engine.as_ref(),
                            slice,
                            snapshot_hotwords,
                        )
                        .await
                        .map(|result| result.text)
                        .map_err(|_| ())
                    });
                    snapshot = Some((seq, handle));
                }
            }
            Message::Text(control) => {
                let Control::Finish =
                    serde_json::from_str(&control).map_err(|_| "invalid_control")?;
                if audio.is_empty() {
                    return Err("empty_recording");
                }
                if let Some((_, handle)) = snapshot.take() {
                    handle.abort();
                }
                return Ok(Some(audio));
            }
            Message::Close(_) => {
                if let Some((_, handle)) = snapshot.take() {
                    handle.abort();
                }
                break;
            }
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }
    Ok(None)
}

fn decode(
    decoder: &mut opus::Decoder,
    packet: &[u8],
    frame: &mut [i16; FRAME_SAMPLES],
) -> Result<(), &'static str> {
    if packet.is_empty()
        || !matches!(
            opus::packet::get_nb_channels(packet),
            Ok(opus::Channels::Mono)
        )
        || !matches!(decoder.get_nb_samples(packet), Ok(FRAME_SAMPLES))
        || !matches!(decoder.decode(packet, frame, false), Ok(FRAME_SAMPLES))
    {
        return Err("invalid_opus_packet");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_twenty_ms_mono_packets_decode() {
        let mut encoder =
            opus::Encoder::new(16_000, opus::Channels::Mono, opus::Application::Voip).unwrap();
        let mut decoder = opus::Decoder::new(16_000, opus::Channels::Mono).unwrap();
        let mut frame = [0; FRAME_SAMPLES];
        let packet = encoder.encode_vec(&frame, MAX_PACKET_BYTES).unwrap();
        assert_eq!(decode(&mut decoder, &packet, &mut frame), Ok(()));
        let short = encoder.encode_vec(&[0; 160], MAX_PACKET_BYTES).unwrap();
        assert_eq!(
            decode(&mut decoder, &short, &mut frame),
            Err("invalid_opus_packet")
        );
        assert_eq!(
            decode(&mut decoder, &[], &mut frame),
            Err("invalid_opus_packet")
        );
    }
}
