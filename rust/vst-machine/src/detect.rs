//! Host probes. Every probe has a timeout, and no probe output is ever logged:
//! it can hold serial numbers and people's names.
//!
//! OS branches use `cfg!` so that all of them type-check on every platform.

use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;
use vst_types::MachineKind;

use crate::kind::{map_kind, KindInputs};
use crate::Detected;

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// `system_profiler` is slow on a cold start.
const PROFILER_TIMEOUT: Duration = Duration::from_secs(20);

/// The raw output of `hostname`, or `unknown`.
pub fn resolve_hostname() -> String {
    std::process::Command::new("hostname")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

/// The name used before the first detection: the hostname without `.local`.
/// Starts no process.
pub(crate) fn fallback_name() -> String {
    let host = vst_types::clean_text(&system_hostname().unwrap_or_default());
    let host = host.strip_suffix(".local").unwrap_or(&host);
    if host.is_empty() {
        "unknown".to_string()
    } else {
        host.to_string()
    }
}

#[cfg(unix)]
#[allow(unsafe_code)]
fn system_hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the pointer and length describe `buf`, which outlives the call.
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast::<libc::c_char>(), buf.len()) };
    if rc != 0 {
        return None;
    }
    // A truncated name may lack the terminator; then take the whole buffer.
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..end]).into_owned())
}

#[cfg(not(unix))]
fn system_hostname() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

pub(crate) fn os_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macOS",
        "linux" => "Linux",
        "windows" => "Windows",
        other => other,
    }
}

pub(crate) async fn detect() -> Detected {
    if cfg!(target_os = "macos") {
        detect_macos().await
    } else if cfg!(target_os = "linux") {
        detect_linux().await
    } else {
        Detected {
            name: std::env::var("COMPUTERNAME").ok(),
            kind: map_kind(KindInputs::default()),
            model: None,
            os_version: String::new(),
        }
    }
}

/// A probe that did not answer in time: its value is unknown, not absent, so
/// no fallback may stand in for it and overwrite what was detected before.
struct TimedOut;

/// Trimmed stdout of a successful run; `Ok(None)` when it has no value.
async fn run(program: &str, args: &[&str], limit: Duration) -> Result<Option<String>, TimedOut> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(limit, command.output())
        .await
        .map_err(|_| TimedOut)?;
    Ok(output
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| some_trimmed(&String::from_utf8_lossy(&o.stdout))))
}

async fn read(path: &str) -> Option<String> {
    let bytes = tokio::time::timeout(PROBE_TIMEOUT, tokio::fs::read(path))
        .await
        .ok()?
        .ok()?;
    some_trimmed(&String::from_utf8_lossy(&bytes))
}

/// Trims whitespace and the NULs that device-tree strings end with.
fn some_trimmed(text: &str) -> Option<String> {
    let text = text.trim_matches(|c: char| c.is_whitespace() || c == '\0');
    (!text.is_empty()).then(|| text.to_string())
}

async fn detect_macos() -> Detected {
    let (name, hardware, version) = tokio::join!(
        run(
            "/usr/sbin/scutil",
            &["--get", "ComputerName"],
            PROBE_TIMEOUT
        ),
        run(
            "/usr/sbin/system_profiler",
            &["-json", "SPHardwareDataType"],
            PROFILER_TIMEOUT
        ),
        run("/usr/bin/sw_vers", &["-productVersion"], PROBE_TIMEOUT),
    );
    let hardware: Option<serde_json::Value> = hardware
        .ok()
        .flatten()
        .and_then(|json| serde_json::from_str(&json).ok());
    let field = |key: &str| {
        hardware
            .as_ref()
            .and_then(|h| h["SPHardwareDataType"][0][key].as_str())
    };
    let machine_name = field("machine_name");
    let model = machine_name.map(|m| match field("chip_type") {
        Some(chip) => format!("{m} ({chip})"),
        None => m.to_string(),
    });
    Detected {
        name: name.ok().flatten(),
        kind: map_kind(KindInputs {
            mac_name: machine_name,
            ..KindInputs::default()
        }),
        model,
        os_version: version.ok().flatten().unwrap_or_default(),
    }
}

async fn detect_linux() -> Detected {
    let (pretty, device_tree, virt, chassis, product, os_release, kernel) = tokio::join!(
        run("hostnamectl", &["--pretty"], PROBE_TIMEOUT),
        read("/proc/device-tree/model"),
        virtualisation(),
        read("/sys/class/dmi/id/chassis_type"),
        read("/sys/class/dmi/id/product_name"),
        read("/etc/os-release"),
        read("/proc/sys/kernel/osrelease"),
    );
    let name = match pretty {
        Ok(Some(name)) => Some(name),
        Ok(None) => read("/etc/hostname")
            .await
            .and_then(|text| first_line(&text))
            .or_else(|| Some(fallback_name())),
        Err(TimedOut) => None,
    };
    // WSL2 is a Hyper-V VM to `--vm`; only the kernel release tells it apart.
    let wsl = kernel.is_some_and(|k| k.to_ascii_lowercase().contains("microsoft"));
    // Without the VM answer, the chassis type could mislabel a VM.
    let kind = match virt {
        Ok(virt) => map_kind(KindInputs {
            mac_name: None,
            device_tree_model: device_tree.as_deref(),
            virt: if wsl { Some("wsl") } else { virt.as_deref() },
            chassis_type: chassis.and_then(|c| c.parse().ok()),
        }),
        Err(TimedOut) => MachineKind::Unknown,
    };
    // A Pi has no DMI; its device-tree string is the model.
    let model = product
        .filter(|p| !is_oem_filler(p))
        .or_else(|| device_tree.filter(|m| m.contains("Raspberry Pi")));
    Detected {
        name,
        kind,
        model,
        os_version: os_release
            .and_then(|text| pretty_name(&text))
            .unwrap_or_default(),
    }
}

/// `systemd-detect-virt --vm` exits non-zero with `none` on real hardware, so
/// a failed run means "not a VM".
async fn virtualisation() -> Result<Option<String>, TimedOut> {
    run("systemd-detect-virt", &["--vm"], PROBE_TIMEOUT).await
}

fn first_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .map(str::to_string)
}

fn pretty_name(os_release: &str) -> Option<String> {
    os_release
        .lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .and_then(|v| some_trimmed(v.trim_matches(['"', '\''])))
}

/// Placeholder strings that board vendors leave in DMI fields.
fn is_oem_filler(product: &str) -> bool {
    let value = product.to_ascii_lowercase();
    value.contains("o.e.m")
        || value.chars().all(|c| c == '0')
        || matches!(
            value.as_str(),
            "system product name"
                | "system manufacturer"
                | "default string"
                | "not specified"
                | "not applicable"
                | "none"
                | "oem"
                | "unknown"
                | "invalid"
                | "type1productconfigid"
        )
}
