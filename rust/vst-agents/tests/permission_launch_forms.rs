//! Launch forms for `AskSupport::Supported` cells × {AutoApprove, Ask}.
//!
//! For every `(CliId, Channel)` that declares `AskSupport::Supported`,
//! verifies that AutoApprove and Ask produce distinct, non-bypassing launch /
//! ACP-switch configuration.

mod common;

use vst_agents::plugin::PermissionSwitch;
use vst_agents::registry::{resolve_plugin, SUPPORTED_CLIS};
use vst_types::{AskSupport, Channel, CliId, PermissionLevel};

#[test]
fn supported_cells_have_distinct_ask_and_auto_launch_forms() {
    let mut supported_count = 0usize;

    for cli in SUPPORTED_CLIS {
        let plugin = resolve_plugin(cli);
        for channel in [Channel::Json, Channel::Tmux] {
            match plugin.ask_support(channel) {
                AskSupport::Unsupported { reason } | AskSupport::Pending { reason } => {
                    assert!(
                        !reason.trim().is_empty(),
                        "{cli:?}/{channel:?} Unsupported reason must not be empty"
                    );
                }
                AskSupport::Supported => {
                    supported_count += 1;
                    match channel {
                        Channel::Json => {
                            assert!(
                                plugin.supports_json(),
                                "{cli:?} supports Ask on Json so must support Json"
                            );
                            match plugin.permission_switch() {
                                PermissionSwitch::ConfigOption { id, ask_values, .. } => {
                                    assert!(!id.is_empty());
                                    assert!(
                                        !ask_values.is_empty(),
                                        "{cli:?} ConfigOption must list at least one Ask value"
                                    );
                                }
                                PermissionSwitch::Respawn => {
                                    // Respawn-based harnesses branch in their launch spec/config.
                                }
                            }
                        }
                        Channel::Tmux => {
                            let auto_cfg =
                                common::wt_launch("p1", common::make_session("s-auto"), "/tmp/wt");
                            let mut ask_cfg =
                                common::wt_launch("p1", common::make_session("s-ask"), "/tmp/wt");
                            ask_cfg.permission = PermissionLevel::Ask;
                            let auto_composed = plugin.compose_launch_prompt(
                                vst_agents::plugin::ComposePromptInput {
                                    system_prompt: String::new(),
                                    task_prompt: None,
                                    session_id: "s-auto".into(),
                                    system_prompt_file: "/tmp/sp.txt".into(),
                                    launch_cfg: auto_cfg.clone(),
                                },
                            );
                            let ask_composed = plugin.compose_launch_prompt(
                                vst_agents::plugin::ComposePromptInput {
                                    system_prompt: String::new(),
                                    task_prompt: None,
                                    session_id: "s-ask".into(),
                                    system_prompt_file: "/tmp/sp.txt".into(),
                                    launch_cfg: ask_cfg.clone(),
                                },
                            );
                            // Env-only harnesses (OpenCode) differ in `get_environment`; it
                            // writes under the data home, so keep that in a temp home.
                            let home = tempfile::tempdir().unwrap();
                            let _guard = vst_agents::home::with_home(home.path().to_path_buf());
                            let env_differs = plugin.get_environment(&auto_cfg)
                                != plugin.get_environment(&ask_cfg);
                            assert!(
                                plugin.get_launch_command(&auto_cfg)
                                    != plugin.get_launch_command(&ask_cfg)
                                    || env_differs
                                    || auto_composed.shell_line != ask_composed.shell_line
                                    || auto_composed.launch_args != ask_composed.launch_args,
                                "{cli:?}/Tmux must differ between AutoApprove and Ask"
                            );
                        }
                        Channel::Pty => unreachable!("only Json and Tmux are iterated"),
                    }
                }
            }
        }
    }

    assert!(
        supported_count >= 11,
        "Claude (Json+Tmux), Codex (Json+Tmux), OpenCode (Json), Grok (Json+Tmux), omp (Tmux), pi (Tmux), and agy (Json+Tmux) should be Supported"
    );
    assert_eq!(
        resolve_plugin(CliId::Claude).ask_support(Channel::Json),
        AskSupport::Supported
    );
    assert_eq!(
        resolve_plugin(CliId::Claude).ask_support(Channel::Tmux),
        AskSupport::Supported
    );
    assert_eq!(
        resolve_plugin(CliId::Codex).ask_support(Channel::Json),
        AskSupport::Supported
    );
    assert_eq!(
        resolve_plugin(CliId::Codex).ask_support(Channel::Tmux),
        AskSupport::Supported
    );
    assert_eq!(
        resolve_plugin(CliId::Opencode).ask_support(Channel::Json),
        AskSupport::Supported
    );
    // OpenCode Terminal Ask depends on the installed OpenCode (v2 `--standalone`)
    // and is probed in the background: host-dependent, so its table lives in
    // opencode.rs's unit tests (`help_parsing_detects_the_two_capabilities`).
    assert!(matches!(
        resolve_plugin(CliId::Opencode).ask_support(Channel::Pty),
        AskSupport::Unsupported { .. }
    ));
    // Cursor asks for shell but never before a file edit: Unsupported everywhere.
    for channel in [Channel::Json, Channel::Tmux, Channel::Pty] {
        match resolve_plugin(CliId::Cursor).ask_support(channel) {
            AskSupport::Unsupported { reason } => assert!(reason.contains("editing files")),
            other => panic!("cursor Ask must stay Unsupported on {channel:?}, got {other:?}"),
        }
    }
    assert_eq!(
        resolve_plugin(CliId::Grok).ask_support(Channel::Json),
        AskSupport::Supported
    );
    assert_eq!(
        resolve_plugin(CliId::Grok).ask_support(Channel::Tmux),
        AskSupport::Supported
    );
    assert_eq!(
        resolve_plugin(CliId::Omp).ask_support(Channel::Tmux),
        AskSupport::Supported
    );
    // omp Rich Chat Ask depends on the installed omp (>= 19.7.0): host-dependent,
    // so its table lives in omp.rs's unit tests (`rich_chat_ask_needs_omp_19_7_0`).
    assert_eq!(
        resolve_plugin(CliId::Pi).ask_support(Channel::Tmux),
        AskSupport::Supported
    );
    assert!(matches!(
        resolve_plugin(CliId::Pi).ask_support(Channel::Json),
        AskSupport::Unsupported { .. }
    ));
    assert_eq!(
        resolve_plugin(CliId::Agy).ask_support(Channel::Tmux),
        AskSupport::Supported
    );
    // agy Rich Chat Ask: Supported with a visible caveat (shell commands only).
    assert_eq!(
        resolve_plugin(CliId::Agy).ask_support(Channel::Json),
        AskSupport::Supported
    );
    assert!(resolve_plugin(CliId::Agy)
        .ask_caveat(Channel::Json)
        .is_some());
    assert!(resolve_plugin(CliId::Agy)
        .ask_caveat(Channel::Tmux)
        .is_none());

    // OpenCode Respawn launch form: rendered config differs between AutoApprove and Ask.
    let auto_cfg: serde_json::Value = serde_json::from_str(
        &vst_agents::opencode_config::render_config(&[], None, PermissionLevel::AutoApprove),
    )
    .unwrap();
    let ask_cfg: serde_json::Value = serde_json::from_str(
        &vst_agents::opencode_config::render_config(&[], None, PermissionLevel::Ask),
    )
    .unwrap();
    assert_eq!(auto_cfg["permission"]["*"]["*"], "allow");
    assert_eq!(ask_cfg["permission"]["*"]["*"], "ask");
}
