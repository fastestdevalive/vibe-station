//! Behavior contract for the plugin registry + per-plugin pure methods —
//! ports the portable parts of `daemon/src/__tests__/plugins.test.ts`.
//!
//! NOT ported here (out of 04a scope, deferred): the `spawnSession`
//! orchestration tests (`spawn.test.ts`, needs `vst-proc` tmux + context path
//! helpers) and the full-server integration tests (T10.12/T10.13, need
//! `vst-routes`/`vst-store`).

mod common;

use vst_agents::agy::create_agy_plugin;
use vst_agents::claude::create_claude_plugin;
use vst_agents::codex::create_codex_plugin;
use vst_agents::cursor::create_cursor_plugin;
use vst_agents::grok::create_grok_plugin;
use vst_agents::home::with_home;
use vst_agents::omp::create_omp_plugin;
use vst_agents::opencode::create_opencode_plugin;
use vst_agents::paths::Paths;
use vst_agents::pi::create_pi_plugin;
use vst_agents::plugin::{CaptureArgs, CaptureNativeChatIdArgs, ComposePromptInput, RestoreArgs};
use vst_agents::{resolve_plugin, AgentPlugin, CliId};
use vst_types::Channel;

use common::{make_project, make_session, proj_launch, wt_launch};

fn launch_cfg_worktree() -> vst_agents::LaunchConfig {
    wt_launch("p1", make_session("sess-test"), "/tmp/vst-test/wt")
}

fn compose_input(task: Option<&str>) -> ComposePromptInput {
    let mut cfg = launch_cfg_worktree();
    cfg.session.id = "sess-test".into();
    ComposePromptInput {
        system_prompt: "You are helpful".into(),
        task_prompt: task.map(str::to_string),
        session_id: "sess-test".into(),
        system_prompt_file: "/tmp/system-prompt.md".into(),
        launch_cfg: cfg,
    }
}

mod resolution {
    use super::*;

    #[test]
    fn resolves_each_cli_to_its_name() {
        assert_eq!(resolve_plugin(CliId::Claude).name(), "claude");
        assert_eq!(resolve_plugin(CliId::Cursor).name(), "cursor");
        assert_eq!(resolve_plugin(CliId::Opencode).name(), "opencode");
        assert_eq!(resolve_plugin(CliId::Agy).name(), "agy");
        assert_eq!(resolve_plugin(CliId::Codex).name(), "codex");
        assert_eq!(resolve_plugin(CliId::Pi).name(), "pi");
        assert_eq!(resolve_plugin(CliId::Grok).name(), "grok");
    }

    #[test]
    fn default_model_matches_plugin_defaults() {
        assert_eq!(resolve_plugin(CliId::Claude).default_model(), "");
        assert_eq!(resolve_plugin(CliId::Cursor).default_model(), "auto");
        assert_eq!(
            resolve_plugin(CliId::Opencode).default_model(),
            "opencode/big-pickle"
        );
        // Empty = agy's own default, never a stale literal.
        assert_eq!(resolve_plugin(CliId::Agy).default_model(), "");
    }

    #[test]
    fn codex_supports_mid_turn_steering() {
        // codex-acp answers `_session/steering` with `injected` mid-turn.
        assert!(resolve_plugin(CliId::Codex).supports_mid_turn_steering());
    }

    #[test]
    fn agy_is_identical_rich_chat_default_tmux() {
        let p = resolve_plugin(CliId::Agy);
        assert_eq!(p.name(), "agy");
        assert!(p.supports_json());
        assert!(p.supports_acp());
        assert!(p.acp_session_id_is_native());
        assert!(p.supports_json_to_terminal_resume());
        assert_eq!(p.default_channel(), Channel::Tmux);
        assert!(!p.supports_mid_turn_steering());
        assert!(p.native_history_importer().is_some());
    }

    #[test]
    fn supported_clis_are_all_resolvable() {
        for cli in vst_agents::SUPPORTED_CLIS {
            let p = resolve_plugin(cli);
            assert!(!p.name().is_empty());
        }
    }

    /// Guards the only callers of the native-id branch in `json_agent_session`:
    /// an `identical`-strategy plugin declares that its ACP session id IS its
    /// own native chat id. agy joins this set; claude/cursor keep the old
    /// `acpSessionId`-first behaviour.
    #[test]
    fn omp_is_native_while_claude_and_cursor_are_not() {
        assert!(create_omp_plugin().acp_session_id_is_native());
        assert!(!create_claude_plugin().acp_session_id_is_native());
        assert!(!create_cursor_plugin().acp_session_id_is_native());
    }
}

mod claude_plugin {
    use super::*;

    #[test]
    fn launch_command_starts_with_claude() {
        assert_eq!(
            create_claude_plugin().get_launch_command(&launch_cfg_worktree())[0],
            "claude"
        );
    }

    #[test]
    fn compose_launch_prompt_with_system_and_task() {
        let result =
            create_claude_plugin().compose_launch_prompt(compose_input(Some("Fix the bug")));
        assert!(result.use_shell);
        let shell_line = result.shell_line.unwrap();
        assert!(shell_line.contains("--dangerously-skip-permissions"));
        assert!(shell_line.contains("--system-prompt"));
        assert!(shell_line.contains("$(cat "));
        assert!(shell_line.contains("/tmp/system-prompt.md"));
        assert!(shell_line.contains("Fix the bug"));
        assert!(!shell_line.contains("VSTPRMT:"));
        assert!(result.post_launch_input.is_none());
    }

    /// Regression: a task prompt containing an apostrophe ("don't") used to be
    /// wrapped in unescaped single quotes, so `sh -lc` hit a syntax error and
    /// the tmux pane died instantly — the agent never started, and resume
    /// (which replays the same initial prompt) died the same way.
    #[test]
    fn compose_launch_prompt_escapes_apostrophe_in_task() {
        let result = create_claude_plugin()
            .compose_launch_prompt(compose_input(Some("we don't need (that)")));
        let shell_line = result.shell_line.unwrap();
        let out = std::process::Command::new("sh")
            .args(["-n", "-c", &shell_line])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "shell line must parse: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(shell_line.contains(r"'we don'\''t need (that)'"));
    }

    #[test]
    fn compose_launch_prompt_no_task() {
        let result = create_claude_plugin().compose_launch_prompt(compose_input(None));
        assert!(result.use_shell);
        let shell_line = result.shell_line.unwrap();
        assert!(shell_line.contains("--dangerously-skip-permissions"));
        assert!(shell_line.contains("--system-prompt"));
        assert!(shell_line.contains("$(cat "));
        assert!(result.post_launch_input.is_none());
        assert!(!shell_line.contains("VSTPRMT:"));
    }

    #[test]
    fn environment_has_claudecode() {
        let env = create_claude_plugin().get_environment(&launch_cfg_worktree());
        assert_eq!(env.get("CLAUDECODE").map(|s| s.as_str()), Some("1"));
        assert_eq!(
            env.get("CLAUDE_CODE_ENTRYPOINT").map(|s| s.as_str()),
            Some("cli")
        );
    }

    #[test]
    fn ready_signal_has_sentinel() {
        let signal = create_claude_plugin().get_ready_signal();
        assert_eq!(signal.sentinel, Some("❯"));
        assert!(signal.fallback_ms >= 10_000);
    }

    #[test]
    fn acp_meta_forwards_model_verbatim() {
        let plugin = create_claude_plugin();

        let meta_sonnet = plugin.acp_meta("sonnet").expect("should have acp_meta");
        assert_eq!(meta_sonnet["claudeCode"]["options"]["model"], "sonnet");
        // The window is the CLI's choice for the model: no forced 1M beta.
        assert!(meta_sonnet["claudeCode"]["options"].get("betas").is_none());

        let meta_explicit = plugin.acp_meta("sonnet[1m]").expect("should have acp_meta");
        assert_eq!(
            meta_explicit["claudeCode"]["options"]["model"],
            "sonnet[1m]"
        );
        assert!(meta_explicit["claudeCode"]["options"]
            .get("betas")
            .is_none());

        let meta_default = plugin.acp_meta("").expect("should have acp_meta");
        assert!(meta_default["claudeCode"]["options"].get("model").is_none());
        assert!(meta_default["claudeCode"]["options"].get("betas").is_none());

        // Non-claude plugins return None
        assert_eq!(create_cursor_plugin().acp_meta("auto"), None);
        assert_eq!(create_opencode_plugin().acp_meta("big-pickle"), None);
        assert_eq!(create_agy_plugin().acp_meta("Gemini 3.1 Pro (High)"), None);
    }

    /// 8.T3: the claude plugin opts into exactly the three raw task SDK messages
    /// (and leaves `options` alone); no other plugin turns an ext notification into a row.
    #[test]
    fn claude_opts_into_raw_task_messages_and_other_plugins_ignore_ext_notifications() {
        let meta = create_claude_plugin().acp_meta("sonnet").unwrap();
        assert_eq!(
            meta["claudeCode"]["emitRawSDKMessages"],
            serde_json::json!([
                {"type": "system", "subtype": "task_started"},
                {"type": "system", "subtype": "task_updated"},
                {"type": "system", "subtype": "task_notification"},
            ])
        );
        assert_eq!(meta["claudeCode"]["options"]["model"], "sonnet");
        assert_eq!(meta["claudeCode"]["emitContextWindow"], true);
        assert!(meta["claudeCode"]["options"].get("betas").is_none());
        let params = serde_json::json!({"sessionId": "s", "message": {
            "type": "system", "subtype": "task_started", "task_id": "t",
            "task_type": "local_bash", "is_backgrounded": true}});
        assert!(create_claude_plugin()
            .acp_ext_notification_event("_claude/sdkMessage", &params)
            .is_some());
        let m = "_claude/sdkMessage";
        assert!(create_cursor_plugin()
            .acp_ext_notification_event(m, &params)
            .is_none());
        assert!(create_opencode_plugin()
            .acp_ext_notification_event(m, &params)
            .is_none());
        assert!(create_agy_plugin()
            .acp_ext_notification_event(m, &params)
            .is_none());
        assert!(create_codex_plugin()
            .acp_ext_notification_event(m, &params)
            .is_none());
        assert!(create_omp_plugin()
            .acp_ext_notification_event(m, &params)
            .is_none());
        assert!(create_pi_plugin()
            .acp_ext_notification_event(m, &params)
            .is_none());
    }

