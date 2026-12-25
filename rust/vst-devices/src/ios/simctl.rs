//! `xcrun simctl`: list, boot, shut down, and the few things idb can't do.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use std::collections::BTreeMap;
use tokio::io::AsyncWriteExt;
use vst_types::devices::{Device, DeviceKind, DevicePlatform, DeviceStatus};

use crate::backend::Found;
use crate::error::{DeviceError, Result};
use crate::tools;

/// Longer than the service's own boot timeout, which ends the wait first.
const BOOT_TIMEOUT: Duration = Duration::from_secs(200);

fn xcrun() -> Result<PathBuf> {
    // `xcrun` is Apple's shim; it only exists on macOS.
    tools::find("xcrun").ok_or_else(|| DeviceError::ToolingMissing("Xcode isn't installed".into()))
}

pub(super) async fn simctl(args: &[&str], timeout: Duration) -> Result<Vec<u8>> {
    let mut all = vec!["simctl"];
    all.extend_from_slice(args);
    tools::run(&xcrun()?, &all, timeout).await.map_err(|e| {
        // The `xcrun` shim exists without Xcode; only this says so.
        let text = e.to_string();
        if text.contains("unable to find utility") || text.contains("xcode-select") {
            DeviceError::ToolingMissing("Xcode isn't installed".into())
        } else {
            e
        }
    })
}

pub(super) async fn list() -> Result<Vec<Found>> {
    let out = simctl(&["list", "devices", "available", "-j"], tools::QUICK).await?;
    parse_list(&out)
}

/// `true` when this call booted it, `false` when it was already on.
pub(super) async fn boot(udid: &str) -> Result<bool> {
    match simctl(&["boot", udid], Duration::from_secs(60)).await {
        Ok(_) => Ok(true),
        Err(e) if already_on(&e.to_string()) => Ok(false),
        Err(e) => Err(e),
    }
}

fn already_on(error: &str) -> bool {
    error.contains("current state: Booted") || error.contains("current state: Booting")
}

pub(super) async fn wait_booted(udid: &str) -> Result<()> {
    simctl(&["bootstatus", udid], BOOT_TIMEOUT)
        .await
        .map(|_| ())
}

pub(super) async fn shutdown(udid: &str) -> Result<()> {
    match simctl(&["shutdown", udid], Duration::from_secs(60)).await {
        Err(e) if !e.to_string().contains("current state: Shutdown") => Err(e),
        _ => Ok(()),
    }
}

pub(super) async fn install(udid: &str, app: &std::path::Path) -> Result<()> {
    let app = app
        .to_str()
        .ok_or_else(|| DeviceError::BadPackage("the path isn't text".into()))?;
    simctl(&["install", udid, app], Duration::from_secs(300))
        .await
        .map(|_| ())
}

/// Puts `text` on the simulator's clipboard, through stdin so it is never in argv.
pub(super) async fn pbcopy(udid: &str, text: &str) -> Result<()> {
    let fail = |_| DeviceError::Failed("couldn't set the clipboard".into());
    let mut child = tokio::process::Command::new(xcrun()?)
        .args(["simctl", "pbcopy", udid])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(fail)?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| DeviceError::Failed("no stdin".into()))?;
    stdin.write_all(text.as_bytes()).await.map_err(fail)?;
    drop(stdin);
    let status = tokio::time::timeout(tools::QUICK, child.wait())
        .await
        .map_err(|_| DeviceError::Failed("simctl did not answer".into()))?
        .map_err(fail)?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| DeviceError::Failed("couldn't set the clipboard".into()))
}

#[derive(Deserialize)]
struct List {
    devices: BTreeMap<String, Vec<Sim>>,
}

#[derive(Deserialize)]
struct Sim {
    udid: String,
    name: String,
    state: String,
}

/// `com.apple.CoreSimulator.SimRuntime.iOS-27-0` → `iOS 27.0`; other platforms are skipped.
fn ios_version(runtime: &str) -> Option<String> {
    let (_, version) = runtime.split_once("SimRuntime.iOS-")?;
    Some(format!("iOS {}", version.replace('-', ".")))
}

fn parse_list(json: &[u8]) -> Result<Vec<Found>> {
    let list: List = serde_json::from_slice(json)
        .map_err(|e| DeviceError::Failed(format!("unreadable simulator list: {e}")))?;
    let mut found = Vec::new();
    for (runtime, sims) in list.devices {
        let Some(os) = ios_version(&runtime) else {
            continue;
        };
        for sim in sims {
            let status = match sim.state.as_str() {
                "Booted" => DeviceStatus::Live,
                "Booting" => DeviceStatus::Booting,
                _ => DeviceStatus::Stopped,
            };
            found.push(Found {
                address: (status == DeviceStatus::Live).then(|| sim.udid.clone()),
                weak: false,
                device: Device {
                    id: format!("sim:{}", sim.udid),
                    name: sim.name,
                    kind: DeviceKind::Simulator,
                    platform: DevicePlatform::Ios,
                    status,
                    os_version: Some(os.clone()),
                    width: None,
                    height: None,
                    rotation: None,
                    holder: None,
                    app: None,
                    screen: None,
                    locked: None,
                    app_closed: None,
                    installing: None,
                    view_only: None,
                    agents_allowed: None,
                    started_by_agent: None,
                    failure: None,
                },
            });
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_booted_simulator_is_not_ours_to_shut_down() {
        assert!(already_on("Unable to boot device in current state: Booted"));
        assert!(!already_on("Invalid device"));
    }

    #[test]
    fn lists_only_ios_runtimes() {
        let json = br#"{"devices":{
          "com.apple.CoreSimulator.SimRuntime.iOS-27-0":[{"udid":"A","name":"iPhone","state":"Booted"},
            {"udid":"B","name":"iPad","state":"Shutdown"}],
          "com.apple.CoreSimulator.SimRuntime.watchOS-12-0":[{"udid":"W","name":"Watch","state":"Booted"}]}}"#;
        let got = parse_list(json).expect("list");
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].device.id, "sim:A");
        assert_eq!(got[0].device.os_version.as_deref(), Some("iOS 27.0"));
        assert_eq!(
            (got[0].device.status, got[1].address.clone()),
            (DeviceStatus::Live, None)
        );
    }
}
