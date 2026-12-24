//! Ports `recover.ts` — boot-time recovery for sessions stuck at
//! `not_started` after an unclean daemon restart, plus the orphan turn-PID
//! sweep and the direct-pty boot sweep.

use std::collections::HashMap;
use std::path::PathBuf;

use vst_proc::tmux::{describe_exit, SessionPaneInfo};
use vst_proc::Tmux;
use vst_store::StoreHandle;
use vst_types::{Channel, LifecycleState, SessionLifecycle, SessionRecord};

use crate::direct_pty::DirectPtyRegistry;
use crate::paths::Paths;

/// `comm` names of every process this daemon may mirror into a session's
/// `turn.pids` pidfile — the allowlist `verify_pid_is_turn_process` checks a
/// recorded PID against before killing it. Kept here (not re-derived from the
/// plugin registry) so recovery doesn't depend on the whole plugin layer.
const KNOWN_TURN_BINARIES: &[&str] = &["claude", "cursor-agent", "opencode", "agy", "MainThread"];

/// Whether a named tmux session is alive — abstracted so `recover` can be
/// unit-tested without a real tmux server (the TS mocks `tmux.hasSession`).
pub trait SessionLiveness {
    fn has_session(&self, name: &str) -> bool;

    /// Exit state of the session's active pane. `None` = unknown (default):
    /// callers then treat an existing session as running, never as dead.
    fn pane_exit_info(&self, _name: &str) -> Option<SessionPaneInfo> {
        None
    }

    /// Kill the session if its pane is dead (default: no-op).
    fn kill_if_dead(&self, _name: &str) {}
}

impl SessionLiveness for Tmux {
    fn has_session(&self, name: &str) -> bool {
        Tmux::has_session(self, name)
    }

    fn pane_exit_info(&self, name: &str) -> Option<SessionPaneInfo> {
        Tmux::pane_exit_info(self, name)
    }

    fn kill_if_dead(&self, name: &str) {
        self.kill_session_if_dead(name);
    }
}

/// Boot decision for a `not_started` tmux session. A dead pane kept by
/// `remain-on-exit` is NOT running: it becomes `Exited` with the recorded exit
/// reason (and is killed). A missing session keeps the restart slug; an
/// unreadable pane counts as running.
fn tmux_not_started_decision(tmux: &dyn SessionLiveness, name: &str) -> SessionLifecycle {
    if !tmux.has_session(name) {
        return lifecycle(LifecycleState::Exited, "daemon-restart-during-spawn");
    }
    match tmux.pane_exit_info(name).filter(|i| i.dead) {
        Some(info) => {
            tmux.kill_if_dead(name);
            lifecycle(LifecycleState::Exited, &describe_exit(&info))
        }
        None => lifecycle(LifecycleState::Working, "recovered-from-not-started"),
    }
}

/// Is a session on the JSON (Rich Chat) channel?
fn session_is_json(session: &SessionRecord) -> bool {
    session.channel == Some(Channel::Json)
}

fn lifecycle(state: LifecycleState, reason: &str) -> SessionLifecycle {
    SessionLifecycle {
        state,
        reason: Some(reason.to_string()),
        last_transition_at: now_iso(),
    }
}

/// JSON-channel boot reconciliation (Decision 11): a session left `working`
/// had its turn killed by the restart -> reconcile to `idle`. A fresh
/// `not_started` JSON session is normal and stays untouched. Returns `None` to
/// leave the state untouched.
///
/// `keep_working` is the dev-sandbox-only `VST_DEV_KEEP_WORKING` switch
/// ([`crate::dev_switch`]): when set, a stored `working` row is left as seeded.
fn recover_json_session(session: &SessionRecord, keep_working: bool) -> Option<SessionLifecycle> {
    if session.lifecycle.state == LifecycleState::Working && !keep_working {
        return Some(lifecycle(LifecycleState::Idle, "json-restart-reconcile"));
    }
    None
}

