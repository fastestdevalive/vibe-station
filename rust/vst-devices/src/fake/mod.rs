//! Devices with no Android SDK or Xcode (`VST_FAKE_DEVICES=1`): the Docker
//! sandbox and end-to-end tests. Video is a committed two-second H.264 clip.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{
    Device, DeviceAppearance, DeviceButton, DeviceKind, DevicePlatform, DeviceStatus,
    DeviceUiResponse, TouchPhase, UiElement, UiRect,
};

use crate::backend::{
    Backend, Found, Listing, Modifiers, Screen, Session, VideoPacket, VideoSource,
};
use crate::checkout::BuiltFrom;
use crate::error::{DeviceError, Result};
use crate::h264;

const CLIP: &[u8] = include_bytes!("clip.h264");
const SCREENSHOT: &[u8] = include_bytes!("shot.png");
const SIZE: (u32, u32) = (360, 800);
const FRAME: Duration = Duration::from_millis(100);
const BOOT: Duration = Duration::from_millis(1500);
const INSTALL: Duration = Duration::from_secs(2);
/// Starting this one fails, to show the "didn't start" state.
const BROKEN: &str = "avd:Fake_Broken";

#[derive(Default)]
pub struct FakeBackend {
    running: Mutex<HashSet<String>>,
}

impl FakeBackend {
    pub fn new() -> Self {
        let fake = Self::default();
        fake.running().insert("sim:FAKE-IPHONE".into());
        fake
    }

    fn running(&self) -> MutexGuard<'_, HashSet<String>> {
        self.running
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn found(id: &str, name: &str, kind: DeviceKind, platform: DevicePlatform, live: bool) -> Found {
    let os = if platform == DevicePlatform::Ios {
        "iOS 27.0"
    } else {
        "Android 16"
    };
    Found {
        address: live.then(|| id.to_string()),
        weak: false,
        device: Device {
            id: id.into(),
            name: name.into(),
            kind,
            platform,
            status: if live {
                DeviceStatus::Live
            } else {
                DeviceStatus::Stopped
            },
            os_version: Some(os.into()),
            width: live.then_some(SIZE.0),
            height: live.then_some(SIZE.1),
            rotation: live.then_some(0),
            holder: None,
            app: None,
            screen: None,
            locked: None,
            app_closed: None,
            installing: None,
            view_only: None,
            agents_allowed: (kind == DeviceKind::Phone).then_some(false),
            started_by_agent: None,
            failure: None,
        },
    }
}

#[async_trait]
impl Backend for FakeBackend {
    fn platform(&self) -> DevicePlatform {
        DevicePlatform::Android
    }

    async fn list(&self) -> Result<Listing> {
        use DeviceKind::{Emulator, Phone, Simulator};
        use DevicePlatform::{Android, Ios};
        let running = self.running().clone();
        let devices = [
            ("avd:Fake_Pixel", "Fake Pixel", Emulator, Android),
            (BROKEN, "Fake Broken", Emulator, Android),
            ("sim:FAKE-IPHONE", "Fake iPhone", Simulator, Ios),
        ]
        .map(|(id, name, kind, platform)| found(id, name, kind, platform, running.contains(id)));
        let mut devices = devices.to_vec();
        devices.push(found("phone:FAKE1", "Fake Phone", Phone, Android, true));
        Ok(Listing {
            devices,
            notice: None,
        })
    }

    async fn boot(&self, device: &Found, cancel: CancellationToken) -> Result<bool> {
        tokio::select! {
            () = cancel.cancelled() => return Err(DeviceError::Failed("start cancelled".into())),
            () = tokio::time::sleep(BOOT) => {}
        }
        if device.device.id == BROKEN {
            return Err(DeviceError::Failed(
                "Not enough free memory on this machine".into(),
            ));
        }
        Ok(self.running().insert(device.device.id.clone()))
    }

    async fn stop(&self, device: &Found) -> Result<()> {
        self.running().remove(&device.device.id);
        Ok(())
    }