    #[test]
    fn acp_meta_enables_chrome_and_artifacts_for_every_model() {
        let plugin = create_claude_plugin();
        // The empty-model branch (account default) must carry both keys too.
        for model in ["sonnet", ""] {
            let options =
                &plugin.acp_meta(model).expect("should have acp_meta")["claudeCode"]["options"];
            assert!(
                options["extraArgs"]
                    .get("chrome")
                    .is_some_and(serde_json::Value::is_null),
                "extraArgs.chrome must be present and null (boolean flag) for model {model:?}"
            );
            assert_eq!(options["env"]["CLAUDE_CODE_ARTIFACT"], "1");
            assert_eq!(options["env"]["CLAUDE_CODE_ENABLE_TODO_TOOLS"], "1");
        }
    }

    #[test]
    fn opencode_sets_model_over_acp_but_never_an_empty_one() {
        let p = create_opencode_plugin();
        assert_eq!(
            p.acp_initial_config_option("x"),
            Some(("model".to_string(), "x".to_string()))
        );
        assert_eq!(p.acp_initial_config_option(""), None);
        // Plugins without the hook are untouched.
        assert_eq!(create_cursor_plugin().acp_initial_config_option("x"), None);
    }

    #[test]
    fn claude_re_pins_model_over_acp_so_session_load_cannot_drift() {
        let p = create_claude_plugin();
        assert_eq!(
            p.acp_initial_config_option("sonnet"),
            Some(("model".to_string(), "sonnet".to_string()))
        );
        assert_eq!(p.acp_initial_config_option(""), None);
        assert!(p.acp_model_refusal_is_final());
        assert!(!create_opencode_plugin().acp_model_refusal_is_final());
    }

    #[test]
    fn claude_pins_anthropic_model_env_to_the_session_model() {
        let p = create_claude_plugin();
        let env = p.acp_model_env("sonnet");
        assert_eq!(
            env.get("ANTHROPIC_MODEL").map(|s| s.as_str()),
            Some("sonnet")
        );
        assert_eq!(env.len(), 1);
        // No mode model: the user's own env is left alone, not forced.
        assert!(p.acp_model_env("").is_empty());
        // Plugins without the hook add nothing.
        assert!(create_opencode_plugin().acp_model_env("x").is_empty());
        assert!(create_cursor_plugin().acp_model_env("auto").is_empty());
    }

    #[test]
    fn claude_terminal_env_leaves_anthropic_model_to_the_model_flag() {
        // Terminal: `--model` already beats an inherited `ANTHROPIC_MODEL`,
        // and without a mode model the user's env is their default.
        let p = create_claude_plugin();
        let mut cfg = launch_cfg_worktree();
        cfg.model = Some("sonnet".to_string());
        let env = p.get_environment(&cfg);
        assert!(!env.contains_key("ANTHROPIC_MODEL"));
    }

    #[tokio::test]
    async fn restore_command_null_when_no_uuid() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_claude_plugin();
        let session = make_session("s1");
        let result = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/vst-test-cwd",
                cwd: "/tmp/vst-test-cwd",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(result, None);
    }

    /// Seed `<home>/.claude/projects/<slug(cwd)>/<id>.jsonl`.
    fn seed_claude_transcript(home: &std::path::Path, cwd: &str, id: &str) {
        let dir = home
            .join(".claude/projects")
            .join(cwd.replace(['/', '.'], "-"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{id}.jsonl")), "{}\n").unwrap();
    }

    fn claude_restore_id(argv: Option<Vec<String>>) -> Option<String> {
        let argv = argv?;
        let i = argv.iter().position(|a| a == "--resume")?;
        Some(argv[i + 1].clone())
    }

    #[tokio::test]
    async fn restore_command_uses_agent_chat_id_with_a_transcript() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_claude_transcript(home.path(), "/tmp/vst-test-cwd", "known-uuid");
        let plugin = create_claude_plugin();
        let mut session = make_session("s1");
        session.agent_chat_id = Some("known-uuid".into());
        let result = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/vst-test-cwd",
                cwd: "/tmp/vst-test-cwd",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(
            result,
            Some(vec![
                "claude".into(),
                "--resume".into(),
                "known-uuid".into(),
                "--dangerously-skip-permissions".into(),
                "--chrome".into(),
                "--settings".into(),
                "/tmp/vst-test-cwd/.claude/vst-hooks.json".into(),
            ])
        );
    }

    /// The /exit bug: a Terminal claude session has no stored id, so Resume
    /// used to pick the newest transcript in the worktree — a sibling agent's.
    /// It must resume the conversation THIS session's hook recorded instead,
    /// and never a sibling's when nothing was recorded.
    #[tokio::test]
    async fn restore_command_resumes_this_sessions_recorded_conversation_not_the_newest() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        seed_claude_transcript(home.path(), cwd, "own-conversation");
        std::thread::sleep(std::time::Duration::from_millis(20));
        seed_claude_transcript(home.path(), cwd, "sibling-conversation");
        let ids = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("s1"), "own-conversation\n").unwrap();
        let plugin = create_claude_plugin();
        let restore = |sid: &'static str| {
            let plugin = &plugin;
            async move {
                let session = make_session(sid);
                plugin
                    .get_restore_command(RestoreArgs {
                        session: &session,
                        home: &vst_types::SessionHome::Project(make_project("p1")),
                        scope_root: cwd,
                        cwd,
                        model: None,
                        account_dir: None,
                        permission: vst_types::PermissionLevel::AutoApprove,
                    })
                    .await
            }
        };
        assert_eq!(
            claude_restore_id(restore("s1").await).as_deref(),
            Some("own-conversation")
        );
        // Not consumed by restore (capture_chat_id persists + deletes it later).
        assert!(ids.join("s1").exists());
        // Nothing recorded for this session → fresh launch, not the sibling's.
        assert_eq!(restore("s2").await, None);
    }

    /// `claude --resume <id>` with no transcript exits 1 ("No conversation
    /// found"): a stored or recorded id without one must fall through (here to
    /// the stored id that has one, else to a fresh launch), never be resumed.
    #[tokio::test]
    async fn restore_command_skips_ids_without_a_transcript() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        seed_claude_transcript(home.path(), cwd, "stored-live");
        let ids = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&ids).unwrap();
        // Recorded at startup of a run the user quit before chatting.
        std::fs::write(ids.join("s1"), "never-chatted").unwrap();
        let plugin = create_claude_plugin();
        let project = make_project("p1");
        let restore = |stored: &'static str| {
            let plugin = &plugin;
            let project = &project;
            async move {
                let mut session = make_session("s1");
                session.agent_chat_id = Some(stored.into());
                plugin
                    .get_restore_command(RestoreArgs {
                        session: &session,
                        home: &vst_types::SessionHome::Project(project.clone()),
                        scope_root: cwd,
                        cwd,
                        model: None,
                        account_dir: None,
                        permission: vst_types::PermissionLevel::AutoApprove,
                    })
                    .await
            }
        };
        assert_eq!(
            claude_restore_id(restore("stored-live").await).as_deref(),
            Some("stored-live")
        );
        assert_eq!(restore("gone").await, None);
    }

    /// claude's own slug rule differs from ours for some paths (`_`, spaces):
    /// the transcript is still found by id in any project dir.
    #[tokio::test]
    async fn restore_command_finds_the_transcript_under_any_project_slug() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = home.path().join(".claude/projects/-claude-own-slug");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("known-uuid.jsonl"), "{}\n").unwrap();
        let mut session = make_session("s1");
        session.agent_chat_id = Some("known-uuid".into());
        let result = create_claude_plugin()
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/my_project wt",
                cwd: "/tmp/my_project wt",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(claude_restore_id(result).as_deref(), Some("known-uuid"));
    }

    /// Stored id vs hook-recorded id when BOTH have a transcript: the newer
    /// one wins. A stale token file from an earlier terminal run must not beat
    /// the conversation Rich Chat moved the stored id to (json→tty), and a
    /// `/clear` in the pane (recorded id newer) must not resume the old one.
    #[tokio::test]
    async fn restore_command_prefers_the_newer_of_stored_and_recorded() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        let ids = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("s1"), "recorded-id\n").unwrap();
        let restore = || async {
            let mut session = make_session("s1");
            session.agent_chat_id = Some("stored-id".into());
            claude_restore_id(
                create_claude_plugin()
                    .get_restore_command(RestoreArgs {
                        session: &session,
                        home: &vst_types::SessionHome::Project(make_project("p1")),
                        scope_root: cwd,
                        cwd,
                        model: None,
                        account_dir: None,
                        permission: vst_types::PermissionLevel::AutoApprove,
                    })
                    .await,
            )
        };
        // Stale token, Rich Chat wrote the stored conversation since.
        seed_claude_transcript(home.path(), cwd, "recorded-id");
        std::thread::sleep(std::time::Duration::from_millis(20));
        seed_claude_transcript(home.path(), cwd, "stored-id");
        assert_eq!(restore().await.as_deref(), Some("stored-id"));
        // `/clear` in the pane: the hook's new conversation is the newer one.
        std::thread::sleep(std::time::Duration::from_millis(20));
        seed_claude_transcript(home.path(), cwd, "recorded-id");
        assert_eq!(restore().await.as_deref(), Some("recorded-id"));
    }
}

mod claude_hooks {
    use super::*;

    async fn run_hooks(dir: &std::path::Path) {
        create_claude_plugin()
            .setup_workspace_hooks(dir.to_str().unwrap())
            .await;
    }

