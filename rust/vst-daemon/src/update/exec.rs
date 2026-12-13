//! Bounded child-process helper shared by install detection and the replace
//! smoke test: stdin is closed, stdout is captured, and the child is killed
//! once `timeout` elapses (a hung binary or a held dpkg lock must never block
//! the caller indefinitely).

use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

/// `ETXTBSY`: a just-written executable raced with a `fork` elsewhere.
const ETXTBSY: i32 = 26;

/// Spawn `cmd`, retrying briefly on `ETXTBSY`.
fn spawn_retrying(cmd: &mut Command) -> std::io::Result<std::process::Child> {
    let mut last = None;
    for _ in 0..20 {
        match cmd.spawn() {
            Ok(c) => return Ok(c),
            Err(e) if e.raw_os_error() == Some(ETXTBSY) => {
                last = Some(e);
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("spawn retries exhausted")))
}

/// Poll `child` until it exits or `deadline` passes: `Ok(Some(status))` on
/// exit, `Ok(None)` while still running at the deadline. The caller decides
/// whether to kill or leave a still-running child.
fn wait_until(
    child: &mut std::process::Child,
    deadline: Instant,
) -> std::io::Result<Option<ExitStatus>> {
    loop {
        if let Some(st) = child.try_wait()? {
            return Ok(Some(st));
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Kill and reap `child` (a timeout or wait error: never leave it running).
fn kill_reap(child: &mut std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn closed_stdio(prog: &Path, args: &[OsString]) -> Command {
    let mut cmd = Command::new(prog);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

/// Run `prog args…` with every stdio closed; `Ok` on a zero exit within
/// `timeout`, else a short reason (non-zero exit, timeout, spawn error). The
/// child is killed and reaped on timeout. No shell is involved.
pub(crate) fn run_status(prog: &Path, args: &[OsString], timeout: Duration) -> Result<(), String> {
    let mut child = spawn_retrying(&mut closed_stdio(prog, args)).map_err(|e| e.to_string())?;
    match wait_until(&mut child, Instant::now() + timeout) {
        Ok(Some(st)) if st.success() => Ok(()),
        Ok(Some(st)) => Err(format!("exited with {st}")),
        Ok(None) => {
            kill_reap(&mut child);
            Err(format!("timed out after {timeout:?}"))
        }
        Err(e) => {
            kill_reap(&mut child);
            Err(e.to_string())
        }
    }
}

/// Start a launcher (`open` / `xdg-open`) with every stdio closed and wait
/// up to `grace`: a non-zero exit (or spawn error) in that window is `Err`; a
/// zero exit, or a launcher still running (xdg-open may wait on the app it
/// started), is `Ok`. A still-running child is reaped on a detached thread,
/// never killed. No shell is involved.
pub(crate) fn launch(prog: &Path, args: &[OsString], grace: Duration) -> Result<(), String> {
    let mut child = spawn_retrying(&mut closed_stdio(prog, args)).map_err(|e| e.to_string())?;
    match wait_until(&mut child, Instant::now() + grace) {
        Ok(Some(st)) if st.success() => Ok(()),
        Ok(Some(st)) => Err(format!("exited with {st}")),
        Ok(None) => {
            // Reap it whenever it exits; nobody waits on the result.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            Ok(())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Run `prog args…`; the trimmed first stdout line on a zero exit within
/// `timeout`, else `None`. Spawn is retried briefly on `ETXTBSY`.
pub(crate) fn run_first_line(prog: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let mut child = spawn_retrying(
        Command::new(prog)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
    )
    .ok()?;
    match wait_until(&mut child, Instant::now() + timeout) {
        Ok(Some(st)) if st.success() => {
            let out = child.wait_with_output().ok()?;
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            text.lines().next().map(|l| l.trim().to_string())
        }
        Ok(Some(_)) => None,
        Ok(None) | Err(_) => {
            kill_reap(&mut child);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_out_a_hung_child_and_reads_a_good_one() {
        let t0 = Instant::now();
        assert!(run_first_line(Path::new("sleep"), &["30"], Duration::from_millis(300)).is_none());
        assert!(t0.elapsed() < Duration::from_secs(3));
        assert_eq!(
            run_first_line(Path::new("echo"), &["hi"], Duration::from_secs(5)).as_deref(),
            Some("hi")
        );
    }

    fn sh(script: &str) -> Vec<OsString> {
        vec!["-c".into(), script.into()]
    }

    #[test]
    fn run_status_reports_exit_and_timeout() {
        let sh_path = Path::new("/bin/sh");
        assert_eq!(
            run_status(sh_path, &sh("exit 0"), Duration::from_secs(5)),
            Ok(())
        );
        assert!(run_status(sh_path, &sh("exit 3"), Duration::from_secs(5)).is_err());
        let t0 = Instant::now();
        let err = run_status(sh_path, &sh("sleep 5"), Duration::from_millis(200)).unwrap_err();
        assert!(err.contains("timed out"), "{err}");
        assert!(t0.elapsed() < Duration::from_secs(2));
        assert!(run_status(
            Path::new("/definitely/not/here"),
            &[],
            Duration::from_secs(1)
        )
        .is_err());
    }

    #[test]
    fn launch_fails_fast_succeeds_on_exit_and_lets_a_slow_launcher_run() {
        let sh_path = Path::new("/bin/sh");
        let grace = Duration::from_millis(300);
        assert_eq!(launch(sh_path, &sh("exit 0"), grace), Ok(()));
        assert!(launch(sh_path, &sh("exit 3"), grace).is_err());
        assert!(launch(Path::new("/definitely/not/here"), &[], grace).is_err());
        // Still running after the grace period: success, not a timeout.
        let t0 = Instant::now();
        assert_eq!(launch(sh_path, &sh("sleep 1"), grace), Ok(()));
        assert!(t0.elapsed() < Duration::from_millis(900));
    }
}