/// Best-effort identity check before killing a pidfile-recorded PID on boot:
/// read `/proc/<pid>/stat`'s `(comm)` field and confirm it's still one of our
/// own CLI binaries. Returns `true` (proceed with the kill) whenever the check
/// is inconclusive — no `/proc` (non-Linux), unreadable entry — narrowing the
/// blast radius without weakening the sweep's best-effort guarantee.
pub fn verify_pid_is_turn_process(pid: i32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        // No /proc (macOS/BSD) or pid already gone: ask `ps`. Without this the
        // boot sweep would `kill -KILL -<pgid>` ANY process that reused a stale
        // pid from `turn.pids` after a reboot/crash.
        return verify_pid_via_ps(pid);
    };
    // `pid (comm) state ppid …` — comm can contain spaces/parens, so read
    // between the FIRST '(' and the LAST ')' rather than naive splitting.
    let Some(open) = stat.find('(') else {
        return true; // unparseable — don't block the sweep
    };
    let Some(close) = stat.rfind(')') else {
        return true;
    };
    if close <= open {
        return true;
    }
    let comm = &stat[open + 1..close];
    KNOWN_TURN_BINARIES.contains(&comm)
}

/// `ps -o command= -p <pid>` identity check for platforms without `/proc`.
/// Empty output = pid gone (inconclusive → true, like the `/proc` path). A
/// failure to run `ps` at all is also inconclusive. Otherwise the executable —
/// or, for an interpreter-launched script (`/bin/sh …/claude`, `node …/claude`;
/// macOS reports the interpreter as `comm`), the script — must have a known turn
/// binary's basename. Fail closed (false) on a mismatch.
fn verify_pid_via_ps(pid: i32) -> bool {
    let Ok(out) = std::process::Command::new("ps")
        .args(["-o", "command=", "-p", &pid.to_string()])
        .output()
    else {
        return true;
    };
    let cmd = String::from_utf8_lossy(&out.stdout);
    let cmd = cmd.trim();
    if cmd.is_empty() {
        return true;
    }
    cmd.split_whitespace()
        .take(2)
        .map(|tok| tok.rsplit('/').next().unwrap_or(tok))
        .any(|base| KNOWN_TURN_BINARIES.contains(&base))
}

/// Boot-time orphan sweep (Decision 13): a JSON turn child is spawned in its
/// own process group and mirrors its PID to `<dataDir>/turn.pids`. On an
/// unclean restart that child can survive, so before we recover session state
/// we SIGKILL any recorded-but-orphaned turn process groups and delete the
/// stale pidfiles. Best-effort throughout.
pub async fn sweep_orphan_turn_pids(store: &StoreHandle, paths: &Paths) {
    let projects = store.get_all_projects().await;
    let mut pid_files: Vec<PathBuf> = Vec::new();
    for project in &projects {
        for wt in &project.worktrees {
            for s in &wt.sessions {
                if session_is_json(s) {
                    pid_files.push(
                        paths
                            .session_data_dir(&project.id, &wt.id, &s.id)
                            .join("turn.pids"),
                    );
                }
            }
        }
        for s in &project.direct_sessions {
            if session_is_json(s) {
                pid_files.push(
                    paths
                        .direct_session_data_dir(&project.id, &s.id)
                        .join("turn.pids"),
                );
            }
        }
    }
    let vibes = store.get_all_vibes().await;
    for vibe in &vibes {
        for s in &vibe.chats {
            if session_is_json(s) {
                pid_files.push(
                    paths
                        .vibe_session_data_dir(&vibe.id, &s.id)
                        .join("turn.pids"),
                );
            }
        }
    }

    tokio::task::spawn_blocking(move || {
        for pid_file in pid_files {
            if !pid_file.exists() {
                continue;
            }
            if let Ok(content) = std::fs::read_to_string(&pid_file) {
                for line in content.split('\n') {
                    let pid = line.trim().parse::<i32>().unwrap_or(0);
                    if pid <= 1 {
                        continue;
                    }
                    if !verify_pid_is_turn_process(pid) {
                        continue; // PID-reuse guard
                    }
                    // SIGKILL the whole process group (detached turn child).
                    let _ = std::process::Command::new("kill")
                        .arg("-KILL")
                        .arg(format!("-{pid}"))
                        .status();
                }
            }
            let _ = std::fs::remove_file(&pid_file);
        }
    })
    .await
    .ok();
}