    #[tokio::test]
    async fn creates_vibe_recorder_and_settings() {
        let dir = tempfile::tempdir().unwrap();
        run_hooks(dir.path()).await;
        let script =
            std::fs::read_to_string(dir.path().join(".claude").join("vibe-recorder.sh")).unwrap();
        assert!(script.contains("VST_SPAWN_TOKEN"));
        assert!(script.contains("jq"));
        assert!(script.contains("agent-chat-ids"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(".claude").join("vibe-recorder.sh"))
                .unwrap()
                .permissions()
                .mode();
            assert_ne!(mode & 0o111, 0);
        }
        let settings_raw =
            std::fs::read_to_string(dir.path().join(".claude").join("vst-hooks.json")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&settings_raw).unwrap();
        let session_start = settings
            .pointer("/hooks/SessionStart")
            .unwrap()
            .as_array()
            .unwrap();
        let expected_cmd = dir
            .path()
            .join(".claude")
            .join("vibe-recorder.sh")
            .to_string_lossy()
            .into_owned();
        let has_recorder = session_start.iter().any(|e| {
            e.get("hooks")
                .and_then(|h| h.as_array())
                .map(|hs| {
                    hs.iter().any(|h| {
                        h.get("command").and_then(|c| c.as_str()) == Some(expected_cmd.as_str())
                    })
                })
                .unwrap_or(false)
        });
        assert!(has_recorder);
    }

    #[tokio::test]
    async fn merges_with_existing_user_hooks() {
        let dir = tempfile::tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let existing =
            r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"my-hook.sh"}]}]}}"#;
        std::fs::write(claude_dir.join("settings.json"), existing).unwrap();
        run_hooks(dir.path()).await;
        let raw = std::fs::read_to_string(claude_dir.join("settings.json")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let hooks = settings
            .pointer("/hooks/SessionStart")
            .unwrap()
            .as_array()
            .unwrap();
        assert_eq!(hooks.len(), 1);
        let has_mine = hooks.iter().any(|e| {
            e.get("hooks")
                .and_then(|h| h.as_array())
                .map(|hs| {
                    hs.iter()
                        .any(|h| h.get("command").and_then(|c| c.as_str()) == Some("my-hook.sh"))
                })
                .unwrap_or(false)
        });
        assert!(has_mine);
        assert!(claude_dir.join("vst-hooks.json").exists());
    }

    #[tokio::test]
    async fn idempotent_no_duplicate_entry() {
        let dir = tempfile::tempdir().unwrap();
        run_hooks(dir.path()).await;
        run_hooks(dir.path()).await;
        let raw =
            std::fs::read_to_string(dir.path().join(".claude").join("vst-hooks.json")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let hooks = settings
            .pointer("/hooks/SessionStart")
            .unwrap()
            .as_array()
            .unwrap();
        let expected_cmd = dir
            .path()
            .join(".claude")
            .join("vibe-recorder.sh")
            .to_string_lossy()
            .into_owned();
        let ours = hooks
            .iter()
            .filter(|e| {
                e.get("hooks")
                    .and_then(|h| h.as_array())
                    .map(|hs| {
                        hs.iter().any(|h| {
                            h.get("command").and_then(|c| c.as_str()) == Some(expected_cmd.as_str())
                        })
                    })
                    .unwrap_or(false)
            })
            .count();
        assert_eq!(ours, 1);
    }

    #[tokio::test]
    async fn writes_vst_command_content() {
        let dir = tempfile::tempdir().unwrap();
        run_hooks(dir.path()).await;
        let content =
            std::fs::read_to_string(dir.path().join(".claude").join("commands").join("vst.md"))
                .unwrap();
        assert!(content.contains("vst agent start-fresh $VST_SESSION"));
        assert!(content.contains("vst agent start-fresh $VST_SESSION --carry=transcript"));
        assert!(content.contains("vst agent switch $VST_SESSION --mode \"<mode>\""));
        assert!(content.contains("--summary-file <path>"));
        assert!(
            !content.contains("vst session"),
            "templates must use `vst agent …`"
        );
        assert!(!content.contains(".vibe-station/HANDOFF.md"));
        assert!(content.contains("vst agent handoff $VST_SESSION"));
        assert!(content.contains("vst agent rename $VST_SESSION \"<name>\""));
        assert!(content.contains("vst worktree rename $VST_WORKTREE \"<name>\""));
        assert!(content.contains("$VST_WORKTREE"));
        assert!(content.contains("isn't part of a worktree"));
        assert!(content.contains("$ARGUMENTS"));
    }

    #[tokio::test]
    async fn vst_command_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        run_hooks(dir.path()).await;
        let first =
            std::fs::read_to_string(dir.path().join(".claude").join("commands").join("vst.md"))
                .unwrap();
        run_hooks(dir.path()).await;
        let second =
            std::fs::read_to_string(dir.path().join(".claude").join("commands").join("vst.md"))
                .unwrap();
        assert_eq!(second, first);
    }
}

mod cursor_plugin {
    use super::*;

    #[test]
    fn compose_launch_prompt_shell_line() {
        let result =
            create_cursor_plugin().compose_launch_prompt(compose_input(Some("Fix the bug")));
        assert!(result.use_shell);
        let shell_line = result.shell_line.unwrap();
        assert!(shell_line.contains("cursor-agent"));
        assert!(shell_line.contains("$("));
        assert!(shell_line.contains("/tmp/system-prompt.md"));
        assert!(shell_line.contains("Fix the bug"));
        assert!(result.launch_args.is_none());
        assert!(result.post_launch_input.is_none());
    }

    #[test]
    fn launch_command_has_force_sandbox_approve_mcps() {
        let cmd = create_cursor_plugin().get_launch_command(&launch_cfg_worktree());
        assert!(cmd.iter().any(|a| a == "--force"));
        assert!(cmd.iter().any(|a| a == "--sandbox"));
        assert!(cmd.iter().any(|a| a == "disabled"));
        assert!(cmd.iter().any(|a| a == "--approve-mcps"));
        assert!(!cmd.iter().any(|a| a == "--print"));
    }

    #[test]
    fn launch_command_resumes_with_agent_chat_id() {
        let mut cfg = launch_cfg_worktree();
        cfg.session.agent_chat_id = Some("uuid-abc".into());
        let cmd = create_cursor_plugin().get_launch_command(&cfg);
        let resume_idx = cmd.iter().position(|a| a == "--resume").unwrap();
        assert_eq!(cmd[resume_idx + 1], "uuid-abc");
    }

    #[test]
    fn launch_command_no_resume_without_agent_chat_id() {
        let cmd = create_cursor_plugin().get_launch_command(&launch_cfg_worktree());
        assert!(!cmd.iter().any(|a| a == "--resume"));
    }

    #[tokio::test]
    async fn restore_command_uses_agent_chat_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_cursor_plugin();
        let mut session = make_session("s1");
        session.agent_chat_id = Some("cursor-uuid-xyz".into());
        let result = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/repos/p1",
                cwd: "/repos/p1",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        let argv = result.expect("some argv");
        assert!(argv.iter().any(|a| a == "--resume"));
        assert!(argv.iter().any(|a| a == "cursor-uuid-xyz"));
        assert!(argv.iter().any(|a| a == "/repos/p1"));
        assert!(!argv.join(" ").contains("undefined"));
    }

    #[tokio::test]
    async fn restore_command_null_without_agent_chat_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_cursor_plugin();
        let session = make_session("s1");
        let result = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/vst-test-cwd-no-chats",
                cwd: "/tmp/vst-test-cwd-no-chats",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(result, None);
    }

    /// Seed `<home>/.cursor/chats/<hash>/<id>/store.db`.
    fn seed_cursor_chat(home: &std::path::Path, hash: &str, id: &str) {
        let dir = home.join(".cursor/chats").join(hash).join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("store.db"), b"").unwrap();
    }

    /// Seed `<home>/.cursor/projects/<slug>/agent-transcripts/<id>/`.
    fn seed_cursor_transcript(home: &std::path::Path, cwd: &str, id: &str) {
        let slug = cwd
            .trim_start_matches('/')
            .replace('.', "")
            .replace('/', "-");
        let dir = home
            .join(".cursor/projects")
            .join(slug)
            .join("agent-transcripts")
            .join(id);
        std::fs::create_dir_all(dir).unwrap();
    }

    async fn cursor_restore_id(session: &vst_types::SessionRecord, cwd: &str) -> Option<String> {
        let argv = create_cursor_plugin()
            .get_restore_command(RestoreArgs {
                session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: cwd,
                cwd,
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await?;
        let i = argv.iter().position(|a| a == "--resume")?;
        Some(argv[i + 1].clone())
    }

    /// Resume must never pick "the newest chat in the workspace" (a sibling
    /// agent's): its own stored id wins over a newer sibling chat, and a
    /// session with nothing stored launches fresh.
    #[tokio::test]
    async fn restore_command_resumes_own_chat_not_the_newest_sibling() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let cwd = "/repos/p1";
        seed_cursor_transcript(home.path(), cwd, "own-chat");
        std::thread::sleep(std::time::Duration::from_millis(20));
        seed_cursor_transcript(home.path(), cwd, "sibling-chat");
        let mut own = make_session("s1");
        own.agent_chat_id = Some("own-chat".into());
        assert_eq!(
            cursor_restore_id(&own, cwd).await.as_deref(),
            Some("own-chat")
        );
        let fresh = make_session("s2");
        assert_eq!(cursor_restore_id(&fresh, cwd).await, None);
    }

    /// A stored chat cursor no longer has (store readable, id absent) is not
    /// resumed; the chat store under `~/.cursor/chats` counts too.
    #[tokio::test]
    async fn restore_command_skips_a_stored_chat_that_is_gone() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_cursor_chat(home.path(), "abc123", "live-chat");
        let mut s = make_session("s1");
        s.agent_chat_id = Some("live-chat".into());
        assert_eq!(
            cursor_restore_id(&s, "/repos/p1").await.as_deref(),
            Some("live-chat")
        );
        s.agent_chat_id = Some("gone-chat".into());
        assert_eq!(cursor_restore_id(&s, "/repos/p1").await, None);
    }

    /// No readable cursor store at all: resume the stored id rather than
    /// silently drop the conversation.
    #[tokio::test]
    async fn restore_command_resumes_stored_chat_when_store_unreadable() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let mut s = make_session("s1");
        s.agent_chat_id = Some("cursor-uuid-xyz".into());
        assert_eq!(
            cursor_restore_id(&s, "/repos/p1").await.as_deref(),
            Some("cursor-uuid-xyz")
        );
    }

    #[test]
    fn direct_context_uses_project_dir_as_workspace() {
        let cfg = proj_launch("p1", make_session("s1"), "/repos/p1");
        let cmd = create_cursor_plugin().get_launch_command(&cfg);
        let ws_idx = cmd.iter().position(|a| a == "--workspace").unwrap();
        assert_eq!(cmd[ws_idx + 1], "/repos/p1");
        assert!(!cmd.join(" ").contains("p1-direct"));
        assert!(!cmd.join(" ").contains("worktrees"));
    }
}

