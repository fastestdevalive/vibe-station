//! The MCP access-level gate: what a connected app may send to which agent.
//! No tmux and no CLI: every check here refuses or passes before a pane is read.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tempfile::{tempdir, TempDir};
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::plugin::DEFAULT_COMMAND_PREFIXES;
use vst_agents::skill_resolution::flatten_skill_text;
use vst_proc::tmux::Tmux;
use vst_routes::sessions::mcp_gate::{self, McpCaller, TextKind};
use vst_routes::sessions::SessionRoutes;
use vst_store::mcp::McpSessionRow;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::mcp::McpAccess;
use vst_types::{
    Channel, CliId, HomeId, LifecycleState, PermissionChoice, PermissionLevel, ProjectRecord,
    SessionLifecycle, SessionRecord, SessionType, ToolKind, VibeRecord,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

/// One home for the whole binary: modes are read from `$HOME`.
fn home() {
    static HOME: OnceLock<TempDir> = OnceLock::new();
    HOME.get_or_init(|| {
        let dir = tempdir().unwrap();
        let vst = dir.path().join(".vibe-station");
        std::fs::create_dir_all(&vst).unwrap();
        let modes: Vec<_> = ["claude", "cursor", "agy"]
            .iter()
            .map(|cli| {
                serde_json::json!({
                    "id": cli, "name": cli, "cli": cli, "context": "",
                    "createdAt": "2026-01-01T00:00:00.000Z"
                })
            })
            .collect();
        std::fs::write(
            vst.join("modes.json"),
            serde_json::to_string(&modes).unwrap(),
        )
        .unwrap();
        std::env::set_var("HOME", dir.path());
        dir
    });
}

fn agent(id: &str, mode: &str, channel: Channel) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: HomeId::Project("p1".into()),
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
        is_main: false,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: Some(mode.into()),
        mode_icon: None,
        account_id: None,
        name: Some(id.into()),
        name_source: None,
        tmux_name: format!("vst-mcp-gate-{id}"),
        use_tmux: channel == Channel::Tmux,
        channel: Some(channel),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".into(),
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
    }
}

async fn routes(dir: &TempDir, sessions: Vec<SessionRecord>) -> SessionRoutes {
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    store
        .add_project(ProjectRecord {
            id: "p1".into(),
            prefix: "p1".into(),
            absolute_path: dir.path().to_string_lossy().into_owned(),
            is_git: false,
            default_branch: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            worktrees: vec![],
            direct_sessions: sessions,
            direct_session_seq: None,
            next_worktree_num: None,
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        })
        .await
        .unwrap();
    let tmux = Tmux::with_socket(format!("vst-mcp-gate-{}", std::process::id()));
    SessionRoutes {
        store: store.clone(),
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: tmux.clone(),
        daemon_port: 3999,
        json_unsupported: Arc::new(|_| None),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: Default::default(),
        handoff_timeout: Duration::from_secs(120),
        reset_cancels: Default::default(),
        terminal_delivery: vst_routes::terminal_delivery::build_terminal_delivery(
            store,
            Broadcaster::new(16),
            Arc::new(tmux),
            None,
        ),
        accounts: None,
    }
}

fn app(access: McpAccess) -> McpCaller {
    McpCaller {
        client_id: "c1".into(),
        client_name: "Claude".into(),
        access,
    }
}

