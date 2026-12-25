//! The virtual devices this machine has: `emulator -list-avds` and each one's
//! `config.ini`.

use std::path::PathBuf;

use rustix::process::{test_kill_process, Pid};

use crate::error::Result;
use crate::tools;

#[derive(Debug)]
pub(super) struct Avd {
    pub name: String,
    pub os_version: Option<String>,
}

/// Empty without an emulator; `Err` when asking it failed this time.
pub(super) async fn list() -> Result<Vec<Avd>> {
    let Some(emulator) = tools::find("emulator") else {
        return Ok(Vec::new());
    };
    let out = tools::run(&emulator, &["-list-avds"], tools::QUICK).await?;
    Ok(parse_list(&String::from_utf8_lossy(&out))
        .into_iter()
        .map(|name| Avd {
            os_version: os_version(&name),
            name,
        })
        .collect())
}

/// A live process holds the AVD's lock: it runs, whether adb shows it or not.
pub(super) fn is_locked(avd: &str) -> bool {
    let Some(dir) = avd_home().map(|h| h.join(format!("{avd}.avd"))) else {
        return false;
    };
    let lock = dir.join("hardware-qemu.ini.lock");
    let pid = std::fs::read_to_string(&lock).or_else(|_| std::fs::read_to_string(lock.join("pid")));
    pid.ok()
        .and_then(|p| p.trim_matches(|c: char| !c.is_ascii_digit()).parse().ok())
        .and_then(Pid::from_raw)
        .is_some_and(|pid| test_kill_process(pid).is_ok())
}

/// One name a line; the emulator's own log lines are skipped.
fn parse_list(out: &str) -> Vec<String> {
    out.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.contains([' ', '|', ':']))
        .map(str::to_string)
        .collect()
}

fn avd_home() -> Option<PathBuf> {
    let env = |name| std::env::var_os(name).map(PathBuf::from);
    env("ANDROID_AVD_HOME")
        .or_else(|| env("ANDROID_USER_HOME").map(|p| p.join("avd")))
        .or_else(|| env("HOME").map(|h| h.join(".android/avd")))
}

fn os_version(avd: &str) -> Option<String> {
    let config = std::fs::read_to_string(avd_home()?.join(format!("{avd}.avd/config.ini"))).ok()?;
    api_level(&config).map(release)
}

fn api_level(config: &str) -> Option<u32> {
    let line = config.lines().find(|l| l.starts_with("image.sysdir.1"))?;
    let rest = line.split("system-images/android-").nth(1)?;
    rest.chars()
        .take_while(char::is_ascii_digit)
        .collect::<String>()
        .parse()
        .ok()
}

/// Android 13 is API 33 and each later version is one API level on; earlier
/// ones don't map evenly.
fn release(api: u32) -> String {
    if api >= 33 {
        format!("Android {}", api - 20)
    } else {
        format!("Android API {api}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_skips_log_lines() {
        let out = "INFO    | Storing crashdata\nPixel_9\n\nWARNING: x\nsmall_phone\n";
        assert_eq!(parse_list(out), ["Pixel_9", "small_phone"]);
    }

    #[test]
    fn reads_the_os_from_the_image_path() {
        let ini = "a=1\nimage.sysdir.1=system-images/android-36.1/google_apis/arm64-v8a/\n";
        assert_eq!(api_level(ini).map(release).as_deref(), Some("Android 16"));
    }
}
