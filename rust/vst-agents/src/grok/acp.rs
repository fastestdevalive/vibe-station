//! Grok Rich Chat ACP turn wiring (Decision 2–3).

use std::sync::Arc;

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::{NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, PermissionLevel};

use crate::acp_connection::AcpLaunchSpec;
use crate::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use crate::plugin::{base_event, AcpLaunch, BackgroundedTask, TurnContext, TurnInput};

fn launch_spec(cwd: std::path::PathBuf, permission: PermissionLevel) -> AcpLaunchSpec {
    let args = match permission {
        PermissionLevel::AutoApprove => vec![
            "agent".to_string(),
            "--always-approve".to_string(),
            "--no-leader".to_string(),
            "stdio".to_string(),
        ],
        PermissionLevel::Ask => vec![
            "--permission-mode".to_string(),
            "default".to_string(),
            "agent".to_string(),
            "--no-leader".to_string(),
            "stdio".to_string(),
        ],
    };
    AcpLaunchSpec {
        command: "grok".into(),
        args,
        cwd,
        env: Default::default(),
        initialize_timeout_ms: None,
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    }
}

/// `grok-4.6[effort=high]` → (`grok-4.6`, `Some("high")`).
pub fn split_effort(model: &str) -> (String, Option<String>) {
    let trimmed = model.trim();
    let Some(start) = trimmed.find('[') else {
        return (trimmed.to_string(), None);
    };
    let Some(end) = trimmed.rfind(']') else {
        return (trimmed.to_string(), None);
    };
    if end <= start {
        return (trimmed.to_string(), None);
    }
    let base = trimmed[..start].trim_end();
    let inner = &trimmed[start + 1..end];
    let effort = inner
        .strip_prefix("effort=")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    (base.to_string(), effort)
}

/// The task grok moved to the background, from its `_x.ai/task_backgrounded`
/// notification. grok keeps a `terminal/wait_for_exit` pending on such a
/// terminal too (to notice when it ends), so Stop must be told to spare it.
/// Two forms were captured on 1.0.112:
/// - started in the background (`background_reason: "requested"`): `task_id`
///   is the `terminal/create` id;
/// - a foreground command still running after its `block_until_ms` (30 s by
///   default; `"timeout"`): `task_id` is the tool-call id, so only `command`
///   and `cwd` lead to the terminal ([`ran_command`]).
pub(super) fn backgrounded_task<'a>(
    method: &str,
    params: &'a Value,
) -> Option<BackgroundedTask<'a>> {
    if method != "_x.ai/task_backgrounded" {
        return None;
    }
    let update = params.get("update")?;
    if update.get("sessionUpdate")?.as_str()? != "task_backgrounded" {
        return None;
    }
    Some(BackgroundedTask {
        task_id: update.get("task_id")?.as_str()?,
        command: update.get("command").and_then(Value::as_str),
        cwd: update.get("cwd").and_then(Value::as_str),
    })
}

/// grok's `terminal/create` for a shell command: `/bin/bash -lc <command as
/// one quoted shell word>`, no args. True only when `launch` is that form and
/// the quoted word reads back as exactly `command`. Anything unexpected
/// (another shell, args, an unquoted expansion) is `false`, which leaves the
/// command to be stopped.
pub(super) fn ran_command(launch: &str, args: &[String], command: &str) -> bool {
    args.is_empty()
        && launch
            .strip_prefix("/bin/bash -lc ")
            .and_then(single_shell_word)
            .is_some_and(|word| word == command)
}

/// The literal text of `s` when it is exactly one POSIX shell word made of
/// quoted and plain parts (`'…'`, `"…"`, backslash escapes), as either common
/// quoting style writes it. `None` for anything the shell would split, expand
/// or glob.
fn single_shell_word(s: &str) -> Option<String> {
    let mut word = String::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' => loop {
                match chars.next()? {
                    '\'' => break,
                    c => word.push(c),
                }
            },
            '"' => loop {
                match chars.next()? {
                    '"' => break,
                    '\\' => match chars.next()? {
                        c @ ('$' | '`' | '"' | '\\') => word.push(c),
                        '\n' => {}
                        c => {
                            word.push('\\');
                            word.push(c);
                        }
                    },
                    '$' | '`' => return None,
                    c => word.push(c),
                }
            },
            '\\' => match chars.next()? {
                '\n' => {}
                c => word.push(c),
            },
            c if c.is_whitespace() || "|&;<>()$`*?[#~".contains(c) => return None,
            c => word.push(c),
        }
    }
    Some(word)
}

pub fn grok_launch(ctx: &TurnContext) -> AcpLaunch {
    AcpLaunch {
        spec: launch_spec(ctx.cwd.clone(), ctx.permission),
        enrich: None,
    }
}

