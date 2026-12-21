//! Grok TUI argv and terminal readiness (Decision 4).

use std::path::Path;

use sha2::{Digest, Sha256};
use vst_types::{PaneSnapshot, TerminalReadiness};

use crate::plugin::{ComposePromptInput, ComposePromptResult, LaunchConfig};

pub const TRUST_DIALOG: &str = "Do you trust the contents of this directory?";
pub const READY_SENTINEL: &str = "Shift+Tab:mode";

pub(super) fn initial_chat_id(session_id: &str) -> String {
    let digest = Sha256::digest(format!("vibe-station/grok/terminal/{session_id}"));
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    uuid::Builder::from_custom_bytes(bytes)
        .into_uuid()
        .to_string()
}

/// `--system-prompt-file <path>` when a non-empty system prompt is persisted
/// there. Inline `--rules` would blow tmux's argv limit (full skill + mode
/// context).
pub(super) fn system_prompt_file_args(path: &Path) -> Option<Vec<String>> {
    std::fs::metadata(path)
        .is_ok_and(|m| m.is_file() && m.len() > 0)
        .then(|| {
            vec![
                "--system-prompt-file".to_string(),
                path.to_string_lossy().into_owned(),
            ]
        })
}

/// The start of every TUI command line. Neither launch nor resume passes model
/// flags: grok would save them as the user's defaults, so the model and effort
/// travel in the environment (`config.rs`). `--always-approve` matches Rich
/// Chat (`grok agent --always-approve`) and every other harness's Terminal:
/// vst agents run unattended. grok does not save it (only the opt-in
/// `features.remember_mode` would remember a mode).
fn base_argv() -> Vec<String> {
    ["grok", "--no-auto-update", "--always-approve"]
        .map(String::from)
        .into()
}

/// Fresh launch argv. `sessions.rs` appends the `launch_args` of
/// [`compose_launch_prompt`] (the system prompt file).
pub fn launch_argv(cfg: &LaunchConfig) -> Vec<String> {
    let mut argv = base_argv();
    argv.extend(["--session-id".to_string(), initial_chat_id(&cfg.session.id)]);
    argv
}

/// Resume argv: the system prompt file, then `-r <id>`.
pub fn restore_argv(agent_chat_id: &str, system_prompt_file: &Path) -> Vec<String> {
    let mut argv = base_argv();
    argv.extend(system_prompt_file_args(system_prompt_file).unwrap_or_default());
    argv.extend(["-r".to_string(), agent_chat_id.to_string()]);
    argv
}

/// The system prompt file as extra launch flags, and the task alone as the
/// first message: grok history ids are deterministic, so no verification
/// marker is needed, and one would show up in the imported chat.
pub fn compose_launch_prompt(input: ComposePromptInput) -> ComposePromptResult {
    ComposePromptResult {
        launch_args: system_prompt_file_args(Path::new(&input.system_prompt_file)),
        post_launch_submit: input.task_prompt.is_some(),
        post_launch_input: input.task_prompt,
        ..Default::default()
    }
}