/// Boot sweep (runs AFTER `recover_not_started_sessions`): a direct-pty PTY is
/// a child of the daemon process, so it dies on restart and cannot be
/// recovered — mark any non-exited direct-pty worktree session `exited`. JSON
/// sessions are SKIPPED (they have no direct-pty stream).
pub async fn sweep_direct_pty_sessions_on_boot(store: &StoreHandle, _paths: &Paths) {
    let projects = store.get_all_projects().await;
    for project in projects {
        let mut decisions: HashMap<String, SessionLifecycle> = HashMap::new();
        let mut direct_decisions: HashMap<String, SessionLifecycle> = HashMap::new();
        for wt in &project.worktrees {
            for session in &wt.sessions {
                if session_is_json(session) {
                    continue;
                }
                if !session.use_tmux && session.lifecycle.state != LifecycleState::Exited {
                    decisions.insert(
                        session.id.clone(),
                        lifecycle(LifecycleState::Exited, "direct-pty-died-with-daemon"),
                    );
                }
            }
        }
        for session in &project.direct_sessions {
            if session_is_json(session) {
                continue;
            }
            if !session.use_tmux && session.lifecycle.state != LifecycleState::Exited {
                direct_decisions.insert(
                    session.id.clone(),
                    lifecycle(LifecycleState::Exited, "direct-pty-died-with-daemon"),
                );
            }
        }
        if decisions.is_empty() && direct_decisions.is_empty() {
            continue;
        }
        apply_decisions(store, &project.id, decisions, direct_decisions).await;
    }
    for vibe in store.get_all_vibes().await {
        let mut chat_decisions: HashMap<String, SessionLifecycle> = HashMap::new();
        for session in &vibe.chats {
            if session_is_json(session) {
                continue;
            }
            if !session.use_tmux && session.lifecycle.state != LifecycleState::Exited {
                chat_decisions.insert(
                    session.id.clone(),
                    lifecycle(LifecycleState::Exited, "direct-pty-died-with-daemon"),
                );
            }
        }
        if !chat_decisions.is_empty() {
            apply_vibe_decisions(store, &vibe.id, chat_decisions).await;
        }
    }
}

/// Boot-time recovery for sessions stuck at `not_started` after an unclean
/// daemon restart. Kills orphaned JSON turn processes first.
pub async fn recover_not_started_sessions(
    store: &StoreHandle,
    tmux: &dyn SessionLiveness,
    direct_pty: &DirectPtyRegistry,
    paths: &Paths,
) {
    sweep_orphan_turn_pids(store, paths).await;

    let keep_working = crate::dev_switch::keep_working();
    let projects = store.get_all_projects().await;
    for project in projects {
        let mut worktree_decisions: HashMap<String, SessionLifecycle> = HashMap::new();
        let mut direct_decisions: HashMap<String, SessionLifecycle> = HashMap::new();

        // Recover worktree sessions
        for wt in &project.worktrees {
            for session in &wt.sessions {
                if session_is_json(session) {
                    if let Some(decision) = recover_json_session(session, keep_working) {
                        worktree_decisions.insert(session.id.clone(), decision);
                    }
                    continue;
                }
                if session.lifecycle.state != LifecycleState::NotStarted {
                    continue;
                }
                let decision = if !session.use_tmux {
                    // Direct-pty sessions can't survive a restart; the registry
                    // is empty on boot.
                    if direct_pty.has(&session.id) {
                        lifecycle(LifecycleState::Working, "recovered-from-not-started")
                    } else {
                        lifecycle(LifecycleState::Exited, "daemon-restart-during-spawn")
                    }
                } else {
                    tmux_not_started_decision(tmux, &session.tmux_name)
                };
                worktree_decisions.insert(session.id.clone(), decision);
            }
        }

        // Recover direct sessions
        for session in &project.direct_sessions {
            if session_is_json(session) {
                if let Some(decision) = recover_json_session(session, keep_working) {
                    direct_decisions.insert(session.id.clone(), decision);
                }
                continue;
            }
            if session.lifecycle.state != LifecycleState::NotStarted {
                continue;
            }
            let decision = if !session.use_tmux {
                if direct_pty.has(&session.id) {
                    lifecycle(LifecycleState::Working, "recovered-from-not-started")
                } else {
                    lifecycle(LifecycleState::Exited, "daemon-restart-during-spawn")
                }
            } else {
                tmux_not_started_decision(tmux, &session.tmux_name)
            };
            direct_decisions.insert(session.id.clone(), decision);
        }

        if worktree_decisions.is_empty() && direct_decisions.is_empty() {
            continue;
        }
        apply_decisions(store, &project.id, worktree_decisions, direct_decisions).await;
    }
    for vibe in store.get_all_vibes().await {
        let mut chat_decisions: HashMap<String, SessionLifecycle> = HashMap::new();
        for session in &vibe.chats {
            if session_is_json(session) {
                if let Some(decision) = recover_json_session(session, keep_working) {
                    chat_decisions.insert(session.id.clone(), decision);
                }
                continue;
            }
            if session.lifecycle.state != LifecycleState::NotStarted {
                continue;
            }
            let decision = if !session.use_tmux {
                if direct_pty.has(&session.id) {
                    lifecycle(LifecycleState::Working, "recovered-from-not-started")
                } else {
                    lifecycle(LifecycleState::Exited, "daemon-restart-during-spawn")
                }
            } else {
                tmux_not_started_decision(tmux, &session.tmux_name)
            };
            chat_decisions.insert(session.id.clone(), decision);
        }
        if !chat_decisions.is_empty() {
            apply_vibe_decisions(store, &vibe.id, chat_decisions).await;
        }
    }
}

