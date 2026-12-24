//! Real-process test of the default output-file writer probe (unix only).
#![cfg(unix)]

use std::process::{Command, Stdio};

use vst_tasks::{Liveness, LivenessProbe, OsWriterProbe};

/// Only one probe runs at a time per process; an overlapping one answers
/// `Skipped`. The tests here take turns so neither sees the other's probe.
static ONE_PROBE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test]
async fn probe_sees_a_writer_then_none_after_it_exits() {
    let _turn = ONE_PROBE.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("out.output");
    std::fs::write(&file, b"").unwrap();
    let file = file.canonicalize().unwrap();
    let out = std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap();
    let mut child = Command::new("sh")
        // Holds the file until its stdin closes, however slow the probe is.
        .args(["-c", "cat"])
        .stdin(Stdio::piped())
        .stdout(Stdio::from(out))
        .spawn()
        .unwrap();
    // The daemon-side handle above was moved into the child's stdout; only the
    // child (and its `cat`) hold the file now.
    let probe = OsWriterProbe;
    assert_eq!(probe.probe(&file).await, Liveness::Alive);
    drop(child.stdin.take());
    child.wait().unwrap();
    // Environment-dependent by design: the probe answers `Unknown` (never a
    // guess) when it cannot read some same-user process's fd table, as on
    // locked-down CI runners. `NoWriter` itself is pinned deterministically by
    // the fake-/proc unit tests in `src/liveness.rs`; what must hold on every
    // host is that an exited writer is never reported `Alive`.
    let after = probe.probe(&file).await;
    assert!(
        matches!(after, Liveness::NoWriter | Liveness::Unknown),
        "exited writer must not look alive, got {after:?}"
    );
}

#[tokio::test]
async fn nonexistent_path_is_never_alive() {
    let _turn = ONE_PROBE.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("nope.output");
    assert_ne!(OsWriterProbe.probe(&missing).await, Liveness::Alive);
}