#[test]
fn text_is_sanitised_guarded_and_delivered_literally() {
    let ask = McpAccess::ControlAsk;
    fn message(access: McpAccess, raw: &str) -> Result<String, String> {
        mcp_gate::prepare_text(access, TextKind::Message, DEFAULT_COMMAND_PREFIXES, raw)
    }

    let clean = message(ask, "a\u{1b}[201~b\rc\u{1b}[Zd").unwrap();
    assert!(
        !clean.contains('\u{1b}') && !clean.contains('\r'),
        "{clean}"
    );
    assert!(message(ask, " \u{1b}\r\n ").is_err());
    assert!(message(ask, &"x".repeat(mcp_gate::MAX_TEXT_CHARS + 1)).is_err());

    // A prompt is a launch argument: no flags, at any level.
    for access in [ask, McpAccess::Full] {
        assert!(
            mcp_gate::prepare_text(access, TextKind::Prompt, &[], " --auto-approve").is_err(),
            "{access:?}"
        );
    }
    // A lone word could be a Terminal CLI's subcommand.
    assert!(mcp_gate::check_launch_prompt(Channel::Tmux, "logout").is_err());
    assert!(mcp_gate::check_launch_prompt(Channel::Json, "logout").is_ok());

    for command in ["!x", "/x", "$ x", "  !x", "\u{200b}/x"] {
        assert!(message(ask, command).is_err(), "{command:?}");
        assert!(message(McpAccess::Full, command).is_ok(), "{command:?}");
    }
    for literal in ["{/x}", "a \\ b {/y z}"] {
        assert_eq!(flatten_skill_text(&message(ask, literal).unwrap()), literal);
    }
}

#[tokio::test]
async fn control_ask_needs_an_agent_set_to_ask_and_running_on_ask() {
    home();
    let dir = tempdir().unwrap();
    let mut draft = agent("draft", "claude", Channel::Json);
    draft.lifecycle.state = LifecycleState::Drafting;
    let mut shell = agent("shell", "claude", Channel::Tmux);
    shell.r#type = SessionType::Terminal;
    let routes = routes(
        &dir,
        vec![
            agent("launched-auto", "claude", Channel::Tmux),
            agent("set-auto", "claude", Channel::Tmux),
            agent("both-ask", "claude", Channel::Tmux),
            agent("remembered", "claude", Channel::Json),
            agent("partial", "agy", Channel::Json),
            agent("unprovable", "agy", Channel::Tmux),
            agent("pty", "claude", Channel::Pty),
            draft,
            shell,
        ],
    )
    .await;
    let store = routes.store.clone();
    // (agent, stored choice, level it was launched with)
    for (id, choice, launched) in [
        (
            "launched-auto",
            PermissionChoice::Ask,
            Some(PermissionLevel::AutoApprove),
        ),
        (
            "set-auto",
            PermissionChoice::AutoApprove,
            Some(PermissionLevel::Ask),
        ),
        (
            "both-ask",
            PermissionChoice::Ask,
            Some(PermissionLevel::Ask),
        ),
        ("remembered", PermissionChoice::Ask, None),
        ("partial", PermissionChoice::Ask, None),
        (
            "unprovable",
            PermissionChoice::Ask,
            Some(PermissionLevel::Ask),
        ),
    ] {
        store
            .set_session_permission_choice(id, choice)
            .await
            .unwrap();
        if let Some(level) = launched {
            store
                .set_launched_permission_level(id, level)
                .await
                .unwrap();
        }
    }

    for id in ["draft", "shell", "nobody"] {
        assert_eq!(
            mcp_gate::target(&routes, id).await.unwrap_err(),
            mcp_gate::NO_AGENT,
            "{id}"
        );
    }

    let send = |id: &'static str, access| {
        let routes = &routes;
        async move {
            let t = mcp_gate::target(routes, id).await.unwrap();
            mcp_gate::check_send(routes, &app(access), &t).await
        }
    };
    let ask = McpAccess::ControlAsk;
    let err = send("launched-auto", ask).await.unwrap_err();
    assert!(err.contains("needs a restart"), "{err}");
    let err = send("set-auto", ask).await.unwrap_err();
    assert!(err.contains("runs without asking"), "{err}");
    send("both-ask", ask).await.unwrap();
    // Only Claude's Terminal can prove it is ready for input.
    let err = send("unprovable", ask).await.unwrap_err();
    assert!(err.contains("Use a Rich Chat agent"), "{err}");
    send("unprovable", McpAccess::Full).await.unwrap();
    let err = send("partial", ask).await.unwrap_err();
    assert!(err.contains("only asks for some actions"), "{err}");
    send("partial", McpAccess::Full).await.unwrap();
    for access in [ask, McpAccess::Full] {
        assert_eq!(
            send("pty", access).await.unwrap_err(),
            mcp_gate::PTY_ONLY_IN_APP
        );
    }
    let err = send("both-ask", McpAccess::Read).await.unwrap_err();
    assert!(err.contains("read-only"), "{err}");

    // Remembered approvals count only for the app that started the agent.
    send("remembered", ask).await.unwrap();
    store
        .add_allowed_kind("remembered", ToolKind::Execute)
        .await
        .unwrap();
    let err = send("remembered", ask).await.unwrap_err();
    assert!(err.contains("chose to remember"), "{err}");
    let started_by = |client: &str| McpSessionRow {
        session_id: "remembered".into(),
        client_id: client.into(),
        client_name: "Claude".into(),
        host_kind: None,
        created_at: 1,
    };
    store.put_mcp_session(started_by("other")).await.unwrap();
    assert!(send("remembered", ask).await.is_err());
    store.put_mcp_session(started_by("c1")).await.unwrap();
    send("remembered", ask).await.unwrap();
}