mod cursor_hooks {
    use super::*;

    #[tokio::test]
    async fn writes_vst_command_no_arg_substitution() {
        let dir = tempfile::tempdir().unwrap();
        create_cursor_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let content =
            std::fs::read_to_string(dir.path().join(".cursor").join("commands").join("vst.md"))
                .unwrap();
        assert!(content.contains("vst agent start-fresh $VST_SESSION"));
        assert!(content.contains("vst agent start-fresh $VST_SESSION --carry=transcript"));
        assert!(content.contains("vst agent switch $VST_SESSION --mode \"<mode>\""));
        assert!(content.contains("--summary-file <path>"));
        assert!(
            !content.contains("vst session"),
            "templates must use `vst agent …`"
        );
        assert!(!content.contains(".vibe-station/HANDOFF.md"));
        assert!(content.contains("vst agent handoff $VST_SESSION"));
        assert!(content.contains("vst agent rename $VST_SESSION \"<name>\""));
        assert!(content.contains("vst worktree rename $VST_WORKTREE \"<name>\""));
        assert!(content.contains("isn't part of a worktree"));
        assert!(!content.contains("$ARGUMENTS"));
    }

    #[tokio::test]
    async fn vst_command_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let plugin = create_cursor_plugin();
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let first =
            std::fs::read_to_string(dir.path().join(".cursor").join("commands").join("vst.md"))
                .unwrap();
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let second =
            std::fs::read_to_string(dir.path().join(".cursor").join("commands").join("vst.md"))
                .unwrap();
        assert_eq!(second, first);
    }

    #[tokio::test]
    async fn adds_cursor_to_gitignore() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        create_cursor_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let gitignore = std::fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert!(gitignore.lines().any(|l| l.trim() == ".cursor/"));
    }

    #[tokio::test]
    async fn gitignore_not_duplicated() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        let plugin = create_cursor_plugin();
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let gitignore = std::fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        let occurrences = gitignore.lines().filter(|l| l.trim() == ".cursor/").count();
        assert_eq!(occurrences, 1);
    }
}

mod opencode_plugin {
    use super::*;

    #[test]
    fn compose_launch_prompt_task_and_needle_not_system_prompt() {
        let result =
            create_opencode_plugin().compose_launch_prompt(compose_input(Some("Fix the bug")));
        assert!(result.launch_args.is_none());
        let input = result.post_launch_input.expect("post-launch input present");
        assert!(!input.contains("You are helpful"));
        assert!(input.contains("Fix the bug"));
        assert!(input.contains("VSTPRMT:sess-test"));
        assert!(result.post_launch_submit);
    }

    #[tokio::test]
    async fn restore_command_with_agent_chat_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_opencode_plugin();
        let mut session = make_session("s1");
        session.agent_chat_id = Some("ses_abc".into());
        let argv = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/repos/p1",
                cwd: "/repos/p1",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await
            .expect("restore argv");

        // The exact flag set depends on the INSTALLED opencode (v2 dropped the
        // top-level `-m/--model`; see the report linked from
        // `opencode::OpencodeCli`), so assert the invariants every shape
        // shares instead of hardcoding one machine's version. The per-shape
        // exact argv is pinned by unit tests in `vibestation-opencode`'s
        // `opencode.rs`, which don't need a live binary.
        assert_eq!(argv.first().map(String::as_str), Some("opencode"));
        assert_eq!(
            &argv[argv.len() - 2..],
            &["--session".to_string(), "ses_abc".to_string()]
        );
        // `-m` at top level is fatal on v2, `--standalone` is fatal on v1 —
        // never both, and never `-m` next to `--standalone`.
        if argv.iter().any(|a| a == "--standalone") {
            assert!(
                !argv.iter().any(|a| a == "-m"),
                "v2 argv must not carry the removed top-level -m: {argv:?}"
            );
        }
    }

    #[tokio::test]
    async fn restore_command_never_combines_standalone_with_the_removed_model_flag() {
        // Guards the exact regression: with a model configured the argv must
        // still be spawnable. On v1 that means `-m <model>`; on v2 it means no
        // `-m` at all (the model travels in OPENCODE_CONFIG); with no probe
        // result at all it means neither (safe fallback).
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_opencode_plugin();
        let mut session = make_session("s1");
        session.agent_chat_id = Some("ses_abc".into());
        let model = "opencode/deepseek-v4.1-flash-free";
        let argv = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/repos/p1",
                cwd: "/repos/p1",
                model: Some(model),
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await
            .expect("restore argv");

        let standalone = argv.iter().any(|a| a == "--standalone");
        let has_model_flag = argv.iter().any(|a| a == "-m");
        assert!(
            !(standalone && has_model_flag),
            "v2 argv must not carry the removed top-level -m: {argv:?}"
        );
        if has_model_flag {
            assert!(
                argv.iter().any(|a| a == model),
                "v1 argv must pass the model: {argv:?}"
            );
        }
    }

    #[tokio::test]
    async fn restore_command_null_without_agent_chat_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_opencode_plugin();
        let session = make_session("s1");
        let result = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/repos/p1",
                cwd: "/repos/p1",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(result, None);
    }

    #[test]
    fn direct_context_config_resolves_to_direct_session_data_dir() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let cfg = proj_launch("p1", make_session("s1"), "/repos/p1");
        let env = create_opencode_plugin().get_environment(&cfg);
        // The plugin derives the path via `Paths::default()` (rooted at
        // `home/.vibe-station`), which respects the home override set above.
        let expected = Paths::default()
            .direct_opencode_config_path("p1", "s1")
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            env.get("OPENCODE_CONFIG").map(|s| s.as_str()),
            Some(expected.as_str())
        );
        assert!(!expected.contains("p1-direct"));
        assert!(!expected.contains("worktrees"));
    }
}

mod opencode_ask_env {
    use super::*;

    #[test]
    fn terminal_env_forces_ask_inline_only_for_ask() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_opencode_plugin();
        let mut cfg = proj_launch("p1", make_session("s1"), "/repos/p1");
        assert!(!plugin
            .get_environment(&cfg)
            .contains_key("OPENCODE_CONFIG_CONTENT"));
        cfg.permission = vst_types::PermissionLevel::Ask;
        let env = plugin.get_environment(&cfg);
        let inline: serde_json::Value =
            serde_json::from_str(&env["OPENCODE_CONFIG_CONTENT"]).unwrap();
        assert_eq!(inline["permission"]["*"]["*"], "ask");
    }
}

mod opencode_hooks {
    use super::*;

    /// A terminal-born chat the recorder never saw is found in the account's
    /// store by its launch marker, without waiting out the poll.
    #[tokio::test]
    async fn captures_chat_id_from_the_store_without_a_token_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap().to_string();
        std::fs::create_dir(dir.path().join("opencode")).unwrap();
        let db = rusqlite::Connection::open(dir.path().join("opencode/opencode.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE session_v2 (id TEXT, parent_id TEXT, fork_session_id TEXT, directory TEXT);
             CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER,
                 time_created INTEGER, data TEXT);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_v2 (id, directory) VALUES ('ses_1', ?1)",
            [&root],
        )
        .unwrap();
        let data = serde_json::json!({ "text": "task\n\n<!-- VSTPRMT:s-oc -->" }).to_string();
        db.execute(
            "INSERT INTO session_message VALUES ('m1', 'ses_1', 'user', 0, 1, ?1)",
            [data],
        )
        .unwrap();

        let session = make_session("s-oc");
        let home = vst_types::SessionHome::Project(make_project("p1"));
        let captured = create_opencode_plugin()
            .capture_chat_id(CaptureArgs {
                session: &session,
                home: &home,
                scope_root: &root,
                cwd: &root,
                worktree: None,
                account_dir: Some(dir.path().to_path_buf()),
            })
            .await;
        assert_eq!(captured.as_deref(), Some("ses_1"));

        // A relaunch that lost the id resumes that chat: a fresh TUI would
        // start a second one while the capture still found this one.
        let restore = || {
            create_opencode_plugin().get_restore_command(RestoreArgs {
                session: &session,
                home: &home,
                scope_root: &root,
                cwd: &root,
                model: None,
                account_dir: Some(dir.path().to_path_buf()),
                permission: vst_types::PermissionLevel::AutoApprove,
            })
        };
        let argv = restore().await.expect("restore argv");
        assert!(argv.ends_with(&["--session".to_string(), "ses_1".to_string()]));

        // With the store unreadable an unread token still wins: the capture
        // will read it, so the terminal must resume that chat.
        drop(db);
        std::fs::write(dir.path().join("opencode/opencode.db"), "not a database").unwrap();
        let tokens = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&tokens).unwrap();
        std::fs::write(tokens.join("s-oc"), "ses_token").unwrap();
        let argv = restore().await.expect("restore argv");
        assert!(argv.ends_with(&["--session".to_string(), "ses_token".to_string()]));
    }

    #[tokio::test]
    async fn writes_vst_recorder_plugin() {
        let dir = tempfile::tempdir().unwrap();
        create_opencode_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let content = std::fs::read_to_string(
            dir.path()
                .join(".opencode")
                .join("plugins")
                .join("vst-recorder.ts"),
        )
        .unwrap();
        assert!(content.contains("vst-recorder"));
        assert!(content.contains("session.created"));
        assert!(content.contains("VST_SPAWN_TOKEN"));
    }

    #[tokio::test]
    async fn idempotent_no_rewrite_if_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let plugin = create_opencode_plugin();
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let path = dir
            .path()
            .join(".opencode")
            .join("plugins")
            .join("vst-recorder.ts");
        let mtime_before = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let mtime_after = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(mtime_after, mtime_before);
    }

    #[tokio::test]
    async fn writes_vst_command_with_arg_substitution() {
        let dir = tempfile::tempdir().unwrap();
        create_opencode_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let content =
            std::fs::read_to_string(dir.path().join(".opencode").join("commands").join("vst.md"))
                .unwrap();
        assert!(content.contains("$ARGUMENTS"));
        assert!(content.contains("vst agent start-fresh $VST_SESSION"));
        assert!(content.contains("vst agent start-fresh $VST_SESSION --carry=transcript"));
        assert!(content.contains("vst agent switch $VST_SESSION --mode \"<mode>\""));
        assert!(content.contains("--summary-file <path>"));
        assert!(
            !content.contains("vst session"),
            "templates must use `vst agent …`"
        );
        assert!(!content.contains(".vibe-station/HANDOFF.md"));
        assert!(content.contains("vst agent handoff $VST_SESSION"));
        assert!(content.contains("vst agent rename $VST_SESSION \"<name>\""));
        assert!(content.contains("vst worktree rename $VST_WORKTREE \"<name>\""));
        assert!(content.contains("isn't part of a worktree"));
    }

    #[tokio::test]
    async fn vst_command_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let plugin = create_opencode_plugin();
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let first =
            std::fs::read_to_string(dir.path().join(".opencode").join("commands").join("vst.md"))
                .unwrap();
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let second =
            std::fs::read_to_string(dir.path().join(".opencode").join("commands").join("vst.md"))
                .unwrap();
        assert_eq!(second, first);
    }

    #[tokio::test]
    async fn adds_opencode_to_gitignore() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        create_opencode_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let gitignore = std::fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert!(gitignore.lines().any(|l| l.trim() == ".opencode/"));
    }

    #[tokio::test]
    async fn gitignore_not_duplicated() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        let plugin = create_opencode_plugin();
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        plugin
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let gitignore = std::fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        let occurrences = gitignore
            .lines()
            .filter(|l| l.trim() == ".opencode/")
            .count();
        assert_eq!(occurrences, 1);
    }
}

