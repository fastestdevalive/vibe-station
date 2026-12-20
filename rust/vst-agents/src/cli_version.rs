//! Bounded `--version` probe and `x.y.z` parser for harness CLIs.
//!
//! Used by daemon doctor (`vst-daemon/src/doctor.rs`) to compare installed CLI
//! versions against each plugin's `AgentPlugin::version_floor()`, by omp's
//! launch gate, and (via [`run_bounded`]) by the login-shell PATH capture.

use std::fmt;
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// Timeout for a single `<binary> --version` probe.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Cap on captured `--version` output so a misbehaving binary cannot OOM.
const MAX_OUTPUT_BYTES: u64 = 64 * 1024;

/// Parsed `major.minor.patch` CLI version.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(pub u64, pub u64, pub u64);

impl Version {
    pub const fn new(a: u64, b: u64, c: u64) -> Self {
        Self(a, b, c)
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

fn read_digits(s: &str) -> Option<(&str, &str)> {
    let end = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    Some((&s[..end], &s[end..]))
}

fn parse_at(s: &str) -> Option<Version> {
    let (a, rest) = read_digits(s)?;
    let rest = rest.strip_prefix('.')?;
    let (b, rest) = read_digits(rest)?;
    let rest = rest.strip_prefix('.')?;
    let (c, _) = read_digits(rest)?;
    Some(Version(a.parse().ok()?, b.parse().ok()?, c.parse().ok()?))
}

/// Extract the first `x.y.z` token from `--version` output.
pub fn parse(output: &str) -> Option<Version> {
    let bytes = output.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if b.is_ascii_digit() && (i == 0 || !bytes[i - 1].is_ascii_digit()) {
            if let Some(v) = parse_at(&output[i..]) {
                return Some(v);
            }
        }
    }
    None
}

fn read_bounded<R: Read>(reader: R) -> String {
    let mut buf = String::new();
    let _ = reader.take(MAX_OUTPUT_BYTES).read_to_string(&mut buf);
    buf
}

/// How long a child that already closed its pipes gets to exit before it is
/// killed. Bounds the success path's reap (a child can close stdout and then
/// hang, or block writing past [`MAX_OUTPUT_BYTES`]).
const REAP_GRACE: Duration = Duration::from_millis(500);

/// Wait for `child` to exit for at most `grace`; `true` if it did.
fn wait_within(child: &mut Child, grace: Duration) -> bool {
    let deadline = Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => return false,
        }
    }
}

/// Kill `child`'s whole process group, then reap it. The group kill goes
/// through `kill(1)` (this crate forbids unsafe, so no libc); if that tool is
/// missing or fails, fall back to killing the direct child, which is still
/// reaped. A grandchild that outlives a failed group kill keeps the reader
/// thread alive only until it closes the pipe (the thread holds no other
/// resource and reads at most [`MAX_OUTPUT_BYTES`]).
fn kill_and_reap(child: &mut Child) {
    let group_killed = Command::new("kill")
        .args(["--", &format!("-{}", child.id())])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if !group_killed {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// Run `cmd` with piped output in its own process group and return its
/// `(stdout, stderr)`, each capped at 64 KiB. `None` on spawn failure or when
/// the output isn't complete within `timeout`; a hung process group is killed.
/// Every wait is bounded, so the caller never blocks past
/// `timeout + REAP_GRACE`. `cmd`'s stdin is nulled.
pub(crate) fn run_bounded(cmd: &mut Command, timeout: Duration) -> Option<(String, String)> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .ok()?;

    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        kill_and_reap(&mut child);
        return None;
    };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let err_handle = std::thread::spawn(move || read_bounded(stderr));
        let out = read_bounded(stdout);
        let err = err_handle.join().unwrap_or_default();
        let _ = tx.send((out, err));
    });

    let output = rx.recv_timeout(timeout).ok();
    if output.is_none() || !wait_within(&mut child, REAP_GRACE) {
        kill_and_reap(&mut child);
    }
    output
}

/// Run a one-time probe, answering `fallback` if it panics. The probe threads
/// settle a `OnceLock` with the result; a panic that skipped the write would leave
/// the answer "still checking" for the life of the daemon, so a panic is recorded
/// as the fail-closed "unknown" instead.
pub(crate) fn probe_or<T>(probe: impl FnOnce() -> T + std::panic::UnwindSafe, fallback: T) -> T {
    std::panic::catch_unwind(probe).unwrap_or(fallback)
}

/// Blocking form of [`detect`], for callers that already own a thread.
pub fn detect_blocking(binary: &Path) -> Option<Version> {
    let (out, err) = run_bounded(Command::new(binary).arg("--version"), PROBE_TIMEOUT)?;
    parse(&out).or_else(|| parse(&err))
}

/// Probe `<binary> --version` off the async runtime with a bounded timeout,
/// killing the process group if it hangs. Checks stdout first, then stderr.
pub async fn detect(binary: &Path) -> Option<Version> {
    let binary = binary.to_path_buf();
    tokio::task::spawn_blocking(move || detect_blocking(&binary))
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_extracts_first_semver_token() {
        assert_eq!(parse("tool/18.20.0"), Some(Version::new(18, 20, 0)));
        assert_eq!(
            parse("tool 1.0.112 (abc) [stable]"),
            Some(Version::new(1, 0, 112))
        );
        assert_eq!(parse("0.73.1"), Some(Version::new(0, 73, 1)));
        assert_eq!(parse("v2.1.2"), Some(Version::new(2, 1, 2)));
        assert_eq!(parse("no digits"), None);
        assert_eq!(parse("1.2"), None);
    }

    #[test]
    fn parse_skips_partial_numbers_before_semver() {
        assert_eq!(parse("build 42 version 1.2.3"), Some(Version::new(1, 2, 3)));
        assert_eq!(parse("v1.2 tool 3.4.5"), Some(Version::new(3, 4, 5)));
        assert_eq!(parse(""), None);
    }

    #[test]
    fn probe_or_falls_back_when_the_probe_panics() {
        assert_eq!(probe_or(|| 7, 0), 7);
        assert_eq!(probe_or(|| -> i32 { panic!("probe blew up") }, 0), 0);
    }

    #[test]
    fn version_ordering_and_display() {
        let floor = Version::new(1, 6, 0);
        assert_eq!(Version::new(1, 6, 0), floor);
        assert!(Version::new(1, 5, 9) < floor);
        assert!(Version::new(0, 99, 99) < floor);
        assert!(Version::new(1, 6, 1) > floor);
        assert!(Version::new(2, 0, 0) > floor);
        assert_eq!(floor.to_string(), "1.6.0");
    }
}
