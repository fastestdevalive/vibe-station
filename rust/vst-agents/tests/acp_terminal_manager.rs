//! Behavior contract for the ACP `terminal/*` manager — ports
//! `daemon/src/__tests__/acpTerminalManager.test.ts` (1.T2).
//!
//! `AcpTerminalManager` is the "host-managed terminal" half of the daemon's
//! ACP client surface: the wrapped CLI backgrounds a shell command and the
//! daemon holds the real child handle so the work survives past any single
//! turn. Spawns via `vst-proc`'s `spawn_child`/`PtyHandle` (the shared
//! subprocess-spawn abstraction the arch predicted), NOT a hand-rolled
//! `tokio::process::Command`.

use agent_client_protocol::schema::v1::CreateTerminalRequest;
use vst_agents::acp_terminal_manager::{
    resolve_exec, AcpTerminalError, TerminalCreateParams, TerminalManager,
};

fn spawn_sleep(mgr: &TerminalManager) -> String {
    mgr.create(
        TerminalCreateParams {
            command: "sleep".into(),
            args: vec!["5".into()],
            cwd: None,
            env: Default::default(),
            output_byte_limit: None,
        },
        "sess-t",
        &vst_types::HomeId::Project("proj-t".into()),
        None,
    )
    .expect("spawn sleep")
}

#[tokio::test]
async fn has_live_terminals_is_true_while_running_false_after_release() {
    let mgr = TerminalManager::default();
    let id = spawn_sleep(&mgr);
    assert!(mgr.has_live_terminals());
    mgr.release(&id);
    assert!(!mgr.has_live_terminals());
}

#[tokio::test]
async fn has_live_terminals_is_false_once_child_exits_on_its_own() {
    let mgr = TerminalManager::default();
    let id = mgr
        .create(
            TerminalCreateParams {
                command: "node".into(),
                args: vec!["-e".into(), "process.exit(0)".into()],
                cwd: None,
                env: Default::default(),
                output_byte_limit: None,
            },
            "sess-t",
            &vst_types::HomeId::Project("proj-t".into()),
            None,
        )
        .expect("spawn");
    let status = tokio::time::timeout(std::time::Duration::from_secs(15), mgr.wait_for_exit(&id))
        .await
        .expect("wait_for_exit should not hang")
        .expect("wait_for_exit should not error");
    assert!(status.exited);
    assert!(!mgr.has_live_terminals());
}

#[tokio::test]
async fn output_returns_buffered_stdout_and_not_truncated_under_limit() {
    let mgr = TerminalManager::default();
    let id = mgr
        .create(
            TerminalCreateParams {
                command: "node".into(),
                args: vec!["-e".into(), "process.stdout.write('hello')".into()],
                cwd: None,
                env: Default::default(),
                output_byte_limit: None,
            },
            "sess-t",
            &vst_types::HomeId::Project("proj-t".into()),
            None,
        )
        .expect("spawn");
    let _ = tokio::time::timeout(std::time::Duration::from_secs(15), mgr.wait_for_exit(&id))
        .await
        .expect("wait_for_exit should not hang")
        .expect("wait_for_exit should not error");
    let out = mgr.output(&id).expect("output for a known terminal");
    assert!(out.output.contains("hello"));
    assert!(!out.truncated);
}

#[tokio::test]
async fn kill_force_stops_a_live_child() {
    let mgr = TerminalManager::default();
    let id = mgr
        .create(
            TerminalCreateParams {
                command: "sleep".into(),
                args: vec!["30".into()],
                cwd: None,
                env: Default::default(),
                output_byte_limit: None,
            },
            "sess-t",
            &vst_types::HomeId::Project("proj-t".into()),
            None,
        )
        .expect("spawn");
    mgr.kill(&id);
    let status = tokio::time::timeout(std::time::Duration::from_secs(15), mgr.wait_for_exit(&id))
        .await
        .expect("wait_for_exit should not hang")
        .expect("wait_for_exit should not error");
    assert!(status.exited);
}

