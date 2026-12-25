//! One open simulator. Touches are in points, video in pixels. Ported from
//! zoes-device `ios/session.go` (MIT).

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{DeviceAppearance, DeviceButton, DeviceUiResponse, TouchPhase};

use super::companion::Companion;
use super::keymap::{self, LEFT_ALT, LEFT_CTRL, LEFT_META, LEFT_SHIFT};
use super::proto::{self, HidAction, VideoControl};
use super::{simctl, tree};
use crate::backend::{Modifiers, Screen, Session, VideoPacket, VideoSource};
use crate::error::{DeviceError, Result};
use crate::helpers::Helpers;
use crate::{shell, tools};

const DOUBLE_PRESS_GAP: Duration = Duration::from_millis(80);
const DOWN: i32 = 0;
const UP: i32 = 1;
/// How long the companion gets to end an encoder before the call is cancelled.
/// Cancelling alone leaves the encoder running.
const STOP_WAIT: Duration = Duration::from_secs(2);
/// The first element read after a boot fails ("Internal"); the next works.
const UI_TRIES: u32 = 3;
const UI_PAUSE: Duration = Duration::from_millis(500);

pub(super) struct IosSession {
    udid: String,
    companion: Arc<Companion>,
    pixels: (u32, u32),
    points: (u32, u32),
    /// The one long-lived HID call, so a drag's moves go out as they come.
    hid: tokio::sync::Mutex<Option<mpsc::Sender<proto::HidEvent>>>,
    streams: CancellationToken,
}

impl IosSession {
    pub async fn open(
        udid: &str,
        binary: &Path,
        run_dir: &Path,
        helpers: Arc<Helpers>,
    ) -> Result<Self> {
        let companion = Companion::start(udid, binary, run_dir, helpers).await?;
        let described: Result<proto::DescribeResponse> = companion
            .unary(
                "/idb.CompanionService/describe",
                proto::DescribeRequest::default(),
            )
            .await;
        let size = described.and_then(|d| {
            d.target_description
                .and_then(|t| t.screen_dimensions)
                .filter(|s| s.width_points > 0 && s.height_points > 0)
                .ok_or_else(|| DeviceError::Failed("idb_companion reported no screen size".into()))
        });
        let size = match size {
            Ok(s) => s,
            Err(e) => {
                companion.close().await;
                return Err(e);
            }
        };
        Ok(Self {
            udid: udid.into(),
            companion: Arc::new(companion),
            pixels: (size.width as u32, size.height as u32),
            points: (size.width_points as u32, size.height_points as u32),
            hid: tokio::sync::Mutex::new(None),
            streams: CancellationToken::new(),
        })
    }

    async fn open_hid(&self) -> Result<mpsc::Sender<proto::HidEvent>> {
        let (tx, rx) = mpsc::channel(64);
        let companion = Arc::clone(&self.companion);
        tokio::spawn(async move {
            // The call only answers once the sender is dropped.
            let response = companion
                .client_streaming::<proto::HidEvent, proto::Empty>("/idb.CompanionService/hid", rx)
                .await;
            if let Err(e) = response {
                tracing::debug!("[devices] HID stream ended: {e}");
            }
        });
        Ok(tx)
    }

    async fn hid(&self, action: HidAction, direction: i32) -> Result<()> {
        let event = proto::HidEvent {
            press: Some(proto::HidPress {
                action: Some(proto::HidPressAction {
                    action: Some(action),
                }),
                direction,
            }),
        };
        let mut hid = self.hid.lock().await;
        if self.streams.is_cancelled() {
            return Err(DeviceError::NotLive);
        }
        // Reopen once when the stream has broken.
        for _ in 0..2 {
            if hid.as_ref().map_or(true, mpsc::Sender::is_closed) {
                *hid = Some(self.open_hid().await?);
            }
            if let Some(tx) = hid.as_ref() {
                if tx.send(event.clone()).await.is_ok() {
                    return Ok(());
                }
            }
            *hid = None;
        }
        Err(DeviceError::Failed(
            "the simulator is not taking input".into(),
        ))
    }

