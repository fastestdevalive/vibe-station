//! What a platform must provide: [`Backend`] finds, boots and stops devices;
//! [`Session`] is one open, live device (video and input).

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use bytes::Bytes;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{
    Device, DeviceAppearance, DeviceButton, DevicePlatform, DeviceUiResponse, ToolingNotice,
    TouchPhase,
};

use crate::checkout::BuiltFrom;
use crate::error::Result;

/// A device as a backend sees it now. `address` is how to reach it (adb serial
/// or simulator UDID) and is absent while it is off.
#[derive(Clone, Debug)]
pub struct Found {
    pub device: Device,
    pub address: Option<String>,
    /// A phone with no serial of its own: its id can't be trusted to mean the
    /// same phone next time.
    pub weak: bool,
}

#[derive(Debug, Default)]
pub struct Listing {
    pub devices: Vec<Found>,
    pub notice: Option<ToolingNotice>,
}

#[async_trait]
pub trait Backend: Send + Sync {
    fn platform(&self) -> DevicePlatform;
    /// `Err` is a passing failure: the caller keeps what it knew. A missing
    /// tool is an `Ok` listing with a notice.
    async fn list(&self) -> Result<Listing>;
    /// Returns once the device has finished booting: `true` when this call
    /// launched it, `false` when it was already on its way (someone else's).
    /// When `cancel` fires, stops only what this call launched.
    async fn boot(&self, found: &Found, cancel: CancellationToken) -> Result<bool>;
    async fn stop(&self, found: &Found) -> Result<()>;
    async fn open(&self, found: &Found) -> Result<Arc<dyn Session>>;
    /// Fails when another device is now at `found`'s address.
    async fn verify(&self, _found: &Found) -> Result<()> {
        Ok(())
    }
    /// Whether a lock screen needs the owner, asked now.
    async fn locked(&self, _found: &Found) -> Result<bool> {
        Ok(false)
    }
    /// Installs the app package at `package` (already checked to exist).
    /// `built` says which checkout the package came from; `source_lines`
    /// whether the app may report where its elements come from.
    async fn install(
        &self,
        found: &Found,
        package: &Path,
        built: &BuiltFrom,
        source_lines: bool,
    ) -> Result<()>;
}

/// The screen at its natural orientation; `rotation` says how it is turned now.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen {
    /// dp (Android) or points (iOS).
    pub width: u32,
    pub height: u32,
    /// Degrees: 0, 90, 180 or 270.
    pub rotation: u16,
}

/// One chunk of Annex-B H.264 from a device, with the encoded picture size.
#[derive(Debug)]
pub struct VideoPacket {
    pub data: Bytes,
    pub size: (u32, u32),
}

/// A running encoder. [`VideoSource::stop`] ends it and waits for cleanup.
#[derive(Debug)]
pub struct VideoSource {
    pub packets: mpsc::Receiver<VideoPacket>,
    pub cancel: CancellationToken,
    pub task: JoinHandle<()>,
}

impl VideoSource {
    pub async fn stop(self) {
        self.cancel.cancel();
        drop(self.packets);
        // The task only ends by returning; a panic there has been reported.
        let _ = self.task.await;
    }
}

/// Modifiers held while a key is pressed.
#[derive(Clone, Copy, Debug, Default)]
pub struct Modifiers {
    pub shift: bool,
    pub ctrl: bool,
    pub meta: bool,
    pub alt: bool,
}

/// One open device. Coordinates are 0-1 of the upright picture. Implementations
/// must never log text or screen bytes.
#[async_trait]
pub trait Session: Send + Sync {
    async fn screen(&self) -> Result<Screen>;
    /// `false` once the session can't be used again and must be reopened.
    fn healthy(&self) -> bool {
        true
    }
    /// The platform has no wheel: a scroll is a finger drag.
    fn scrolls_by_drag(&self) -> bool {
        false
    }
    async fn touch(&self, phase: TouchPhase, x: f32, y: f32) -> Result<()>;
    /// `dx`/`dy` are a wheel delta as a fraction of the picture: positive `dy`
    /// moves further down the page. Unused when [`Session::scrolls_by_drag`].
    async fn scroll(&self, _x: f32, _y: f32, _dx: f32, _dy: f32) -> Result<()> {
        Err(crate::error::DeviceError::Unsupported)
    }
    /// `code` is a DOM `KeyboardEvent.code`; unknown codes do nothing.
    async fn key(&self, code: &str, modifiers: Modifiers) -> Result<()>;
    async fn type_text(&self, text: &str) -> Result<()>;
    async fn press(&self, button: DeviceButton) -> Result<()>;
    async fn rotate(&self) -> Result<()>;
    async fn appearance(&self, mode: DeviceAppearance) -> Result<()>;
    async fn open_link(&self, url: &str) -> Result<()>;
    /// `max_long` caps the longest side of the encoded picture, in pixels.
    async fn video(&self, max_long: Option<u32>) -> Result<VideoSource>;
    /// A PNG of the screen.
    async fn screenshot(&self) -> Result<Vec<u8>>;
    /// The elements on screen. Screen content: never log it.
    async fn ui(&self) -> Result<DeviceUiResponse> {
        Err(crate::error::DeviceError::NoElementInfo)
    }
    /// Adds source files and lines to a tree from [`Session::ui`], where the
    /// platform can tell. Best effort.
    async fn source_lines(&self, _tree: &mut DeviceUiResponse) {}
    async fn close(&self);
}