mod codex_plugin {
    use super::*;

    const LIVE_ID: &str = "01a0ffb0-70ee-7ac0-86ea-d98c15c32eaf";
    const T1: &str = "01a0ffb0-0000-7000-8000-000000000001";
    const T2: &str = "01a0ffb0-0000-7000-8000-000000000002";
    const STALE_ID: &str = "01a0ff4a-8b99-70d2-a7bb-272b461b37c1";

    /// Create the rollout file codex would have written for `id` under `home`.
    fn seed_rollout(home: &std::path::Path, id: &str) {
        let day = home.join(".codex/sessions/2026/01/01");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(
            day.join(format!("rollout-2026-01-01T00-00-00-{id}.jsonl")),
            b"",
        )
        .unwrap();
    }

    #[test]
    fn launch_command_starts_with_codex() {
        assert_eq!(
            create_codex_plugin().get_launch_command(&launch_cfg_worktree())[0],
            "codex"
        );
    }

    #[test]
    fn launch_command_resumes_with_agent_chat_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_rollout(home.path(), LIVE_ID);
        let mut cfg = launch_cfg_worktree();
        cfg.session.agent_chat_id = Some(LIVE_ID.into());
        let cmd = create_codex_plugin().get_launch_command(&cfg);
        let resume_idx = cmd.iter().position(|a| a == "resume").unwrap();
        assert_eq!(cmd[resume_idx + 1], LIVE_ID);
    }

    #[test]
    fn launch_command_and_prompt_skip_resume_when_the_rollout_is_gone() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let mut cfg = launch_cfg_worktree();
        cfg.session.agent_chat_id = Some(STALE_ID.into());
        let cmd = create_codex_plugin().get_launch_command(&cfg);
        assert!(!cmd.iter().any(|a| a == "resume"), "{cmd:?}");
        let mut input = compose_input(Some("task"));
        input.launch_cfg.session.agent_chat_id = Some(STALE_ID.into());
        let line = create_codex_plugin()
            .compose_launch_prompt(input)
            .shell_line
            .unwrap();
        assert!(!line.contains("resume"), "{line}");
    }

    #[test]
    fn launch_command_includes_hook_trust_fresh_and_resume() {
        let fresh = create_codex_plugin().get_launch_command(&launch_cfg_worktree());
        assert!(
            fresh.iter().any(|a| a == "--dangerously-bypass-hook-trust"),
            "fresh launch argv must include --dangerously-bypass-hook-trust: {fresh:?}"
        );
        let bypass_idx = fresh
            .iter()
            .position(|a| a == "--dangerously-bypass-approvals-and-sandbox")
            .unwrap();
        assert_eq!(
            fresh.get(bypass_idx + 1).map(String::as_str),
            Some("--dangerously-bypass-hook-trust"),
            "hook-trust must immediately follow the sandbox-bypass flag"
        );

        let mut cfg = launch_cfg_worktree();
        cfg.session.agent_chat_id = Some("uuid-abc".into());
        let resume = create_codex_plugin().get_launch_command(&cfg);
        assert!(
            resume
                .iter()
                .any(|a| a == "--dangerously-bypass-hook-trust"),
            "resume launch argv must include --dangerously-bypass-hook-trust: {resume:?}"
        );
    }

    #[test]
    fn compose_launch_prompt_shell_line_includes_hook_trust() {
        let result =
            create_codex_plugin().compose_launch_prompt(compose_input(Some("do the thing")));
        let shell_line = result
            .shell_line
            .expect("task prompt must yield a shell line");
        assert!(
            shell_line.contains("--dangerously-bypass-hook-trust"),
            "shell_line must include --dangerously-bypass-hook-trust: {shell_line}"
        );
    }

    #[tokio::test]
    async fn restore_command_uses_agent_chat_id_without_fs() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_rollout(home.path(), LIVE_ID);
        let plugin = create_codex_plugin();
        let mut session = make_session("s1");
        session.agent_chat_id = Some(LIVE_ID.into());
        let result = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/vst-test-cwd",
                cwd: "/tmp/vst-test-cwd",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        let argv = result.expect("restore command must be Some");
        let resume_idx = argv
            .iter()
            .position(|a| a == "resume")
            .expect("must contain resume");
        assert_eq!(argv.get(resume_idx + 1).map(String::as_str), Some(LIVE_ID));
        assert_eq!(
            argv,
            vec![
                "codex".to_string(),
                "--no-daemon".to_string(),
                "--no-alt-screen".to_string(),
                "resume".to_string(),
                LIVE_ID.to_string(),
                "--dangerously-bypass-approvals-and-sandbox".to_string(),
                "--dangerously-bypass-hook-trust".to_string(),
                "-c".to_string(),
                "hooks.SessionStart=[{hooks=[{type=\"command\",command=\"/tmp/vst-test-cwd/.codex/vibe-recorder.sh\"}]}]".to_string(),
                "-c".to_string(),
                "hooks.UserPromptSubmit=[{hooks=[{type=\"command\",command=\"/tmp/vst-test-cwd/.codex/vibe-uploads.sh\"}]}]".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn restore_command_null_without_agent_chat_id_or_fs_match() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_codex_plugin();
        let session = make_session("s1");
        let result = plugin
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/vst-test-cwd",
                cwd: "/tmp/vst-test-cwd",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(result, None);
    }

    #[tokio::test]
    async fn capture_chat_id_reads_and_consumes_the_per_session_token_file() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        let ids = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("s1"), "thread-for-s1\n").unwrap();
        std::fs::write(ids.join("s2"), "thread-for-s2").unwrap();

        let plugin = create_codex_plugin();
        let args = |sid: &str| (make_session(sid), make_project("p1"));
        let (s1, p1) = args("s1");
        let id = plugin
            .capture_chat_id(CaptureArgs {
                session: &s1,
                home: &vst_types::SessionHome::Project(p1.clone()),
                scope_root: cwd,
                cwd,
                worktree: None,
                account_dir: None,
            })
            .await;
        assert_eq!(id.as_deref(), Some("thread-for-s1"));
        assert!(!ids.join("s1").exists(), "token file is consumed");
        // The sibling session in the same worktree keeps ITS id.
        assert!(ids.join("s2").exists());
        let (s2, p2) = args("s2");
        let id2 = plugin
            .capture_chat_id(CaptureArgs {
                session: &s2,
                home: &vst_types::SessionHome::Project(p2.clone()),
                scope_root: cwd,
                cwd,
                worktree: None,
                account_dir: None,
            })
            .await;
        assert_eq!(id2.as_deref(), Some("thread-for-s2"));
        // No token file (hook not run yet) → None, never "the newest rollout".
        let (s3, p3) = args("s3");
        assert_eq!(
            plugin
                .capture_chat_id(CaptureArgs {
                    session: &s3,
                    home: &vst_types::SessionHome::Project(p3.clone()),
                    scope_root: cwd,
                    cwd,
                    worktree: None,
                    account_dir: None,
                })
                .await,
            None
        );
    }

    #[tokio::test]
    async fn restore_command_heals_a_stale_stored_id_from_the_recorded_one() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_rollout(home.path(), LIVE_ID);
        let dir = tempfile::tempdir().unwrap();
        let ids = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("s1"), LIVE_ID).unwrap();
        let mut session = make_session("s1");
        session.agent_chat_id = Some(STALE_ID.into());
        let argv = create_codex_plugin()
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: dir.path().to_str().unwrap(),
                cwd: dir.path().to_str().unwrap(),
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await
            .expect("resumes the recorded conversation");
        let i = argv.iter().position(|a| a == "resume").unwrap();
        assert_eq!(argv[i + 1], LIVE_ID);
    }

    #[tokio::test]
    async fn refresh_chat_id_on_toggle_replaces_only_a_stale_stored_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_rollout(home.path(), LIVE_ID);
        let dir = tempfile::tempdir().unwrap();
        let ids = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("s1"), LIVE_ID).unwrap();
        let refresh = |stored: Option<&str>| {
            let mut session = make_session("s1");
            session.agent_chat_id = stored.map(Into::into);
            let cwd = dir.path().to_str().unwrap().to_string();
            async move {
                create_codex_plugin()
                    .refresh_chat_id_on_toggle(CaptureArgs {
                        session: &session,
                        home: &vst_types::SessionHome::Project(make_project("p1")),
                        scope_root: &cwd,
                        cwd: &cwd,
                        worktree: None,
                        account_dir: None,
                    })
                    .await
            }
        };
        assert_eq!(refresh(Some(STALE_ID)).await.as_deref(), Some(LIVE_ID));
        // live stored id (== recorded) or no stored id: leave it alone
        assert_eq!(refresh(Some(LIVE_ID)).await, None);
        assert_eq!(refresh(None).await, None);
    }

    #[tokio::test]
    async fn restore_command_falls_back_to_fresh_when_the_rollout_is_gone() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_rollout(home.path(), "01a0ffb1-f666-7d93-8d91-513f4e92c16e");
        let mut session = make_session("s1");
        session.agent_chat_id = Some(STALE_ID.into());
        let result = create_codex_plugin()
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/vst-test-cwd",
                cwd: "/tmp/vst-test-cwd",
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(result, None);
    }

    #[tokio::test]
    async fn restore_command_uses_the_recorded_thread_id_of_this_session_only() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_rollout(home.path(), T1);
        seed_rollout(home.path(), T2);
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        let ids = dir.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("s1"), T1).unwrap();
        std::fs::write(ids.join("s2"), T2).unwrap();
        let plugin = create_codex_plugin();
        let resume_id = |sid: &'static str| {
            let plugin = &plugin;
            async move {
                let session = make_session(sid);
                plugin
                    .get_restore_command(RestoreArgs {
                        session: &session,
                        home: &vst_types::SessionHome::Project(make_project("p1")),
                        scope_root: cwd,
                        cwd,
                        model: None,
                        account_dir: None,
                        permission: vst_types::PermissionLevel::AutoApprove,
                    })
                    .await
                    .map(|argv| argv[argv.iter().position(|a| a == "resume").unwrap() + 1].clone())
            }
        };
        assert_eq!(resume_id("s1").await.as_deref(), Some(T1));
        assert_eq!(resume_id("s2").await.as_deref(), Some(T2));
        // Not consumed by restore (capture_chat_id persists + deletes it later).
        assert!(ids.join("s1").exists());
        // No recorded id for this session → fresh launch, not "the newest thread".
        assert_eq!(resume_id("s3").await, None);
    }

    #[tokio::test]
    async fn recorder_script_writes_session_id_from_stdin_json_per_token() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let dir = tempfile::tempdir().unwrap();
        create_codex_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let script = dir.path().join(".codex/vibe-recorder.sh");
        assert!(script.exists());
        let run = |token: Option<&str>, stdin: &str| {
            let mut cmd = Command::new(&script);
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            cmd.env_remove("VST_SPAWN_TOKEN");
            if let Some(t) = token {
                cmd.env("VST_SPAWN_TOKEN", t);
            }
            let mut child = cmd.spawn().unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(stdin.as_bytes())
                .unwrap();
            child.wait().unwrap().success()
        };
        let event = r#"{"session_id":"01a0ff7f-5c61-7740-bfd8-456e36b653c7","cwd":"/x","hook_event_name":"SessionStart","source":"startup"}"#;
        assert!(run(Some("sess-a"), event));
        let file = dir.path().join(".vibe-station/agent-chat-ids/sess-a");
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            "01a0ff7f-5c61-7740-bfd8-456e36b653c7"
        );
        // No token, or no session_id in the payload: exits 0 and writes nothing.
        assert!(run(None, event));
        assert!(run(Some("sess-b"), "{}"));
        assert!(!dir
            .path()
            .join(".vibe-station/agent-chat-ids/sess-b")
            .exists());
    }

    #[tokio::test]
    async fn capture_native_chat_id_prefers_known_agent_chat_id() {
        let plugin = create_codex_plugin();
        let mut session = make_session("s1");
        session.agent_chat_id = Some("known".into());
        let project = make_project("p1");
        let result = plugin
            .capture_native_chat_id(CaptureNativeChatIdArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(project.clone()),
                cwd: "/tmp/vst-test-cwd",
                acp_session_id: "other-acp-id",
                account_dir: None,
            })
            .await;
        assert_eq!(result, Some("known".to_string()));
    }

    #[tokio::test]
    async fn capture_native_chat_id_falls_back_to_acp_session_id() {
        let plugin = create_codex_plugin();
        let session = make_session("s1");
        let project = make_project("p1");
        let result = plugin
            .capture_native_chat_id(CaptureNativeChatIdArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(project.clone()),
                cwd: "/tmp/vst-test-cwd",
                acp_session_id: "acp-abc",
                account_dir: None,
            })
            .await;
        assert_eq!(result, Some("acp-abc".to_string()));
    }

    #[test]
    fn acp_initial_config_option_returns_model_config_pair() {
        assert_eq!(
            create_codex_plugin().acp_initial_config_option("gpt-6-astra"),
            Some(("model".to_string(), "gpt-6-astra".to_string()))
        );
    }

    #[tokio::test]
    async fn setup_workspace_hooks_writes_executable_upload_script() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        create_codex_plugin().setup_workspace_hooks(root).await;
        let script = dir.path().join(".codex/vibe-uploads.sh");
        assert!(script.exists(), ".codex/vibe-uploads.sh should exist");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&script).unwrap().permissions().mode();
            assert_ne!(mode & 0o111, 0, "script should be executable");
        }
        let content = std::fs::read_to_string(&script).unwrap();
        assert!(content.contains("VST_SPAWN_TOKEN"));
        assert!(content.contains("pending-uploads"));
    }

    #[tokio::test]
    async fn setup_workspace_hooks_gitignores_dirs_once() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        let root = dir.path().to_str().unwrap();
        let plugin = create_codex_plugin();
        plugin.setup_workspace_hooks(root).await;
        plugin.setup_workspace_hooks(root).await;
        let gi = std::fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        let count = |s: &str| gi.lines().filter(|l| l.trim() == s).count();
        assert_eq!(count(".codex/"), 1, ".codex/ ignored exactly once");
        assert_eq!(
            count(".vibe-station/"),
            1,
            ".vibe-station/ ignored exactly once"
        );
    }

    #[tokio::test]
    async fn setup_workspace_hooks_does_not_write_hooks_json() {
        // codex resolves the project .codex layer from the main repo root, so a
        // hooks.json in a worktree checkout is dead weight; the hook is passed via -c.
        let dir = tempfile::tempdir().unwrap();
        create_codex_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        assert!(dir.path().join(".codex/vibe-uploads.sh").exists());
        assert!(!dir.path().join(".codex/hooks.json").exists());
    }

    #[test]
    fn launch_command_registers_recorder_and_upload_hooks_via_config_override() {
        let cfg = launch_cfg_worktree();
        let argv = create_codex_plugin().get_launch_command(&cfg);
        let values: Vec<&String> = argv
            .iter()
            .enumerate()
            .filter(|(_, a)| a.as_str() == "-c")
            .map(|(i, _)| &argv[i + 1])
            .collect();
        assert_eq!(values.len(), 2);
        let cwd = cfg.ctx.cwd.to_str().unwrap();
        assert!(values[0].starts_with("hooks.SessionStart=[{hooks=[{type=\"command\",command=\""));
        assert!(values[0].contains(&format!("{cwd}/.codex/vibe-recorder.sh")));
        assert!(
            values[1].starts_with("hooks.UserPromptSubmit=[{hooks=[{type=\"command\",command=\"")
        );
        assert!(values[1].contains(&format!("{cwd}/.codex/vibe-uploads.sh")));
    }

    #[test]
    fn compose_launch_prompt_passes_the_system_prompt_as_developer_instructions_not_user_text() {
        let dir = tempfile::tempdir().unwrap();
        let mut input = compose_input(Some("fix the bug"));
        input.system_prompt = "# Sys \"quoted\"\nline2".into();
        input.system_prompt_file = dir.path().join("system-prompt.md").display().to_string();
        let line = create_codex_plugin()
            .compose_launch_prompt(input)
            .shell_line
            .expect("shell line");
        // Out of band: JSON/TOML-escaped, single-quoted for the shell.
        assert!(
            line.contains(r#"-c "$(cat '"#) && line.contains("developer_instructions.txt"),
            "{line}"
        );
        assert!(!line.contains("Sys"), "prompt must not be inlined: {line}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("developer_instructions.txt")).unwrap(),
            r##"developer_instructions="# Sys \"quoted\"\nline2""##
        );
        // The positional prompt is ONLY the task.
        assert_eq!(
            std::fs::read_to_string(dir.path().join("task_prompt.txt")).unwrap(),
            "fix the bug"
        );
        assert!(!line.contains("combined_prompt"));
    }

    #[test]
    fn compose_launch_prompt_without_a_task_still_installs_the_instructions() {
        let dir = tempfile::tempdir().unwrap();
        let mut input = compose_input(None);
        input.system_prompt_file = dir.path().join("system-prompt.md").display().to_string();
        let line = create_codex_plugin()
            .compose_launch_prompt(input)
            .shell_line
            .expect("shell line");
        assert!(line.contains("developer_instructions.txt"), "{line}");
        assert!(!line.contains("task_prompt"), "{line}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("developer_instructions.txt")).unwrap(),
            "developer_instructions=\"You are helpful\""
        );
    }

    #[test]
    fn compose_launch_prompt_keeps_a_huge_system_prompt_off_the_command_line() {
        let dir = tempfile::tempdir().unwrap();
        let mut input = compose_input(Some("task"));
        input.system_prompt = "x".repeat(60_000);
        input.system_prompt_file = dir.path().join("system-prompt.md").display().to_string();
        let line = create_codex_plugin()
            .compose_launch_prompt(input)
            .shell_line
            .unwrap();
        // tmux rejects commands over ~16 KB; the line must stay small.
        assert!(line.len() < 4_000, "line is {} bytes", line.len());
    }

    #[test]
    fn compose_launch_prompt_shell_line_registers_upload_hook() {
        let out = create_codex_plugin().compose_launch_prompt(compose_input(Some("do the thing")));
        let line = out.shell_line.expect("shell line");
        assert!(line.contains(" -c 'hooks.UserPromptSubmit=[{hooks=[{type=\"command\",command=\""));
        assert!(line.contains(".codex/vibe-uploads.sh"));
        assert!(line.contains(".codex/vibe-recorder.sh"));
    }

    #[tokio::test]
    async fn upload_script_prints_and_deletes_pointers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        create_codex_plugin()
            .setup_workspace_hooks(root.to_str().unwrap())
            .await;
        let script = root.join(".codex/vibe-uploads.sh");

        std::fs::create_dir_all(root.join(".vibe-station/pending-uploads/tok")).unwrap();
        let pointer = root.join(".vibe-station/pending-uploads/tok/u1-a.txt");
        std::fs::write(&pointer, "/tmp/a.txt").unwrap();

        let out = std::process::Command::new("bash")
            .arg(&script)
            .env("VST_SPAWN_TOKEN", "tok")
            .output()
            .unwrap();
        assert!(out.status.success());
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("- /tmp/a.txt"), "stdout: {stdout}");
        assert!(
            !pointer.exists(),
            "pointer should be deleted after printing"
        );

        let pointer2 = root.join(".vibe-station/pending-uploads/tok/u2-b.txt");
        std::fs::write(&pointer2, "/tmp/b.txt").unwrap();
        let out2 = std::process::Command::new("bash")
            .arg(&script)
            .env_remove("VST_SPAWN_TOKEN")
            .output()
            .unwrap();
        assert!(out2.status.success());
        assert!(out2.stdout.is_empty(), "no-token run must print nothing");
        assert!(pointer2.exists(), "no-token run must not delete pointers");
    }
}