    async fn key_event(&self, usage: u64, direction: i32) -> Result<()> {
        self.hid(HidAction::Key(proto::HidKey { keycode: usage }), direction)
            .await
    }

    async fn accessibility_info(&self) -> Result<proto::AccessibilityInfoResponse> {
        self.companion
            .unary(
                "/idb.CompanionService/accessibility_info",
                proto::AccessibilityInfoRequest { format: 1 },
            )
            .await
    }

    /// Presses `usage` while `held` are down.
    async fn chord(&self, held: &[u64], usage: u64) -> Result<()> {
        for m in held {
            self.key_event(*m, DOWN).await?;
        }
        self.key_event(usage, DOWN).await?;
        self.key_event(usage, UP).await?;
        for m in held.iter().rev() {
            self.key_event(*m, UP).await?;
        }
        Ok(())
    }
}

#[async_trait]
impl Session for IosSession {
    async fn screen(&self) -> Result<Screen> {
        Ok(Screen {
            width: self.points.0,
            height: self.points.1,
            rotation: 0,
        })
    }

    fn healthy(&self) -> bool {
        self.companion.alive()
    }

    fn scrolls_by_drag(&self) -> bool {
        true
    }

    async fn touch(&self, phase: TouchPhase, x: f32, y: f32) -> Result<()> {
        let direction = match phase {
            TouchPhase::Down | TouchPhase::Move => DOWN,
            TouchPhase::Up | TouchPhase::Cancel => UP,
        };
        let point = proto::Point {
            x: f64::from(x.clamp(0.0, 1.0)) * f64::from(self.points.0),
            y: f64::from(y.clamp(0.0, 1.0)) * f64::from(self.points.1),
        };
        self.hid(
            HidAction::Touch(proto::HidTouch { point: Some(point) }),
            direction,
        )
        .await
    }

    async fn key(&self, code: &str, modifiers: Modifiers) -> Result<()> {
        let Some(usage) = keymap::for_code(code) else {
            return Ok(());
        };
        let held: Vec<u64> = [
            (modifiers.ctrl, LEFT_CTRL),
            (modifiers.shift, LEFT_SHIFT),
            (modifiers.alt, LEFT_ALT),
            (modifiers.meta, LEFT_META),
        ]
        .into_iter()
        .filter_map(|(held, usage)| held.then_some(usage))
        .collect();
        self.chord(&held, usage).await
    }

    async fn type_text(&self, text: &str) -> Result<()> {
        let keys: Option<Vec<(u64, bool)>> = text.chars().map(keymap::for_char).collect();
        match keys {
            Some(keys) => {
                for (usage, shift) in keys {
                    let held: &[u64] = if shift { &[LEFT_SHIFT] } else { &[] };
                    self.chord(held, usage).await?;
                }
                Ok(())
            }
            // Not on a US keyboard: paste it. The clipboard keeps the text.
            None => {
                simctl::pbcopy(&self.udid, text).await?;
                self.chord(&[LEFT_META], keymap::KEY_V).await
            }
        }
    }

    async fn press(&self, button: DeviceButton) -> Result<()> {
        // The app switcher is two presses of Home.
        if button == DeviceButton::Recents {
            self.press(DeviceButton::Home).await?;
            tokio::time::sleep(DOUBLE_PRESS_GAP).await;
            return self.press(DeviceButton::Home).await;
        }
        // idb's HIDButtonType: HOME 1, LOCK 2, VOLUME_UP 6, VOLUME_DOWN 7.
        let button = match button {
            DeviceButton::Home => 1,
            DeviceButton::Power => 2,
            DeviceButton::VolumeUp => 6,
            DeviceButton::VolumeDown => 7,
            DeviceButton::Back | DeviceButton::Recents => return Err(DeviceError::Unsupported),
        };
        for direction in [DOWN, UP] {
            self.hid(HidAction::Button(proto::HidButton { button }), direction)
                .await?;
        }
        Ok(())
    }