async fn apply_vibe_decisions(
    store: &StoreHandle,
    vibe_id: &str,
    chat_decisions: HashMap<String, SessionLifecycle>,
) {
    let vibe_id = vibe_id.to_string();
    let _ = store
        .mutate_vibe(&vibe_id, move |v| {
            for s in &mut v.chats {
                if let Some(decision) = chat_decisions.get(&s.id) {
                    s.lifecycle = decision.clone();
                }
            }
            Ok(v.clone())
        })
        .await;
}

async fn apply_decisions(
    store: &StoreHandle,
    project_id: &str,
    worktree_decisions: HashMap<String, SessionLifecycle>,
    direct_decisions: HashMap<String, SessionLifecycle>,
) {
    let project_id = project_id.to_string();
    let _ = store
        .mutate_project(&project_id, move |p| {
            for w in &mut p.worktrees {
                for s in &mut w.sessions {
                    if let Some(decision) = worktree_decisions.get(&s.id) {
                        s.lifecycle = decision.clone();
                    }
                }
            }
            for s in &mut p.direct_sessions {
                if let Some(decision) = direct_decisions.get(&s.id) {
                    s.lifecycle = decision.clone();
                }
            }
            Ok(p.clone())
        })
        .await;
}

fn now_iso() -> String {
    let now = std::time::SystemTime::now();
    let secs = now
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    format_iso(secs)
}

fn format_iso(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let rem = unix_secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.000Z")
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json_session(state: LifecycleState) -> SessionRecord {
        SessionRecord {
            id: "s1".into(),
            worktree_id: Some("wt".into()),
            home: vst_types::HomeId::Project("p".into()),
            is_main: false,
            sort_order: 0.0,
            r#type: vst_types::SessionType::Agent,
            mode_id: None,
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: "t".into(),
            use_tmux: false,
            channel: Some(Channel::Json),
            lifecycle: lifecycle(state, "seeded"),
            transcript_ref: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: None,
            pinned_at: None,
            initial_prompt: None,
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            draft_prompt: None,
            draft_config: None,
            parent_session_id: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }

    #[test]
    fn working_json_session_is_demoted_by_default() {
        let d =
            recover_json_session(&json_session(LifecycleState::Working), false).expect("demoted");
        assert_eq!(d.state, LifecycleState::Idle);
        assert_eq!(d.reason.as_deref(), Some("json-restart-reconcile"));
    }

    #[test]
    fn dev_keep_working_leaves_working_untouched() {
        assert!(recover_json_session(&json_session(LifecycleState::Working), true).is_none());
    }

    #[test]
    fn non_working_json_session_is_never_touched() {
        for keep in [false, true] {
            assert!(recover_json_session(&json_session(LifecycleState::Idle), keep).is_none());
        }
    }
}