mod pi_plugin {
    use super::*;

    /// Seed a pi session file with a user turn under `home`, so pi's
    /// conversation guard (`pi_conversation_started`) reports a started chat.
    fn seed_pi_conversation(home: &std::path::Path, id: &str) {
        let root = home.join(".pi/agent/sessions");
        let dir = root.join("cwd-encoded");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("1700000000_{id}.jsonl")),
            format!(
                "{}\n{}",
                r#"{"type":"session","session":{"id":""}}"#,
                r#"{"type":"message","message":{"role":"user","content":"hi"}}"#
            ),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn setup_workspace_hooks_gitignores_vibe_station_dir() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        create_pi_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        create_pi_plugin()
            .setup_workspace_hooks(dir.path().to_str().unwrap())
            .await;
        let gi = std::fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert_eq!(
            gi.lines().filter(|l| l.trim() == ".vibe-station/").count(),
            1
        );
    }

    #[test]
    fn compose_launch_prompt_delivers_the_system_prompt_with_or_without_a_task() {
        let dir = tempfile::tempdir().unwrap();
        let mk = |task: Option<&str>| {
            let mut input = compose_input(task);
            input.system_prompt = "x".repeat(60_000);
            input.system_prompt_file = dir.path().join("system-prompt.md").display().to_string();
            input.launch_cfg.ctx.cwd = dir.path().to_path_buf();
            create_pi_plugin()
                .compose_launch_prompt(input)
                .shell_line
                .expect("shell line")
        };
        let prompt_file = dir
            .path()
            .join(".vibe-station/pi-system-prompt")
            .join(&compose_input(None).launch_cfg.session.id);
        for line in [mk(None), mk(Some("do it"))] {
            assert!(line.contains("--append-system-prompt '"), "{line}");
            assert!(line.contains(&*prompt_file.to_string_lossy()), "{line}");
            assert!(line.len() < 4_000, "line is {} bytes", line.len());
        }
        assert_eq!(std::fs::read_to_string(&prompt_file).unwrap().len(), 60_000);
        assert!(!mk(None).contains("task_prompt"));
        assert!(mk(Some("do it")).contains("task_prompt.txt"));
    }

    #[tokio::test]
    async fn restore_command_re_passes_the_system_prompt_file() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_pi_conversation(home.path(), "s1");
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        let session = make_session("s1");
        let restore = || async {
            create_pi_plugin()
                .get_restore_command(RestoreArgs {
                    session: &session,
                    home: &vst_types::SessionHome::Project(make_project("p1")),
                    scope_root: cwd,
                    cwd,
                    model: None,
                    account_dir: None,
                    permission: vst_types::PermissionLevel::AutoApprove,
                })
                .await
                .unwrap()
        };
        // No prompt file written yet: nothing to pass.
        assert!(!restore()
            .await
            .iter()
            .any(|a| a == "--append-system-prompt"));
        let file = dir.path().join(".vibe-station/pi-system-prompt/s1");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "sys").unwrap();
        let argv = restore().await;
        let i = argv
            .iter()
            .position(|a| a == "--append-system-prompt")
            .unwrap();
        assert_eq!(argv[i + 1], file.to_string_lossy());
    }

    #[test]
    fn launch_command_starts_with_pi() {
        assert_eq!(
            create_pi_plugin().get_launch_command(&launch_cfg_worktree())[0],
            "pi"
        );
    }

    #[test]
    fn pi_does_not_support_json() {
        assert!(!create_pi_plugin().supports_json());
    }

    #[test]
    fn launch_command_uses_the_vst_session_id_as_the_pi_session_id() {
        let mut cfg = launch_cfg_worktree();
        cfg.session = make_session("sess-own");
        let argv = create_pi_plugin().get_launch_command(&cfg);
        let idx = argv
            .iter()
            .position(|a| a == "--session-id")
            .expect("--session-id");
        assert_eq!(argv[idx + 1], "sess-own");
        // An established chat id wins (same value for sessions created by this code).
        cfg.session.agent_chat_id = Some("established".into());
        let argv = create_pi_plugin().get_launch_command(&cfg);
        let idx = argv.iter().position(|a| a == "--session-id").unwrap();
        assert_eq!(argv[idx + 1], "established");
    }

    #[test]
    fn two_sessions_in_one_worktree_get_distinct_pi_session_ids() {
        let id = |sid: &str| {
            let mut cfg = launch_cfg_worktree();
            cfg.session = make_session(sid);
            let argv = create_pi_plugin().get_launch_command(&cfg);
            let idx = argv.iter().position(|a| a == "--session-id").unwrap();
            argv[idx + 1].clone()
        };
        assert_ne!(id("s1"), id("s2"));
    }

    #[tokio::test]
    async fn capture_chat_id_is_the_vst_session_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        seed_pi_conversation(home.path(), "s1");
        let session = make_session("s1");
        let id = create_pi_plugin()
            .capture_chat_id(CaptureArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: "/tmp/vst-test-cwd",
                cwd: "/tmp/vst-test-cwd",
                worktree: None,
                account_dir: None,
            })
            .await;
        assert_eq!(id.as_deref(), Some("s1"));
    }

    #[tokio::test]
    async fn restore_command_resumes_this_sessions_own_id() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let plugin = create_pi_plugin();
        let restore = |session: vst_types::SessionRecord, model: Option<&'static str>| {
            let plugin = &plugin;
            async move {
                plugin
                    .get_restore_command(RestoreArgs {
                        session: &session,
                        home: &vst_types::SessionHome::Project(make_project("p1")),
                        scope_root: "/tmp/vst-test-cwd",
                        cwd: "/tmp/vst-test-cwd",
                        model,
                        account_dir: None,
                        permission: vst_types::PermissionLevel::AutoApprove,
                    })
                    .await
                    .expect("restore command must be Some")
            }
        };
        seed_pi_conversation(home.path(), "s1");
        assert_eq!(
            restore(make_session("s1"), Some("deepseek-local/m")).await,
            vec![
                "pi".to_string(),
                "--tui-mode".to_string(),
                "regular".to_string(),
                "--session-id".to_string(),
                "s1".to_string(),
                "--approve".to_string(),
                "--model".to_string(),
                "deepseek-local/m".to_string(),
            ]
        );
        let mut known = make_session("s2");
        known.agent_chat_id = Some("established".into());
        seed_pi_conversation(home.path(), "established");
        let argv = restore(known, None).await;
        let idx = argv.iter().position(|a| a == "--session-id").unwrap();
        assert_eq!(argv[idx + 1], "established");
    }
}