#[tokio::test]
async fn output_on_unknown_terminal_errors() {
    let mgr = TerminalManager::default();
    assert!(mgr.output("nope").is_err());
}

fn params(command: &str, args: &[&str]) -> TerminalCreateParams {
    TerminalCreateParams {
        command: command.into(),
        args: args.iter().map(|a| (*a).to_string()).collect(),
        cwd: None,
        env: Default::default(),
        output_byte_limit: None,
    }
}

/// Create, wait for exit and return the buffered output.
async fn run(mgr: &TerminalManager, p: TerminalCreateParams) -> String {
    let id = mgr
        .create(
            p,
            "sess-t",
            &vst_types::HomeId::Project("proj-t".into()),
            None,
        )
        .expect("spawn");
    tokio::time::timeout(std::time::Duration::from_secs(15), mgr.wait_for_exit(&id))
        .await
        .expect("wait_for_exit should not hang")
        .expect("wait_for_exit should not error");
    mgr.output(&id).expect("known terminal").output
}

/// A scrubbed `terminal/create` request as grok sends it: a whole shell line in
/// `command` and no `args`.
const GROK_SHELL_LINE_REQUEST: &str = r#"{
    "sessionId": "00000000-0000-0000-0000-000000000000",
    "command": "/bin/bash -lc 'echo hi'",
    "env": [{"name": "TERM", "value": "xterm-256color"}],
    "cwd": "/tmp",
    "outputByteLimit": 20000
}"#;

#[tokio::test]
async fn a_shell_line_with_no_args_runs() {
    let request: CreateTerminalRequest =
        serde_json::from_str(GROK_SHELL_LINE_REQUEST).expect("fixture parses");
    let p = TerminalCreateParams {
        command: request.command,
        args: request.args,
        cwd: request.cwd,
        env: request.env.into_iter().map(|v| (v.name, v.value)).collect(),
        output_byte_limit: request.output_byte_limit.map(|l| l as usize),
    };
    assert!(run(&TerminalManager::default(), p).await.contains("hi"));
}

#[tokio::test]
async fn a_shell_line_with_operators_runs() {
    let out = run(&TerminalManager::default(), params("echo a && echo b", &[])).await;
    assert!(out.contains('a') && out.contains('b'), "{out:?}");
}

#[tokio::test]
async fn an_executable_whose_path_holds_a_space_execs_directly() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("my tool");
    std::fs::write(&script, "#!/bin/sh\necho spaced\n").expect("write script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let command = script.to_str().expect("utf-8 path");

    assert_eq!(
        resolve_exec(command, &[], dir.path()),
        (command.to_string(), vec![])
    );
    assert_eq!(
        resolve_exec("my tool", &[], dir.path()),
        ("my tool".to_string(), vec![])
    );
    let out = run(&TerminalManager::default(), params(command, &[])).await;
    assert!(out.contains("spaced"), "{out:?}");
}

#[test]
fn program_with_args_and_bare_programs_pass_through() {
    let cwd = std::path::Path::new("/");
    let args = vec!["-c".to_string(), "echo hi".to_string()];
    assert_eq!(
        resolve_exec("/bin/sh", &args, cwd),
        ("/bin/sh".to_string(), args.clone())
    );
    assert_eq!(resolve_exec("ls", &[], cwd), ("ls".to_string(), vec![]));
}

#[tokio::test]
async fn a_spawn_failure_is_an_error_not_a_panic() {
    let mgr = TerminalManager::default();
    let result = mgr.create(
        params("no-such-binary-xyz", &[]),
        "sess-t",
        &vst_types::HomeId::Project("proj-t".into()),
        None,
    );
    assert!(
        matches!(result, Err(AcpTerminalError::Spawn(_))),
        "{result:?}"
    );
}

#[tokio::test]
async fn wait_for_exit_reports_the_real_exit_code() {
    let mgr = TerminalManager::default();
    let id = mgr
        .create(
            params("sh", &["-c", "exit 3"]),
            "sess-t",
            &vst_types::HomeId::Project("proj-t".into()),
            None,
        )
        .expect("spawn");
    let status = tokio::time::timeout(std::time::Duration::from_secs(15), mgr.wait_for_exit(&id))
        .await
        .expect("wait_for_exit should not hang")
        .expect("wait_for_exit should not error");
    assert_eq!(status.code, Some(3));
    let out = mgr.output(&id).expect("known terminal");
    assert_eq!(out.exit_status, Some(status));
}