/// A Vibe's own level sits above its chats' choice. Missing it would let an
/// app that needs asking agents drive ones that never ask.
#[tokio::test]
async fn a_vibes_level_applies_to_its_chats() {
    home();
    let dir = tempdir().unwrap();
    let routes = routes(&dir, vec![]).await;
    let mut chat = agent("chat", "claude", Channel::Json);
    chat.home = HomeId::Vibe("v1".into());
    // Picked by harness alone, so there is no mode to look up.
    chat.mode_id = None;
    chat.cli = Some(CliId::Claude);
    routes
        .store
        .add_vibe(VibeRecord {
            id: "v1".into(),
            name: "Writing".into(),
            icon: "sparkles".into(),
            folder: dir.path().join("v1").to_string_lossy().into_owned(),
            default_cli: CliId::Claude,
            default_mode_id: None,
            default_model: None,
            pinned_at: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            last_activity_at: None,
            chats: vec![chat],
        })
        .await
        .unwrap();
    let caller = app(McpAccess::ControlAsk);
    let t = mcp_gate::target(&routes, "chat").await.unwrap();
    assert_eq!(mcp_gate::harness(&routes, &t), Some(CliId::Claude));

    for (vibe, allowed) in [
        (PermissionChoice::Ask, true),
        (PermissionChoice::AutoApprove, false),
    ] {
        routes
            .store
            .set_worktree_permission_choice("vibe:v1", vibe)
            .await
            .unwrap();
        let sent = mcp_gate::check_send(&routes, &caller, &t).await;
        assert_eq!(sent.is_ok(), allowed, "{vibe:?}: {sent:?}");
    }
}

#[test]
fn new_agents_start_only_where_they_can_ask() {
    home();
    let plugin = |cli: &str| {
        let mode = vst_routes::modes::resolve_mode(cli).unwrap();
        vst_agents::registry::resolve_plugin(mode.cli)
    };
    let start = |access, cli: &str, default, requested| {
        let plugin = plugin(cli);
        mcp_gate::start_channel(&app(access), plugin.as_ref(), default, requested)
    };
    let inherit = PermissionChoice::Inherit;
    let ask = McpAccess::ControlAsk;

    let plan = start(ask, "claude", Channel::Tmux, inherit).unwrap();
    assert_eq!(
        (plan.channel, plan.choice),
        (Channel::Json, PermissionChoice::Ask)
    );
    // agy's Rich Chat Ask is partial, so Terminal.
    let plan = start(ask, "agy", Channel::Json, inherit).unwrap();
    assert_eq!(plan.channel, Channel::Tmux);
    assert!(start(ask, "cursor", Channel::Json, inherit).is_err());
    assert!(start(ask, "claude", Channel::Json, PermissionChoice::AutoApprove).is_err());
    // Full control keeps the user's default, never a plain PTY.
    let plan = start(McpAccess::Full, "cursor", Channel::Pty, inherit).unwrap();
    assert_eq!((plan.channel, plan.choice), (Channel::Tmux, inherit));
    assert!(start(
        McpAccess::Full,
        "cursor",
        Channel::Tmux,
        PermissionChoice::Ask
    )
    .is_err());
}