pub fn run_turn(
    input: TurnInput,
    ctx: TurnContext,
    cancel: CancellationToken,
) -> mpsc::UnboundedReceiver<NormalizedEvent> {
    let (tx, rx) = mpsc::unbounded_channel();
    let params = RunTurnAcpParams {
        provider: NormalizedEventProvider::Grok,
        launch: grok_launch(&ctx),
        first_turn_session_init: Some(Arc::new(|ctx, acp_id| {
            let mut ev = base_event(
                &ctx.session.id,
                NormalizedEventProvider::Grok,
                NormalizedEventKind::SessionInit,
            );
            ev.agent_chat_id = Some(acp_id.to_string());
            ev
        })),
        build_prompt_blocks: Box::new(|_ctx, input, _system| {
            vec![ContentBlock::Text(TextContent::new(input.message.clone()))]
        }),
        prompt_meta: Some(serde_json::json!({ "promptId": ctx.turn_id })),
        emit_refusal_error: false,
        stuck_turn_idle_ms: None,
        stuck_turn_cancel_grace_ms: None,
    };
    tokio::spawn(run_turn_acp(tx, input, ctx, cancel, params));
    rx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_effort_parses_bracket_form() {
        assert_eq!(
            split_effort("grok-4.6[effort=high]"),
            ("grok-4.6".to_string(), Some("high".to_string()))
        );
        assert_eq!(split_effort("grok-4.6"), ("grok-4.6".to_string(), None));
    }

    #[test]
    fn build_spec_args_are_agent_stdio() {
        assert_eq!(
            launch_spec("/workspace".into(), PermissionLevel::AutoApprove).args,
            ["agent", "--always-approve", "--no-leader", "stdio"]
        );
        assert_eq!(
            launch_spec("/workspace".into(), PermissionLevel::Ask).args,
            [
                "--permission-mode",
                "default",
                "agent",
                "--no-leader",
                "stdio"
            ]
        );
    }

    #[test]
    fn a_requested_background_task_names_its_terminal() {
        let note: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/grok/task-backgrounded.json"
        ))
        .unwrap();
        let method = note["method"].as_str().unwrap();
        let task = backgrounded_task(method, &note["params"]).expect("read");
        assert_eq!(task.task_id, "term-0-1700000000000");
        assert_eq!(task.command, Some("sleep 301"));
        // Other notifications carrying a task id are not it.
        assert_eq!(
            backgrounded_task("_x.ai/session_notification", &note["params"]),
            None
        );
        let mut completed = note["params"].clone();
        completed["update"]["sessionUpdate"] = "task_completed".into();
        assert_eq!(backgrounded_task(method, &completed), None);
    }

    /// The timeout form names a tool call, not a terminal: the captured
    /// `terminal/create` must read back as the notification's command.
    #[test]
    fn a_timed_out_command_leads_to_its_terminal_by_command() {
        let capture: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/grok/task-backgrounded-timeout.json"
        ))
        .unwrap();
        let note = &capture["task_backgrounded"];
        let task = backgrounded_task(note["method"].as_str().unwrap(), &note["params"]).unwrap();
        assert!(task.task_id.starts_with("call-"), "{task:?}");
        let create = &capture["terminal_create"]["params"];
        assert_eq!(task.cwd, create["cwd"].as_str());
        let launch = create["command"].as_str().unwrap();
        assert!(ran_command(launch, &[], task.command.unwrap()));

        // A different or merely similar command, args, or another shell: no.
        assert!(!ran_command(launch, &[], "sleep 9"));
        assert!(!ran_command(launch, &[], "sleep 90"));
        assert!(!ran_command(launch, &["x".into()], task.command.unwrap()));
        assert!(!ran_command(
            "/bin/sh -c 'sleep 90; echo finished-90'",
            &[],
            "sleep 90; echo finished-90"
        ));
    }

    #[test]
    fn the_quoted_command_reads_back_in_either_quoting_style() {
        assert!(ran_command(r"/bin/bash -lc 'it'\''s'", &[], "it's"));
        assert!(ran_command(r#"/bin/bash -lc 'it'"'"'s'"#, &[], "it's"));
        assert!(ran_command(
            r#"/bin/bash -lc "a \"b\" \$c""#,
            &[],
            r#"a "b" $c"#
        ));
        assert!(ran_command("/bin/bash -lc ls", &[], "ls"));
        // Split, expanded or unterminated: never a match.
        assert!(!ran_command("/bin/bash -lc sleep 1", &[], "sleep 1"));
        assert!(!ran_command("/bin/bash -lc sleep 1", &[], "sleep"));
        assert!(!ran_command(r#"/bin/bash -lc "$X""#, &[], "$X"));
        assert!(!ran_command("/bin/bash -lc 'sleep 1", &[], "sleep 1"));
        assert!(!ran_command("/bin/bash -lc *", &[], "*"));
    }

    // Rules `_meta` per session and per establish round: see
    // `tests/json_agent_session_queue.rs`
    // `grok_rules_meta_is_per_session_on_every_establish_round`.
}
