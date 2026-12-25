//! Our accessibility helper on an emulator (`helper/`, built by
//! `helper/build.sh`): installed and enabled on first use, then asked over an
//! adb forward for the elements on screen. Never installed on a phone.

use super::adb::is_emulator;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::server::Forward;
use super::Adb;
use crate::error::{DeviceError, Result};
use crate::{shell, tools};

const APK: &[u8] = include_bytes!("../../helper/vst-helper.apk");
const APK_SHA256: &str = include_str!("../../helper/vst-helper.apk.sha256");
const PACKAGE: &str = "dev.vibestation.helper";
const SERVICE: &str = "dev.vibestation.helper/.HelperService";
const SERVICE_LONG: &str = "dev.vibestation.helper/dev.vibestation.helper.HelperService";
const SETTING: &str = "enabled_accessibility_services";
const INSTALL_TIMEOUT: Duration = Duration::from_secs(60);
const ENABLE_TRIES: u32 = 3;
/// A setting written right after an install has been seen to be dropped.
const SETTLE: Duration = Duration::from_secs(2);
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ANSWER: u64 = 8 * 1024 * 1024;

fn failed(why: &str) -> DeviceError {
    DeviceError::Failed(format!("element helper: {why}"))
}

/// The embedded APK is the one `build.sh` recorded.
fn checked_apk() -> Result<(&'static [u8], &'static str)> {
    let expected = APK_SHA256.split_whitespace().next().unwrap_or_default();
    let actual: String = Sha256::digest(APK)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if actual != expected {
        return Err(failed("the built file does not match its checksum"));
    }
    Ok((APK, expected))
}

/// Installs the helper unless this exact build is there already.
async fn install(adb: &Adb, serial: &str) -> Result<()> {
    let (apk, sha256) = checked_apk()?;
    let installed = format!(
        "p=$(pm path {PACKAGE} | head -n 1); [ -n \"$p\" ] && sha256sum \"${{p#package:}}\"; true"
    );
    if adb.shell(serial, &installed).await?.starts_with(sha256) {
        return Ok(());
    }
    let remote = format!("/data/local/tmp/vst-helper-{}.apk", uuid::Uuid::new_v4());
    adb.push_bytes(serial, apk, &remote).await?;
    let script = format!("pm install -r {remote}; s=$?; rm -f {remote}; exit $s");
    adb.on(serial, &["shell", &script], INSTALL_TIMEOUT)
        .await
        .map(drop)
}

fn is_ours(service: &str) -> bool {
    service == SERVICE || service == SERVICE_LONG
}

fn services(current: &str) -> impl Iterator<Item = &str> {
    let current = current.trim();
    let current = if current == "null" { "" } else { current };
    current.split(':').filter(|s| !s.is_empty())
}

/// The setting's new value with our service added after the others, or `None`
/// when it is there already.
fn with_ours(current: &str) -> Option<String> {
    let mut all: Vec<&str> = services(current).collect();
    if all.iter().any(|s| is_ours(s)) {
        return None;
    }
    all.push(SERVICE);
    Some(all.join(":"))
}

/// The setting's new value without our service, the others kept.
fn without_ours(current: &str) -> String {
    let others: Vec<&str> = services(current).filter(|s| !is_ours(s)).collect();
    others.join(":")
}

/// Turns our service off and on again, for one that is listed but not running.
pub(super) async fn restart(adb: &Adb, serial: &str) -> Result<()> {
    let current = adb
        .shell(serial, &format!("settings get secure {SETTING}"))
        .await?;
    let others = shell::quote(&without_ours(&current));
    adb.shell(serial, &format!("settings put secure {SETTING} {others}"))
        .await?;
    enable(adb, serial).await
}

/// Turns the service on, keeping every other service on, and checks that it
/// stayed on.
async fn enable(adb: &Adb, serial: &str) -> Result<()> {
    let read = format!("settings get secure {SETTING}; settings get secure accessibility_enabled");
    for attempt in 0..=ENABLE_TRIES {
        let out = adb.shell(serial, &read).await?;
        let mut lines = out.lines();
        let services = lines.next().ok_or_else(|| failed("no settings answer"))?;
        let on = lines.next().is_some_and(|l| l.trim() == "1");
        let added = with_ours(services);
        if added.is_none() && on {
            return Ok(());
        }
        if attempt == ENABLE_TRIES {
            break;
        }
        let mut script = String::from("settings put secure accessibility_enabled 1");
        if let Some(value) = added {
            let value = shell::quote(&value);
            script = format!("settings put secure {SETTING} {value}; {script}");
        }
        adb.shell(serial, &script).await?;
        tokio::time::sleep(SETTLE).await;
    }
    Err(failed("it could not be turned on"))
}

/// Installs and enables the helper. Emulators only.
pub(super) async fn set_up(adb: &Adb, serial: &str) -> Result<()> {
    if !is_emulator(serial) {
        return Err(DeviceError::NotAllowed);
    }
    install(adb, serial).await?;
    enable(adb, serial).await
}

/// One `dump` request. Empty when nothing is listening on the device.
pub(super) async fn read(adb: &Adb, serial: &str) -> Result<Vec<u8>> {
    let out = adb
        .on(
            serial,
            &["forward", "tcp:0", "localabstract:vst-helper"],
            tools::QUICK,
        )
        .await?;
    let port: u16 = String::from_utf8_lossy(&out)
        .trim()
        .parse()
        .map_err(|_| failed("adb gave no port"))?;
    // Removed also when this read is dropped half way.
    let forward = Forward::new(adb, serial, port);
    let exchange = async {
        let mut socket = TcpStream::connect(("127.0.0.1", port)).await?;
        socket.write_all(b"dump\n").await?;
        let mut answer = Vec::new();
        socket.take(MAX_ANSWER).read_to_end(&mut answer).await?;
        Ok::<_, std::io::Error>(answer)
    };
    let answer = tokio::time::timeout(READ_TIMEOUT, exchange).await;
    forward.close().await;
    answer
        .map_err(|_| failed("it did not answer"))?
        .map_err(|_| failed("the connection broke"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_committed_apk_matches_its_checksum() {
        assert!(checked_apk().is_ok());
    }

    #[test]
    fn enabling_appends_and_never_drops_another_service() {
        assert_eq!(with_ours("null\n").as_deref(), Some(SERVICE));
        let other = "com.x/.Reader:com.y/com.y.Clicker";
        assert_eq!(with_ours(other), Some(format!("{other}:{SERVICE}")));
        assert_eq!(with_ours(&format!("com.x/.Reader:{SERVICE}")), None);
        assert_eq!(with_ours(SERVICE_LONG), None);
        assert_eq!(without_ours(&format!("{other}:{SERVICE}")), other);
        assert_eq!(without_ours(SERVICE), "");
    }
}
