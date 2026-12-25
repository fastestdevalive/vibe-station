//! Starting and stopping emulators. Each runs headless in its own process
//! group (it outlives the daemon), is waited on so it never turns into a
//! zombie, and writes to a log file.

use std::collections::HashMap;
use std::fs::File;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use rustix::process::{kill_process_group, Pid, Signal};
use tokio::process::Command;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use super::adb::is_emulator;
use super::Adb;
use crate::error::{DeviceError, Result};
use crate::tools;

const POLL: Duration = Duration::from_secs(1);
/// How long `stop` waits for the emulator to save its state and leave.
const STOP_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a cancelled boot waits for its emulator to leave; shorter than the
/// caller's own wait for the cancel.
const KILL_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone)]
struct Launch {
    group: u32,
    exited: watch::Receiver<bool>,
}

/// The emulators this process started, by AVD name.
pub(super) struct Emulators {
    log_dir: PathBuf,
    launches: Arc<Mutex<HashMap<String, Launch>>>,
}

fn lock(launches: &Mutex<HashMap<String, Launch>>) -> MutexGuard<'_, HashMap<String, Launch>> {
    launches
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Emulators {
    pub fn new(log_dir: PathBuf) -> Self {
        Self {
            log_dir,
            launches: Arc::default(),
        }
    }

    fn log_file(&self, avd: &str) -> PathBuf {
        self.log_dir.join(format!("{avd}.log"))
    }

    /// The emulator we run for this AVD, and whether this call started it.
    fn launch(&self, avd: &str, port: Option<u16>) -> Result<(Launch, bool)> {
        let mut launches = lock(&self.launches);
        if let Some(launch) = launches.get(avd) {
            return Ok((launch.clone(), false));
        }
        let emulator = tools::find("emulator").ok_or_else(|| {
            DeviceError::ToolingMissing("the Android emulator isn't installed".into())
        })?;
        let fail = |e: std::io::Error| DeviceError::Failed(format!("couldn't start {avd}: {e}"));
        std::fs::create_dir_all(&self.log_dir).map_err(fail)?;
        let log = File::create(self.log_file(avd)).map_err(fail)?;
        let mut command = Command::new(emulator);
        command.args(["-avd", avd, "-no-window", "-no-boot-anim"]);
        if cfg!(target_os = "macos") {
            command.args(["-gpu", "host"]);
        } else if std::env::var_os("DISPLAY").is_none() {
            command.args(["-gpu", "swiftshader_indirect"]);
        }
        if let Some(port) = port {
            command.args(["-port", &port.to_string()]);
        }
        let mut child = command
            .stdin(Stdio::null())
            .stdout(log.try_clone().map_err(fail)?)
            .stderr(log)
            .process_group(0)
            .spawn()
            .map_err(fail)?;
        let group = child
            .id()
            .ok_or_else(|| DeviceError::Failed(format!("{avd} exited at once")))?;
        let (tx, exited) = watch::channel(false);
        let launch = Launch { group, exited };
        launches.insert(avd.to_string(), launch.clone());
        let (all, name) = (Arc::clone(&self.launches), avd.to_string());
        tokio::spawn(async move {
            // Reaps the child; its status is in the log.
            let _ = child.wait().await;
            lock(&all).remove(&name);
            let _ = tx.send(true);
        });
        Ok((launch, true))
    }

    fn kill(launch: &Launch) {
        if *launch.exited.borrow() {
            return;
        }
        if let Some(group) = i32::try_from(launch.group).ok().and_then(Pid::from_raw) {
            // Gone already is fine.
            let _ = kill_process_group(group, Signal::TERM);
        }
    }

    /// The emulator's own reason for stopping, from its log.
    fn why_exited(&self, avd: &str) -> String {
        let log = std::fs::read(self.log_file(avd)).unwrap_or_default();
        failure_line(&String::from_utf8_lossy(&log))
            .unwrap_or_else(|| format!("{avd} stopped while starting"))
    }

    /// An emulator of this AVD that someone else started.
    async fn runs_elsewhere(&self, adb: &Adb, avd: &str) -> bool {
        if lock(&self.launches).contains_key(avd) {
            return false;
        }
        for listed in adb.devices().await.unwrap_or_default() {
            if is_emulator(&listed.serial) {
                let props = adb.properties(&listed.serial).await.unwrap_or_default();
                if props.avd.as_deref() == Some(avd) {
                    return true;
                }
            }
        }
        super::avd::is_locked(avd)
    }

    /// Returns once adb shows an emulator of this AVD with `sys.boot_completed`,
    /// saying whether this call launched it. The caller bounds the time;
    /// `cancel` kills only what this call launched.
    pub async fn boot(
        &self,
        adb: &Adb,
        avd: &str,
        port: Option<u16>,
        cancel: CancellationToken,
    ) -> Result<bool> {
        let (launch, launched) = if self.runs_elsewhere(adb, avd).await {
            (None, false)
        } else {
            let (launch, launched) = self.launch(avd, port)?;
            (Some(launch), launched)
        };
        loop {
            for listed in adb.devices().await.unwrap_or_default() {
                if listed.state == "device" && is_emulator(&listed.serial) {
                    let props = adb.properties(&listed.serial).await.unwrap_or_default();
                    if props.booted && props.avd.as_deref() == Some(avd) {
                        return Ok(launched);
                    }
                }
            }
            if launch.as_ref().is_some_and(|l| *l.exited.borrow()) {
                return Err(DeviceError::Failed(self.why_exited(avd)));
            }
            tokio::select! {
                () = cancel.cancelled() => {
                    if let (Some(launch), true) = (&launch, launched) {
                        Self::kill(launch);
                        let mut exited = launch.exited.clone();
                        let _ =
                            tokio::time::timeout(KILL_TIMEOUT, exited.wait_for(|done| *done)).await;
                    }
                    return Err(DeviceError::Failed("start cancelled".into()));
                }
                () = tokio::time::sleep(POLL) => {}
            }
        }
    }

    pub async fn stop(&self, adb: &Adb, serial: &str, avd: &str) -> Result<()> {
        let reply = adb.on(serial, &["emu", "kill"], tools::QUICK).await?;
        if reply.starts_with(b"KO") {
            adb.shell(serial, "reboot -p").await?;
        }
        let deadline = tokio::time::Instant::now() + STOP_TIMEOUT;
        loop {
            tokio::time::sleep(POLL).await;
            let listed = adb
                .devices()
                .await
                .is_ok_and(|d| d.iter().any(|d| d.serial == serial));
            // It can't be started again before its own process is gone.
            let ours = lock(&self.launches).get(avd).cloned();
            if !listed && ours.as_ref().map_or(true, |l| *l.exited.borrow()) {
                return Ok(());
            }
            if tokio::time::Instant::now() > deadline {
                return Err(DeviceError::Failed(format!("{avd} is still closing")));
            }
        }
    }
}

/// The last `ERROR`/`FATAL` message in an emulator log.
fn failure_line(log: &str) -> Option<String> {
    log.lines()
        .filter_map(|line| line.split_once('|'))
        .filter(|(level, _)| level.contains("ERROR") || level.contains("FATAL"))
        .map(|(_, text)| text.trim().to_string())
        .next_back()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_is_the_last_error_line() {
        let log = "INFO | a\nERROR   | first\nWARNING | b\nFATAL   | Not enough space\n";
        assert_eq!(failure_line(log).as_deref(), Some("Not enough space"));
        assert_eq!(failure_line("INFO | fine\n"), None);
    }
}