    async fn open(&self, _device: &Found) -> Result<Arc<dyn Session>> {
        Ok(Arc::new(FakeSession::default()))
    }

    async fn install(
        &self,
        _device: &Found,
        _package: &Path,
        _built: &BuiltFrom,
        _source_lines: bool,
    ) -> Result<()> {
        tokio::time::sleep(INSTALL).await;
        Ok(())
    }
}

/// Accepts every input and records nothing.
#[derive(Default)]
struct FakeSession {
    landscape: Mutex<bool>,
    streams: CancellationToken,
}

/// A title and two rows that share an id.
fn scripted_elements() -> Vec<UiElement> {
    [
        ("title", "Settings", "TextView", 0.05),
        ("row", "Network", "Button", 0.2),
        ("row", "Display", "Button", 0.3),
    ]
    .map(|(id, name, role, y)| UiElement {
        clickable: role == "Button",
        id: Some(id.into()),
        name: name.into(),
        role: role.into(),
        rect: UiRect {
            x: 0.1,
            y,
            w: 0.8,
            h: 0.08,
        },
        depth: 1,
        file: None,
        line: None,
    })
    .to_vec()
}

/// The clip's access units: every slice ends one.
fn access_units() -> Vec<Bytes> {
    let (mut units, mut unit) = (Vec::new(), Vec::new());
    for nal in h264::split(CLIP) {
        unit.extend([0, 0, 0, 1]);
        unit.extend(nal);
        if matches!(nal[0] & 0x1f, 1 | 5) {
            units.push(Bytes::from(std::mem::take(&mut unit)));
        }
    }
    units
}

#[async_trait]
impl Session for FakeSession {
    async fn screen(&self) -> Result<Screen> {
        let turned = *self
            .landscape
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(Screen {
            width: SIZE.0,
            height: SIZE.1,
            rotation: if turned { 90 } else { 0 },
        })
    }

    async fn touch(&self, _phase: TouchPhase, _x: f32, _y: f32) -> Result<()> {
        Ok(())
    }

    async fn scroll(&self, _x: f32, _y: f32, _dx: f32, _dy: f32) -> Result<()> {
        Ok(())
    }

    async fn key(&self, _code: &str, _modifiers: Modifiers) -> Result<()> {
        Ok(())
    }

    async fn type_text(&self, _text: &str) -> Result<()> {
        Ok(())
    }

    async fn press(&self, _button: DeviceButton) -> Result<()> {
        Ok(())
    }

    async fn rotate(&self) -> Result<()> {
        let mut turned = self
            .landscape
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *turned = !*turned;
        Ok(())
    }

    async fn appearance(&self, _mode: DeviceAppearance) -> Result<()> {
        Ok(())
    }

    async fn open_link(&self, url: &str) -> Result<()> {
        crate::shell::check_url(url)
    }

    async fn video(&self, _max_long: Option<u32>) -> Result<VideoSource> {
        let (tx, packets) = mpsc::channel(16);
        let cancel = self.streams.child_token();
        let stop = cancel.clone();
        let task = tokio::spawn(async move {
            let units = access_units();
            let mut tick = tokio::time::interval(FRAME);
            for unit in units.iter().cycle() {
                tokio::select! {
                    () = stop.cancelled() => break,
                    _ = tick.tick() => {}
                }
                if tx
                    .send(VideoPacket {
                        data: unit.clone(),
                        size: SIZE,
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        Ok(VideoSource {
            packets,
            cancel,
            task,
        })
    }

    async fn screenshot(&self) -> Result<Vec<u8>> {
        Ok(SCREENSHOT.to_vec())
    }

    async fn ui(&self) -> Result<DeviceUiResponse> {
        Ok(DeviceUiResponse {
            elements: scripted_elements(),
            source: "accessibility".into(),
            source_outdated: false,
        })
    }

    async fn close(&self) {
        self.streams.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_starts_with_a_decodable_key_frame() {
        let units = access_units();
        assert!(units.len() >= 10);
        let first = h264::convert(&units[0]);
        assert!(first.key && first.params.is_some());
    }
}
