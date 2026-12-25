//! `adb` calls and the parsers for what they print.

use std::path::PathBuf;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use vst_types::devices::DeviceStatus;

use crate::backend::Screen;
use crate::error::{DeviceError, Result};
use crate::tools;

#[derive(Clone, Debug)]
pub struct Adb {
    pub path: PathBuf,
    only: Option<Vec<String>>,
}

/// An adb serial of this shape is an emulator; anything else is a phone.
pub(super) fn is_emulator(serial: &str) -> bool {
    serial.starts_with("emulator-")
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Listed {
    pub serial: String,
    pub state: String,
    model: Option<String>,
}

impl Listed {
    pub fn status(&self) -> DeviceStatus {
        match self.state.as_str() {
            "device" => DeviceStatus::Live,
            "unauthorized" | "authorizing" => DeviceStatus::Unauthorized,
            "offline" => DeviceStatus::NotAnswering,
            _ => DeviceStatus::Disconnected,
        }
    }

    pub fn name(&self) -> String {
        self.model.clone().unwrap_or_else(|| self.serial.clone())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Properties {
    pub release: Option<String>,
    pub model: Option<String>,
    pub serial: Option<String>,
    pub avd: Option<String>,
    pub booted: bool,
}

/// Up to Android 11 the AVD name is under `ro.kernel`, later under `ro.boot`.
const PROPERTIES: &str = "getprop ro.build.version.release; getprop ro.product.model; \
    getprop ro.serialno; a=$(getprop ro.boot.qemu.avd_name); \
    echo ${a:-$(getprop ro.kernel.qemu.avd_name)}; getprop sys.boot_completed";
const SCREEN: &str = "wm size; wm density; dumpsys display | grep mOverrideDisplayInfo; true";

impl Adb {
    pub fn new(path: PathBuf, only: Option<Vec<String>>) -> Self {
        Self { path, only }
    }

    fn allowed(&self, serial: &str) -> bool {
        self.only
            .as_ref()
            .map_or(true, |only| only.iter().any(|s| s == serial))
    }

    /// `adb -s <serial> <args…>`.
    pub async fn on(&self, serial: &str, args: &[&str], timeout: Duration) -> Result<Vec<u8>> {
        if !self.allowed(serial) {
            return Err(DeviceError::NotAllowed);
        }
        let mut all = vec!["-s", serial];
        all.extend_from_slice(args);
        tools::run(&self.path, &all, timeout).await
    }

    /// Writes `bytes` to `remote` on the device, by way of a temporary file.
    pub(super) async fn push_bytes(&self, serial: &str, bytes: &[u8], remote: &str) -> Result<()> {
        let local = std::env::temp_dir().join(format!("vst-push-{}", uuid::Uuid::new_v4()));
        let fail = |e: std::io::Error| DeviceError::Failed(format!("couldn't stage a file: {e}"));
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&local)
            .await
            .map_err(fail)?;
        let pushed = async {
            file.write_all(bytes).await.map_err(fail)?;
            file.flush().await.map_err(fail)?;
            let path = local
                .to_str()
                .ok_or_else(|| DeviceError::Failed("temporary path is not UTF-8".into()))?;
            self.on(serial, &["push", path, remote], tools::QUICK).await
        }
        .await;
        // A leftover temporary file is harmless.
        let _ = tokio::fs::remove_file(&local).await;
        pushed.map(drop)
    }

    /// Runs `script` in the device's shell. Dynamic values in it must have
    /// gone through [`crate::shell::quote`].
    pub async fn shell(&self, serial: &str, script: &str) -> Result<String> {
        let out = self.on(serial, &["shell", script], tools::QUICK).await?;
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    pub(super) async fn devices(&self) -> Result<Vec<Listed>> {
        let out = tools::run(&self.path, &["devices", "-l"], tools::QUICK).await?;
        let mut listed = parse_devices(&String::from_utf8_lossy(&out));
        listed.retain(|d| self.allowed(&d.serial));
        Ok(listed)
    }

    pub(super) async fn properties(&self, serial: &str) -> Result<Properties> {
        Ok(parse_properties(&self.shell(serial, PROPERTIES).await?))
    }

    pub async fn screen(&self, serial: &str) -> Result<Screen> {
        parse_screen(&self.shell(serial, SCREEN).await?)
            .map(|(screen, _)| screen)
            .ok_or_else(|| DeviceError::Failed("can't read the screen size".into()))
    }

    /// Whether the lock screen needs the owner.
    pub(super) async fn locked(&self, serial: &str) -> Result<bool> {
        Ok(parse_locked(&self.shell(serial, "dumpsys trust").await?))
    }

    /// The screen plus its size in pixels, turned to the current rotation.
    pub async fn screen_pixels(&self, serial: &str) -> Result<(Screen, (u32, u32))> {
        parse_screen(&self.shell(serial, SCREEN).await?)
            .ok_or_else(|| DeviceError::Failed("can't read the screen size".into()))
    }
}

/// `dumpsys trust` has one line per user; only the current one matters.
pub(super) fn parse_locked(out: &str) -> bool {
    out.lines()
        .any(|l| l.contains("(current)") && l.contains("deviceLocked=1"))
}

/// `adb devices -l`: `serial state key:value…` per line after the header.
pub(super) fn parse_devices(out: &str) -> Vec<Listed> {
    out.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let (serial, state) = (fields.next()?, fields.next()?);
            if serial == "List" || serial.starts_with('*') {
                return None;
            }
            let model = fields
                .find_map(|f| f.strip_prefix("model:"))
                .map(|m| m.replace('_', " "));
            Some(Listed {
                serial: serial.into(),
                state: state.into(),
                model,
            })
        })
        .collect()
}

pub(super) fn parse_properties(out: &str) -> Properties {
    let mut lines = out.lines().map(|l| l.trim().to_string());
    let mut next = || lines.next().filter(|l| !l.is_empty());
    Properties {
        release: next(),
        model: next(),
        serial: next(),
        avd: next(),
        booted: next().is_some_and(|v| v == "1"),
    }
}

/// `wm size`, `wm density` and the display's `mOverrideDisplayInfo` line.
/// An override wins over the physical value. Returns the natural size in dp
/// with the rotation, and the turned size in pixels.
pub(super) fn parse_screen(out: &str) -> Option<(Screen, (u32, u32))> {
    let (mut size, mut density, mut rotation) = (None, None, 0u16);
    for line in out.lines().map(str::trim) {
        if let Some(v) = line.strip_prefix("Override size:") {
            size = Some(v.trim());
        } else if let Some(v) = line.strip_prefix("Physical size:") {
            size = size.or(Some(v.trim()));
        } else if let Some(v) = line.strip_prefix("Override density:") {
            density = v.trim().parse::<u32>().ok();
        } else if let Some(v) = line.strip_prefix("Physical density:") {
            density = density.or_else(|| v.trim().parse().ok());
        } else if line.contains("mOverrideDisplayInfo=") {
            let turns = line
                .split(" rotation ")
                .nth(1)
                .and_then(|r| r.chars().next());
            rotation = turns
                .and_then(|c| c.to_digit(10))
                .map_or(0, |t| (t % 4) as u16 * 90);
        }
    }
    let (w, h) = size?.split_once('x')?;
    let (w, h) = (w.parse::<u32>().ok()?, h.parse::<u32>().ok()?);
    let density = density.filter(|d| *d > 0).unwrap_or(160);
    let screen = Screen {
        width: w * 160 / density,
        height: h * 160 / density,
        rotation,
    };
    // Touches land in the turned picture.
    let pixels = if rotation % 180 == 90 { (h, w) } else { (w, h) };
    Some((screen, pixels))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_device_listing() {
        let out = "* daemon started\nList of devices attached\n\
            emulator-5554  device product:sdk model:sdk_gphone64 transport_id:1\n\
            2A0SERIAL      unauthorized usb:1-1\n10.0.0.2:5555 offline\n\n";
        let got = parse_devices(out);
        assert_eq!(got.len(), 3);
        assert_eq!(got[0].name(), "sdk gphone64");
        assert_eq!(got[1].status(), DeviceStatus::Unauthorized);
        assert_eq!(got[2].status(), DeviceStatus::NotAnswering);
    }

    #[test]
    fn locked_is_about_the_current_user_only() {
        let other = " User \"Work\" (id=10): trustState=UNTRUSTED, deviceLocked=1, x=0\n";
        let owner = " User \"Owner\" (id=0) (current): trustManaged=0, deviceLocked=0, x=0\n";
        assert!(!parse_locked(&format!("{owner}{other}")));
        assert!(parse_locked(
            &owner.replace("deviceLocked=0", "deviceLocked=1")
        ));
    }

    #[test]
    fn screen_follows_override_and_rotation() {
        let out = "Physical size: 1080x2400\nPhysical density: 420\nOverride density: 480\n\
            mOverrideDisplayInfo=DisplayInfo{\"Built-in\", real 2400 x 1080, rotation 1, x}\n";
        let (screen, pixels) = parse_screen(out).expect("screen");
        assert_eq!(pixels, (2400, 1080));
        assert_eq!(
            screen,
            Screen {
                width: 360,
                height: 800,
                rotation: 90
            }
        );
    }

    #[test]
    fn empty_properties_are_absent() {
        let p = parse_properties("15\nPixel 9\nABC\n\n1\n");
        assert_eq!(
            (p.avd, p.booted, p.release.as_deref()),
            (None, true, Some("15"))
        );
    }
}