#[tokio::test]
async fn the_base_env_reaches_the_child_and_the_request_env_wins() {
    let mgr = TerminalManager::with_base_env([("VST_SESSION".to_string(), "base-a".to_string())]);
    let echo = || params("sh", &["-c", "echo $VST_SESSION"]);
    assert!(run(&mgr, echo()).await.contains("base-a"));

    let mut overriding = echo();
    overriding
        .env
        .insert("VST_SESSION".into(), "request-b".into());
    assert!(run(&mgr, overriding).await.contains("request-b"));

    assert!(!format!("{mgr:?}").contains("base-a"));
}

#[tokio::test]
async fn output_of_fast_commands_is_complete_after_wait() {
    let mgr = TerminalManager::default();
    for i in 0..50 {
        let out = run(&mgr, params("echo", &["hi"])).await;
        assert!(out.contains("hi"), "iteration {i}: {out:?}");
    }
}

/// `kill_awaited` stops only terminals with a `wait_for_exit` in flight (the
/// turn's foreground commands), and the pending wait then resolves.
#[tokio::test]
async fn kill_awaited_stops_waited_terminals_only() {
    let mgr = TerminalManager::default();
    let background = spawn_sleep(&mgr);
    let foreground = spawn_sleep(&mgr);
    assert_eq!(mgr.kill_awaited(), 0, "nothing is waited on yet");

    let waiter = {
        let mgr = mgr.clone();
        let id = foreground.clone();
        tokio::spawn(async move { mgr.wait_for_exit(&id).await })
    };
    // Let the wait register before cancelling.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while mgr.kill_awaited() == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the wait registers");

    let status = tokio::time::timeout(std::time::Duration::from_secs(10), waiter)
        .await
        .expect("the killed command's wait resolves")
        .unwrap()
        .unwrap();
    assert!(status.exited);
    assert!(
        mgr.output(&background).unwrap().exit_status.is_none(),
        "background still runs"
    );
    assert_eq!(mgr.kill_awaited(), 0, "a finished wait no longer counts");
    mgr.release(&background);
}

/// A task named by its command marks its terminal only when exactly one live,
/// unmarked terminal matches; with two alike neither is marked, so Stop would
/// kill both rather than leave the foreground one running.
#[tokio::test]
async fn backgrounding_by_command_needs_exactly_one_match() {
    let mgr = TerminalManager::default();
    let create = |secs: &str| {
        mgr.create(
            params("sleep", &[secs]),
            "sess-t",
            &vst_types::HomeId::Project("proj-t".into()),
            None,
        )
        .expect("spawn")
    };
    let runs = |secs: &'static str| {
        move |l: vst_agents::acp_terminal_manager::TerminalLaunch<'_>| {
            l.command == "sleep" && l.args == [secs.to_string()]
        }
    };
    let a = create("30");
    let b = create("30");
    let c = create("31");
    assert!(!mgr.mark_backgrounded_matching(runs("30")), "two alike");
    assert!(!mgr.mark_backgrounded_matching(runs("32")), "none");
    assert!(mgr.mark_backgrounded_matching(runs("31")), "the only one");
    assert!(
        !mgr.mark_backgrounded_matching(runs("31")),
        "a marked terminal is not a candidate again"
    );

    // Once one of the pair is gone, the other is the only match.
    mgr.kill(&a);
    tokio::time::timeout(std::time::Duration::from_secs(5), mgr.wait_for_exit(&a))
        .await
        .expect("killed")
        .unwrap();
    assert!(mgr.mark_backgrounded_matching(runs("30")));
    assert!(!mgr.mark_backgrounded("call-1"), "not a terminal id");
    for id in [a, b, c] {
        mgr.release(&id);
    }
}