mod grok_plugin {
    use super::*;

    #[test]
    fn name_is_grok() {
        assert_eq!(create_grok_plugin().name(), "grok");
        assert_eq!(create_grok_plugin().binary_name(), "grok");
    }

    #[test]
    fn defaults_to_json_and_supports_acp_without_steering() {
        let p = create_grok_plugin();
        assert_eq!(p.default_channel(), Channel::Json);
        assert!(p.supports_json());
        assert!(p.supports_acp());
        assert!(!p.supports_mid_turn_steering());
        assert!(p.acp_session_id_is_native());
    }
}

mod omp_plugin {
    use super::*;

    /// Seed omp's per-session store (`cwd/.vibe-station/omp-sessions/<sid>`) with
    /// one `<ts>_<id>.jsonl` file per `(ts, id, has_user_turn)` entry.
    fn seed_store(cwd: &std::path::Path, sid: &str, entries: &[(&str, &str, bool)]) {
        let dir = cwd.join(".vibe-station/omp-sessions").join(sid);
        std::fs::create_dir_all(&dir).unwrap();
        for (ts, id, has_user_turn) in entries {
            let body = if *has_user_turn {
                format!(
                    "{{\"type\":\"session\",\"id\":\"{id}\"}}\n{{\"type\":\"message\",\"message\":{{\"role\":\"user\",\"content\":\"hi\"}}}}\n"
                )
            } else {
                // Header only (session/new wrote it, no user turn yet).
                "{\"type\":\"session\",\"id\":\"abc\"}\n{\"type\":\"title\"}\n".to_string()
            };
            std::fs::write(dir.join(format!("{ts}_{id}.jsonl")), body).unwrap();
        }
    }

    #[test]
    fn name_is_omp() {
        assert_eq!(create_omp_plugin().name(), "omp");
        assert_eq!(create_omp_plugin().binary_name(), "omp");
    }

    #[test]
    fn defaults_to_json_and_supports_acp_and_steering() {
        let p = create_omp_plugin();
        assert_eq!(p.default_channel(), Channel::Json);
        assert!(p.supports_json());
        assert!(p.supports_acp());
        assert!(p.supports_mid_turn_steering());
        // `identical` identity strategy: the ACP id IS the native resume id, so
        // the tty→json toggle may drop a stale acp_session_id.
        assert!(p.acp_session_id_is_native());
    }

