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

use crate::{error, recognize, VoiceEngine};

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
    ws.max_message_size(MAX_PACKET_BYTES)
        .max_frame_size(MAX_PACKET_BYTES)
        .on_upgrade(move |socket| handle(socket, engine))
        .into_response()
}

async fn handle(mut socket: WebSocket, engine: Arc<dyn VoiceEngine>) {
    if send(&mut socket, serde_json::json!({"type": "ready"}))
        .await
        .is_err()
    {
        return;
    }
    let reply = match tokio::time::timeout(RECORDING_TIMEOUT, receive(&mut socket)).await {
        Ok(Ok(Some(audio))) => match recognize(engine.as_ref(), audio).await {
            Ok(result) => serde_json::json!({
                "type": "final",
                "text": result.text,
                "confidence": result.confidence,
                "model_id": result.model_id,
                "is_draft": true,
            }),
            Err((_, _)) => failure("transcription_failed"),
        },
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

async fn receive(socket: &mut WebSocket) -> Result<Option<Vec<u8>>, &'static str> {
    let mut decoder =
        opus::Decoder::new(16_000, opus::Channels::Mono).map_err(|_| "decoder_unavailable")?;
    let mut audio = Vec::new();
    let mut frame = [0; FRAME_SAMPLES];

    while let Some(Ok(message)) = socket.recv().await {
        match message {
            Message::Binary(packet) => {
                if audio.len() >= MAX_FRAMES * FRAME_SAMPLES * 2 {
                    return Err("recording_too_long");
                }
                decode(&mut decoder, &packet, &mut frame)?;
                audio.extend(frame.iter().flat_map(|sample| sample.to_le_bytes()));
            }
            Message::Text(control) => {
                let Control::Finish =
                    serde_json::from_str(&control).map_err(|_| "invalid_control")?;
                if audio.is_empty() {
                    return Err("empty_recording");
                }
                return Ok(Some(audio));
            }
            Message::Close(_) => break,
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