pub fn launch_readiness(pane: &PaneSnapshot) -> TerminalReadiness {
    let body = pane.text.as_str();
    if body.contains(TRUST_DIALOG) {
        return TerminalReadiness::AwaitingApproval;
    }
    if body.contains(READY_SENTINEL) {
        return TerminalReadiness::Ready;
    }
    TerminalReadiness::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    use crate::plugin::{AgentPlugin, LaunchConfig, PluginContext};

    fn sample_cfg() -> LaunchConfig {
        LaunchConfig {
            project: vst_types::ProjectRecord {
                id: "p1".into(),
                absolute_path: "/tmp".into(),
                prefix: "p1".into(),
                is_git: true,
                default_branch: None,
                created_at: "2020-01-01T00:00:00Z".into(),
                hidden: None,
                direct_sessions: vec![],
                direct_session_seq: None,
                worktrees: vec![],
                next_worktree_num: None,
                lsp_enabled: None,
                open_files: vec![],
            },
            ctx: PluginContext {
                cwd: PathBuf::from("/tmp/wt"),
                project_id: "p1".into(),
                worktree: None,
            },
            session: vst_types::SessionRecord {
                id: "sess-1".into(),
                project_id: "p1".into(),
                worktree_id: None,
                is_main: true,
                sort_order: 0.0,
                r#type: vst_types::SessionType::Agent,
                mode_id: None,
                mode_icon: None,
                account_id: None,
                name: None,
                name_source: None,
                tmux_name: "t".into(),
                use_tmux: true,
                channel: None,
                lifecycle: vst_types::SessionLifecycle {
                    state: vst_types::LifecycleState::Idle,
                    reason: None,
                    last_transition_at: "2020-01-01T00:00:00Z".into(),
                },
                transcript_ref: None,
                agent_chat_id: None,
                acp_session_id: None,
                model_override: None,
                pinned_at: None,
                initial_prompt: None,
                draft_prompt: None,
                draft_config: None,
                archived_at: None,
                handoff_summary: None,
                carry_over: None,
                parent_session_id: None,
                superseded_by: None,
                pr: None,
                last_activity_at: None,
                last_line: None,
                last_tool: None,
            },
            daemon_port: 0,
            model: Some("grok-4.6[effort=high]".into()),
            effort: None,
            contributor_mode: None,
            account_dir: None,
        }
    }

    #[test]
    fn trust_dialog_blocks_initial_input_even_if_the_footer_is_visible() {
        let pane = |text| PaneSnapshot {
            text,
            ..Default::default()
        };
        assert_eq!(
            launch_readiness(&pane(format!("{TRUST_DIALOG}\n{READY_SENTINEL}"))),
            TerminalReadiness::AwaitingApproval,
        );
        assert_eq!(
            launch_readiness(&pane(READY_SENTINEL.into())),
            TerminalReadiness::Ready,
        );
    }

    #[test]
    fn fresh_terminal_uses_a_stable_native_session_id() {
        let launch = launch_argv(&sample_cfg());
        let index = launch.iter().position(|arg| arg == "--session-id").unwrap();
        assert_eq!(launch[index + 1], initial_chat_id(&sample_cfg().session.id));
        assert_ne!(launch[index + 1], initial_chat_id("another-session"));
        assert!(uuid::Uuid::parse_str(&launch[index + 1]).is_ok());
    }

    /// `sessions.rs` appends `launch_args` to `get_launch_command`, so the two
    /// together must be one `grok` invocation with no prompt positional.
    #[test]
    fn launch_command_plus_launch_args_is_a_single_invocation() {
        let dir = tempfile::tempdir().unwrap();
        let prompt = dir.path().join("system.md");
        std::fs::write(&prompt, "system rules").unwrap();
        let cfg = sample_cfg();
        let plugin = crate::grok::create_grok_plugin();
        let composed = plugin.compose_launch_prompt(ComposePromptInput {
            launch_cfg: cfg.clone(),
            session_id: cfg.session.id.clone(),
            system_prompt: "system rules".into(),
            system_prompt_file: prompt.to_string_lossy().into_owned(),
            task_prompt: Some("do the task".into()),
        });
        let mut argv = plugin.get_launch_command(&cfg);
        argv.extend(composed.launch_args.expect("system prompt flag"));

        assert_eq!(argv.iter().filter(|a| *a == "grok").count(), 1);
        assert_eq!(argv[..3], ["grok", "--no-auto-update", "--always-approve"]);
        // Every flag after those takes exactly one value.
        for pair in argv[3..].chunks(2) {
            assert_eq!(pair.len(), 2, "{argv:?}");
            assert!(pair[0].starts_with("--"), "{argv:?}");
            assert!(!pair[1].starts_with('-'), "{argv:?}");
        }
        assert_eq!(argv.last().map(String::as_str), prompt.to_str());
        assert!(!argv.iter().any(|a| a == "do the task"));
    }

    #[test]
    fn empty_or_missing_system_prompt_file_adds_no_launch_args() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty.md");
        std::fs::write(&empty, "").unwrap();
        for file in [empty, dir.path().join("missing.md")] {
            let composed =
                crate::grok::create_grok_plugin().compose_launch_prompt(ComposePromptInput {
                    launch_cfg: sample_cfg(),
                    session_id: "s1".into(),
                    system_prompt: "system rules".into(),
                    system_prompt_file: file.to_string_lossy().into_owned(),
                    task_prompt: None,
                });
            assert_eq!(composed.launch_args, None);
        }
    }

    #[test]
    fn model_and_effort_go_in_the_environment_not_on_argv() {
        let cfg = sample_cfg();
        let plugin = crate::grok::create_grok_plugin();
        for argv in [
            plugin.get_launch_command(&cfg),
            super::restore_argv("uuid-1", Path::new("/nonexistent")),
        ] {
            assert!(
                !argv
                    .iter()
                    .any(|a| a == "--model" || a == "--reasoning-effort"),
                "{argv:?}"
            );
        }
        // Skipped when the developer's own file overlay is in play.
        if std::env::var_os("GROK_CONFIG_PATH").is_none() {
            for env in [
                plugin.get_environment(&cfg),
                plugin.acp_model_env("grok-4.6[effort=high]"),
            ] {
                let overlay: serde_json::Value = serde_json::from_str(&env["GROK_CONFIG"]).unwrap();
                assert_eq!(overlay["models"]["default"], "grok-4.6");
                assert_eq!(overlay["models"]["default_reasoning_effort"], "high");
            }
        }
        let unset = LaunchConfig { model: None, ..cfg };
        assert!(plugin.get_environment(&unset).is_empty());
        assert!(plugin.acp_model_env("").is_empty());
    }

    #[test]
    fn launch_and_restore_always_approve() {
        for argv in [
            launch_argv(&sample_cfg()),
            super::restore_argv("uuid-1", Path::new("/nonexistent")),
        ] {
            assert!(argv.iter().any(|a| a == "--always-approve"), "{argv:?}");
        }
    }

    #[test]
    fn restore_ends_with_resume_flag() {
        let argv = super::restore_argv("uuid-1", Path::new("/nonexistent"));
        assert_eq!(argv[argv.len() - 2], "-r");
        assert_eq!(argv[argv.len() - 1], "uuid-1");
        assert!(!argv.iter().any(|a| a == "--rules"));
    }

    #[test]
    fn restore_uses_system_prompt_file_not_inline_rules() {
        let dir = tempfile::tempdir().unwrap();
        let prompt = dir.path().join("p.md");
        std::fs::write(&prompt, "x".repeat(50_000)).unwrap();
        let argv = super::restore_argv("uuid-1", &prompt);
        assert!(argv.iter().any(|a| a == "--system-prompt-file"));
        let path_arg = argv
            .iter()
            .position(|a| a == "--system-prompt-file")
            .map(|i| argv[i + 1].as_str());
        assert_eq!(path_arg, Some(prompt.to_string_lossy().as_ref()));
        assert!(!argv.iter().any(|a| a.len() > 1000));
    }

    #[test]
    fn compose_post_launch_not_on_argv() {
        let cfg = sample_cfg();
        let input = ComposePromptInput {
            launch_cfg: cfg.clone(),
            session_id: "s1".into(),
            system_prompt: String::new(),
            system_prompt_file: "/tmp/p.md".into(),
            task_prompt: Some("secret task".into()),
        };
        let out = compose_launch_prompt(input);
        assert!(out.post_launch_submit);
        assert_eq!(out.post_launch_input.as_deref(), Some("secret task"));
        assert!(!launch_argv(&cfg).iter().any(|a| a == "secret task"));
    }
}