    /// idb turns the simulator but video and touches stay upright, so no rotation.
    async fn rotate(&self) -> Result<()> {
        Err(DeviceError::Unsupported)
    }

    async fn appearance(&self, mode: DeviceAppearance) -> Result<()> {
        let mode = match mode {
            DeviceAppearance::Dark => "dark",
            DeviceAppearance::Light => "light",
        };
        simctl::simctl(&["ui", &self.udid, "appearance", mode], tools::QUICK)
            .await
            .map(|_| ())
    }

    async fn open_link(&self, url: &str) -> Result<()> {
        shell::check_url(url)?;
        simctl::simctl(&["openurl", &self.udid, url], tools::QUICK)
            .await
            .map(|_| ())
    }

    async fn video(&self, max_long: Option<u32>) -> Result<VideoSource> {
        let long = self.pixels.0.max(self.pixels.1).max(1);
        let scale = max_long.map_or(1.0, |m| (f64::from(m) / f64::from(long)).min(1.0));
        let scaled = |v: u32| ((f64::from(v) * scale).round() as u32) & !1;
        let size = (scaled(self.pixels.0), scaled(self.pixels.1));
        let start = proto::VideoStart {
            fps: 60,
            format: 0,
            scale_factor: if scale < 1.0 { scale } else { 0.0 },
            avg_bitrate: 8_000_000.0,
            key_frame_rate: 2.0,
        };
        let (control, requests) = mpsc::channel(2);
        let request = |control| proto::VideoStreamRequest {
            control: Some(control),
        };
        // The channel is empty, so this can't fail for want of room.
        let _ = control.send(request(VideoControl::Start(start))).await;
        let mut responses = self
            .companion
            .streaming::<_, proto::VideoStreamResponse>(
                "/idb.CompanionService/video_stream",
                requests,
            )
            .await?;
        let (tx, packets) = mpsc::channel(16);
        let cancel = self.streams.child_token();
        let stop = cancel.clone();
        let task = tokio::spawn(async move {
            loop {
                let response = tokio::select! {
                    () = stop.cancelled() => break,
                    r = responses.message() => r,
                };
                let Ok(Some(response)) = response else { return };
                let Some(data) = response.payload.map(|p| p.data).filter(|d| !d.is_empty()) else {
                    continue;
                };
                let packet = VideoPacket {
                    data: data.into(),
                    size,
                };
                tokio::select! {
                    () = stop.cancelled() => break,
                    sent = tx.send(packet) => if sent.is_err() { break },
                }
            }
            let _ = control
                .send(request(VideoControl::Stop(proto::Empty {})))
                .await;
            drop(control);
            let drain = async { while let Ok(Some(_)) = responses.message().await {} };
            let _ = tokio::time::timeout(STOP_WAIT, drain).await;
        });
        Ok(VideoSource {
            packets,
            cancel,
            task,
        })
    }

    async fn screenshot(&self) -> Result<Vec<u8>> {
        let shot: proto::ScreenshotResponse = self
            .companion
            .unary(
                "/idb.CompanionService/screenshot",
                proto::ScreenshotRequest { format: 0 },
            )
            .await?;
        Ok(shot.image_data)
    }

    async fn ui(&self) -> Result<DeviceUiResponse> {
        let mut info = self.accessibility_info().await;
        for _ in 1..UI_TRIES {
            if info.is_ok() {
                break;
            }
            tokio::time::sleep(UI_PAUSE).await;
            info = self.accessibility_info().await;
        }
        let info = info?;
        let elements =
            tree::parse(&info.json, self.points).ok_or(DeviceError::ElementsUnavailable)?;
        Ok(DeviceUiResponse {
            elements,
            source: "ios".into(),
            source_outdated: false,
        })
    }

    async fn close(&self) {
        self.streams.cancel();
        *self.hid.lock().await = None;
        // Give video tasks their `stop{}` before the process goes.
        tokio::time::sleep(Duration::from_millis(300)).await;
        self.companion.close().await;
    }
}