    #[test]
    fn launch_command_pins_store_approval_and_model() {
        // A fresh session (no user turn) launches without `--resume`.
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_path_buf();
        let mut cfg = launch_cfg_worktree();
        cfg.session = make_session("s1");
        cfg.ctx.cwd = cwd.clone();
        cfg.model = Some("deepseek-local/m".into());
        let argv = create_omp_plugin().get_launch_command(&cfg);
        assert_eq!(argv[0], "omp");
        let joined = argv.join(" ");
        assert!(joined.contains("--approval-mode"));
        assert!(joined.contains("yolo"));
        assert!(joined.contains("--allow-home"));
        assert!(joined.contains("--session-dir"));
        let store = cwd
            .join(".vibe-station/omp-sessions/s1")
            .to_string_lossy()
            .into_owned();
        assert!(argv
            .windows(2)
            .any(|w| w[0] == "--session-dir" && w[1] == store));
        assert!(argv
            .windows(2)
            .any(|w| w[0] == "--model" && w[1] == "deepseek-local/m"));
        assert!(!argv.iter().any(|a| a == "--resume"));
    }

    #[test]
    fn launch_command_resumes_an_established_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_path_buf();
        seed_store(&cwd, "s1", &[("1700000000", "conv-1", true)]);
        let mut cfg = launch_cfg_worktree();
        cfg.session = make_session("s1");
        cfg.ctx.cwd = cwd;
        let argv = create_omp_plugin().get_launch_command(&cfg);
        let resume_idx = argv.iter().position(|a| a == "--resume").unwrap();
        assert_eq!(argv[resume_idx + 1], "conv-1");
    }

    #[tokio::test]
    async fn restore_command_none_on_header_only_store() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_path_buf();
        // File exists but holds no user turn (session/new header only) → nothing
        // to resume; the caller falls back to a fresh launch.
        seed_store(&cwd, "s1", &[("1700000000", "abc", false)]);
        let session = make_session("s1");

        let result = create_omp_plugin()
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: cwd.to_str().unwrap(),
                cwd: cwd.to_str().unwrap(),
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await;
        assert_eq!(result, None);
    }

    #[tokio::test]
    async fn restore_command_resumes_with_resume_id_after_a_user_turn() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_path_buf();
        seed_store(&cwd, "s1", &[("1700000000", "conv-9", true)]);
        let session = make_session("s1");
        let argv = create_omp_plugin()
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: cwd.to_str().unwrap(),
                cwd: cwd.to_str().unwrap(),
                model: Some("anthropic/claude"),
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await
            .expect("a user turn must yield a resume command");
        let joined = argv.join(" ");
        assert_eq!(argv[0], "omp", "{argv:?}");
        assert!(joined.contains("--approval-mode") && joined.contains("yolo"));
        assert!(joined.contains("--allow-home"));
        let resume_idx = argv.iter().position(|a| a == "--resume").unwrap();
        assert_eq!(argv[resume_idx + 1], "conv-9");
        let model_idx = argv.iter().position(|a| a == "--model").unwrap();
        assert_eq!(argv[model_idx + 1], "anthropic/claude");
        // No system-prompt file written yet → nothing appended.
        assert!(!joined.contains("--append-system-prompt"));
    }

    /// A session created in Rich Chat never ran `compose_launch_prompt`, so it has
    /// no tty-only prompt copy; the resume must still carry the vst instructions,
    /// via the shared per-session file `omp acp` is launched with.
    #[tokio::test]
    async fn restore_command_passes_the_shared_system_prompt_file() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_path_buf();
        seed_store(&cwd, "s1", &[("1700000000", "conv-9", true)]);
        let session = make_session("s1");
        let shared = vst_agents::paths::Paths::default().direct_system_prompt_path("p1", "s1");
        std::fs::create_dir_all(shared.parent().unwrap()).unwrap();
        std::fs::write(&shared, "vst prompt").unwrap();
        let argv = create_omp_plugin()
            .get_restore_command(RestoreArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: cwd.to_str().unwrap(),
                cwd: cwd.to_str().unwrap(),
                model: None,
                account_dir: None,
                permission: vst_types::PermissionLevel::AutoApprove,
            })
            .await
            .unwrap();
        let idx = argv
            .iter()
            .position(|a| a == "--append-system-prompt")
            .unwrap();
        assert_eq!(argv[idx + 1], shared.to_string_lossy());
    }

    #[tokio::test]
    async fn refresh_chat_id_on_toggle_picks_the_newest_of_two_files() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_path_buf();
        // Two conversations in the same store (a second writer moved omp to a new
        // id); refresh must return the NEWEST by filename timestamp, not mtime.
        seed_store(&cwd, "s1", &[("1000", "old", true), ("2000", "new", true)]);
        let session = make_session("s1");
        let refreshed = create_omp_plugin()
            .refresh_chat_id_on_toggle(CaptureArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: cwd.to_str().unwrap(),
                cwd: cwd.to_str().unwrap(),
                worktree: None,
                account_dir: None,
            })
            .await;
        assert_eq!(refreshed.as_deref(), Some("new"));
    }

    #[test]
    fn compose_launch_prompt_keeps_the_prompt_off_the_command_line() {
        let dir = tempfile::tempdir().unwrap();
        let mut input = compose_input(Some("task"));
        input.system_prompt = "x".repeat(60_000);
        input.system_prompt_file = dir.path().join("system-prompt.md").display().to_string();
        input.launch_cfg.ctx.cwd = dir.path().to_path_buf();
        let line = create_omp_plugin()
            .compose_launch_prompt(input)
            .shell_line
            .expect("shell line");
        // --append-system-prompt is passed the FILE path, keeping the big prompt
        // off tmux's ~16 KB line limit.
        assert!(line.contains("--append-system-prompt '"), "{line}");
        assert!(line.len() < 4_000, "line is {} bytes", line.len());
        assert!(!line.contains("xxxxx"), "{line}");
    }
}

mod chat_id_capture {
    use super::*;

    #[tokio::test]
    async fn claude_capture_chat_id_reads_and_deletes_token_file() {
        let dir = tempfile::tempdir().unwrap();
        let token_file = dir
            .path()
            .join(".vibe-station")
            .join("agent-chat-ids")
            .join("s1");
        std::fs::create_dir_all(token_file.parent().unwrap()).unwrap();
        std::fs::write(&token_file, "captured-uuid\n").unwrap();
        let plugin = create_claude_plugin();
        let session = make_session("s1");
        let id = plugin
            .capture_chat_id(CaptureArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: dir.path().to_str().unwrap(),
                cwd: dir.path().to_str().unwrap(),
                worktree: None,
                account_dir: None,
            })
            .await;
        assert_eq!(id.as_deref(), Some("captured-uuid"));
        assert!(!token_file.exists());
    }

    #[tokio::test]
    async fn claude_capture_chat_id_null_when_no_token_file() {
        let dir = tempfile::tempdir().unwrap();
        let plugin = create_claude_plugin();
        let session = make_session("s1");
        let id = plugin
            .capture_chat_id(CaptureArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: dir.path().to_str().unwrap(),
                cwd: dir.path().to_str().unwrap(),
                worktree: None,
                account_dir: None,
            })
            .await;
        assert_eq!(id, None);
    }

    #[tokio::test]
    async fn claude_setup_writes_vst_hooks_json_and_removes_legacy_settings_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let settings_path = claude_dir.join("settings.json");
        std::fs::write(
            &settings_path,
            serde_json::to_string_pretty(&serde_json::json!({
                "hooks": {
                    "SessionStart": [
                        { "hooks": [{ "type": "command", "command": ".claude/vibe-recorder.sh" }] },
                        { "hooks": [{ "type": "command", "command": "echo user-hook" }] }
                    ],
                    "UserPromptSubmit": [
                        { "hooks": [{ "type": "command", "command": ".claude/vibe-uploads.sh" }] }
                    ]
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let plugin = create_claude_plugin();
        let root = dir.path().to_str().unwrap();
        plugin.setup_workspace_hooks(root).await;
        // Second call is idempotent
        plugin.setup_workspace_hooks(root).await;

        let vst_hooks: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(claude_dir.join("vst-hooks.json")).unwrap(),
        )
        .unwrap();
        let rec_cmd = vst_hooks["hooks"]["SessionStart"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        assert_eq!(
            rec_cmd,
            claude_dir.join("vibe-recorder.sh").to_string_lossy()
        );

        let settings: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&settings_path).unwrap()).unwrap();
        let ss = settings["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(ss.len(), 1);
        assert_eq!(ss[0]["hooks"][0]["command"], "echo user-hook");
        assert!(settings["hooks"].get("UserPromptSubmit").is_none());

        // Non-git scope must NOT create .gitignore
        assert!(!dir.path().join(".gitignore").exists());
    }

    #[tokio::test]
    async fn hook_configs_and_capture_use_scope_root_not_cwd() {
        let mut cfg = wt_launch("p1", make_session("s1"), "/scope/root/apps/web");
        cfg.ctx.scope_root = std::path::PathBuf::from("/scope/root");

        let claude = create_claude_plugin();
        let launch = claude.get_launch_command(&cfg);
        assert!(launch.contains(&"/scope/root/.claude/vst-hooks.json".to_string()));
        let composed = claude.compose_launch_prompt(ComposePromptInput {
            system_prompt: "sys".into(),
            task_prompt: None,
            session_id: "s1".into(),
            system_prompt_file: "/tmp/sp.md".into(),
            launch_cfg: cfg.clone(),
        });
        assert!(composed
            .shell_line
            .unwrap()
            .contains("/scope/root/.claude/vst-hooks.json"));

        let codex = create_codex_plugin();
        let codex_launch = codex.get_launch_command(&cfg);
        assert!(codex_launch
            .iter()
            .any(|a| a.contains("/scope/root/.codex/vibe-recorder.sh")));

        let scope_root = tempfile::tempdir().unwrap();
        let subdir = scope_root.path().join("apps/web");
        std::fs::create_dir_all(&subdir).unwrap();
        let token_dir = scope_root.path().join(".vibe-station/agent-chat-ids");
        std::fs::create_dir_all(&token_dir).unwrap();
        std::fs::write(token_dir.join("s1"), "oc-chat-123\n").unwrap();

        let plugin = create_opencode_plugin();
        let session = make_session("s1");
        let id = plugin
            .capture_chat_id(CaptureArgs {
                session: &session,
                home: &vst_types::SessionHome::Project(make_project("p1")),
                scope_root: scope_root.path().to_str().unwrap(),
                cwd: subdir.to_str().unwrap(),
                worktree: None,
                account_dir: None,
            })
            .await;
        assert_eq!(id.as_deref(), Some("oc-chat-123"));
    }
}
