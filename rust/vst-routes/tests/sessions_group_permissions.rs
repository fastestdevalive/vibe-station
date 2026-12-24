//! Terminal Ask send guard.
//!
//! Only (agent caller + target on Ask + approval prompt on screen) is refused
//! with 409 `AWAITING_APPROVAL`, with no paste and no Enter. Human sends,
//! Auto-approve targets, and Ask targets without a prompt on screen all deliver.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_proc::tmux::{NewSessionOptions, Tmux};
use vst_review::{OutcomeObserver, PaneIo};
use vst_routes::sessions::{ChatRouteError, SessionRoutes};
use vst_routes::terminal_delivery::build_terminal_delivery;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::sessions::InputBody;
use vst_types::{
    Channel, LifecycleState, PermissionChoice, ProjectRecord, SessionLifecycle, SessionNameSource,
    SessionRecord, SessionType,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

struct NoopPane;
impl PaneIo for NoopPane {
    fn list_session_names(&self) -> Option<std::collections::HashSet<String>> {
        None
    }
    fn pane_flags(&self, _: &str) -> Option<vst_proc::tmux::PaneFlags> {
        None
    }
    fn capture(&self, _: &str) -> Result<vst_types::terminal_delivery::PaneSnapshot, String> {
        Err("unused".into())
    }
    fn cancel_mode(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn paste(&self, _: &str, _: &str, _: &str, _: bool) -> Result<(), String> {
        Ok(())
    }
    fn send_enter(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

struct Env {
    _dir: tempfile::TempDir,
    store: StoreHandle,
    routes: SessionRoutes,
    tmux_socket: String,
}

impl Drop for Env {
    fn drop(&mut self) {
        Tmux::with_socket(&self.tmux_socket).kill_server();
    }
}

fn make_session(id: &str, mode_id: &str) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: vst_types::HomeId::Project("p1".into()),
        is_main: false,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: Some(mode_id.into()),
        mode_icon: None,
        account_id: None,
        name: Some(format!("Agent {id}")),
        name_source: Some(SessionNameSource::Auto),
        tmux_name: format!("vst-{id}"),
        use_tmux: true,
        channel: Some(Channel::Tmux),
        lifecycle: SessionLifecycle {
            state: LifecycleState::WaitingForHuman,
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
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
    }
}

async fn setup_env(sessions: Vec<SessionRecord>) -> Env {
    let dir = tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    let project = ProjectRecord {
        id: "p1".into(),
        prefix: "p1".into(),
        absolute_path: dir.path().to_string_lossy().into_owned(),
        is_git: false,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        worktrees: vec![],
        direct_sessions: sessions,
        direct_session_seq: Some(1),
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(project).await.unwrap();

    let bc = Broadcaster::new(64);
    let socket = format!(
        "vst-t9-perm-{}-{}",
        std::process::id(),
        dir.path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .replace('.', "")
    );
    let obs: OutcomeObserver = Arc::new(|_, _| {});
    let routes = SessionRoutes {
        store: store.clone(),
        broadcaster: bc.clone(),
        json_registry: Arc::new(JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: Tmux::with_socket(&socket),
        daemon_port: 3999,
        json_unsupported: Arc::new(|_| None),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: Default::default(),
        handoff_timeout: Duration::from_secs(120),
        reset_cancels: Default::default(),
        terminal_delivery: build_terminal_delivery(
            store.clone(),
            bc,
            Arc::new(NoopPane),
            Some(obs),
        ),
        accounts: None,
    };
    Env {
        _dir: dir,
        store,
        routes,
        tmux_socket: socket,
    }
}

fn spawn_pane_with_text(tmux: &Tmux, tmux_name: &str, cwd: &str, screen_text: &str) {
    // Print the scripted screen, then `cat` so any pasted bytes + Enter echo
    // into the pane (allowing us to assert zero paste/Enter on refusal and
    // actual delivery on allowed sends).
    let escaped = screen_text.replace('\'', "'\\''");
    let cmd = format!("printf '%s\\n' '{escaped}'; exec cat");
    tmux.new_session(&NewSessionOptions {
        name: tmux_name.to_string(),
        cwd: Some(std::path::PathBuf::from(cwd)),
        command: Some(vec!["sh".into(), "-c".into(), cmd]),
        env: HashMap::new(),
        remain_on_exit: false,
    })
    .unwrap();
    std::thread::sleep(Duration::from_millis(150));
}

fn input_body(text: &str) -> InputBody {
    InputBody {
        data: text.to_string(),
        send_enter: Some(true),
        attachment_ids: None,
        queue: None,
    }
}

const APPROVAL_SCREEN: &str =
    "────────────────────────\nDo you want to proceed?\n❯ 1. Yes\n  2. No";
const READY_SCREEN: &str = "────────────────────────\n❯ \n────────────────────────";

#[tokio::test]
async fn terminal_send_guard_four_rows() {
    let home = tempdir().unwrap();
    let vst_dir = home.path().join(".vibe-station");
    std::fs::create_dir_all(&vst_dir).unwrap();
    std::fs::write(
        vst_dir.join("modes.json"),
        serde_json::json!([{
            "id": "claude",
            "name": "claude",
            "cli": "claude",
            "context": "",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "model": null,
            "icon": "claude"
        }])
        .to_string(),
    )
    .unwrap();
    let _home_guard = vst_agents::home::with_home(home.path().to_path_buf());

    let env = setup_env(vec![
        make_session("caller-ask", "claude"),
        make_session("caller-auto", "claude"),
        make_session("target-ask-prompt", "claude"),
        make_session("target-auto-prompt", "claude"),
        make_session("target-ask-ready", "claude"),
    ])
    .await;

    env.store
        .set_session_permission_choice("caller-ask", PermissionChoice::Ask)
        .await
        .unwrap();
    env.store
        .set_session_permission_choice("target-ask-prompt", PermissionChoice::Ask)
        .await
        .unwrap();
    env.store
        .set_session_permission_choice("target-ask-ready", PermissionChoice::Ask)
        .await
        .unwrap();
    // target-auto-prompt stays Inherit (resolves to AutoApprove).
    // A really launched Terminal agent has its launched level on record, and
    // the Ask-to-Auto send check trusts that level (unknown = Auto-approve).
    for (id, level) in [
        ("target-ask-prompt", vst_types::PermissionLevel::Ask),
        ("target-ask-ready", vst_types::PermissionLevel::Ask),
        (
            "target-auto-prompt",
            vst_types::PermissionLevel::AutoApprove,
        ),
    ] {
        env.store
            .set_launched_permission_level(id, level)
            .await
            .unwrap();
    }

    let cwd = env._dir.path().to_string_lossy().into_owned();
    spawn_pane_with_text(
        &env.routes.tmux,
        "vst-target-ask-prompt",
        &cwd,
        APPROVAL_SCREEN,
    );
    spawn_pane_with_text(
        &env.routes.tmux,
        "vst-target-auto-prompt",
        &cwd,
        APPROVAL_SCREEN,
    );
    spawn_pane_with_text(&env.routes.tmux, "vst-target-ask-ready", &cwd, READY_SCREEN);

    // Row 4: Agent caller + target on Ask + approval prompt -> 409 AWAITING_APPROVAL,
    // with NO paste and NO Enter.
    let err = env
        .routes
        .send_session_with_caller(
            "target-ask-prompt",
            input_body("SHOULD_NOT_DELIVER"),
            Some("caller-ask"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(err, ChatRouteError::AwaitingApproval(_)),
        "expected AwaitingApproval, got {err:?}"
    );
    assert_eq!(err.code(), "AWAITING_APPROVAL");
    std::thread::sleep(Duration::from_millis(100));
    let screen = env
        .routes
        .tmux
        .capture_screen(&vst_proc::tmux::exact_pane("vst-target-ask-prompt"))
        .unwrap();
    assert!(
        !screen.contains("SHOULD_NOT_DELIVER"),
        "refused send must not paste into pane: {screen}"
    );

    // Row 1: Person (composer, caller=None) + target on Ask + approval prompt -> delivered.
    env.routes
        .send_session_with_caller("target-ask-prompt", input_body("HUMAN_OK"), None)
        .await
        .expect("human send should succeed even with approval prompt");
    std::thread::sleep(Duration::from_millis(100));
    let screen = env
        .routes
        .tmux
        .capture_screen(&vst_proc::tmux::exact_pane("vst-target-ask-prompt"))
        .unwrap();
    assert!(
        screen.contains("HUMAN_OK"),
        "human send must be pasted into pane: {screen}"
    );

    // Row 2: Agent caller (Auto) + target on Auto + approval prompt -> delivered.
    env.routes
        .send_session_with_caller(
            "target-auto-prompt",
            input_body("AUTO_TARGET_OK"),
            Some("caller-auto"),
        )
        .await
        .expect("agent send to Auto target should succeed");
    std::thread::sleep(Duration::from_millis(100));
    let screen = env
        .routes
        .tmux
        .capture_screen(&vst_proc::tmux::exact_pane("vst-target-auto-prompt"))
        .unwrap();
    assert!(
        screen.contains("AUTO_TARGET_OK"),
        "send to Auto target must be pasted into pane: {screen}"
    );

    // Row 3: Agent caller + target on Ask + NO approval prompt -> delivered.
    env.routes
        .send_session_with_caller(
            "target-ask-ready",
            input_body("NO_PROMPT_OK"),
            Some("caller-ask"),
        )
        .await
        .expect("agent send to Ask target without prompt should succeed");
    std::thread::sleep(Duration::from_millis(100));
    let screen = env
        .routes
        .tmux
        .capture_screen(&vst_proc::tmux::exact_pane("vst-target-ask-ready"))
        .unwrap();
    assert!(
        screen.contains("NO_PROMPT_OK"),
        "send to Ask target without prompt must be pasted into pane: {screen}"
    );
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn inherited_ask_relaunch_and_channel_switch() {
    use vst_agents::registry::resolve_plugin;
    use vst_routes::permission_routes::{validate_relaunch_permissions, PermissionRouteError};
    use vst_routes::sessions::{ChannelError, ResetError};
    use vst_types::rest::sessions::{PatchChannelBody, ResetBody};
    use vst_types::{AskSupport, CliId, PermissionLevel};

    let home = tempdir().unwrap();
    let vst_dir = home.path().join(".vibe-station");
    std::fs::create_dir_all(&vst_dir).unwrap();
    std::fs::write(
        vst_dir.join("modes.json"),
        serde_json::json!([
            {
                "id": "claude",
                "name": "claude",
                "cli": "claude",
                "context": "",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "model": null,
                "icon": "claude"
            },
            {
                "id": "cursor",
                "name": "cursor",
                "cli": "cursor",
                "context": "",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "model": null,
                "icon": "cursor"
            }
        ])
        .to_string(),
    )
    .unwrap();
    let _home_guard = vst_agents::home::with_home(home.path().to_path_buf());

    // Cursor can't ask on any channel, on every host (unlike OpenCode, whose
    // Terminal Ask depends on the installed version).
    let mut s_cursor_tty = make_session("s-cursor-tty", "cursor");
    s_cursor_tty.channel = Some(Channel::Tmux);
    s_cursor_tty.use_tmux = true;

    let env = setup_env(vec![make_session("s-claude-tty", "claude"), s_cursor_tty]).await;
    // Inherited Ask (sessions stay on PermissionChoice::Inherit).
    env.store
        .set_global_permission_level(PermissionLevel::Ask)
        .await
        .unwrap();

    // Unit check: validate_relaunch_permissions refuses inherited-Ask when
    // current_support is Supported, and allows when Unsupported or None.
    let cursor_plugin = resolve_plugin(CliId::Cursor);
    assert!(matches!(
        validate_relaunch_permissions(
            &env.store,
            "s-claude-tty",
            None,
            cursor_plugin.as_ref(),
            Channel::Tmux,
            Some(AskSupport::Supported),
        )
        .await,
        Err(PermissionRouteError::AskUnsupported(_))
    ));
    validate_relaunch_permissions(
        &env.store,
        "s-claude-tty",
        None,
        cursor_plugin.as_ref(),
        Channel::Tmux,
        Some(AskSupport::Unsupported {
            reason: "already auto",
        }),
    )
    .await
    .expect("already-unsupported inherited-Ask must be allowed on relaunch");
    validate_relaunch_permissions(
        &env.store,
        "s-claude-tty",
        None,
        cursor_plugin.as_ref(),
        Channel::Tmux,
        None,
    )
    .await
    .expect("deleted/unknown current mode must be treated as Relaunch, not Supported");

    // Integration: Claude Tmux (really asking, inherited Ask) -> Reset to Cursor Tmux -> 409 before teardown.
    let err = env
        .routes
        .reset_session(
            "s-claude-tty",
            &ResetBody {
                mode_id: Some("cursor".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(
        matches!(err, ResetError::AskUnsupported(_)),
        "expected ResetError::AskUnsupported, got {err:?}"
    );
    let still_alive = env
        .store
        .get_project("p1")
        .await
        .unwrap()
        .direct_sessions
        .into_iter()
        .find(|s| s.id == "s-claude-tty")
        .unwrap();
    assert!(
        still_alive.archived_at.is_none(),
        "refused reset must not archive the current session"
    );

    // Integration: Claude Tmux (really asking, inherited Ask) -> Channel switch to Cursor Json -> 409.
    let err = env
        .routes
        .patch_session_channel(
            "s-claude-tty",
            PatchChannelBody {
                channel: Channel::Json,
                mode_id: Some("cursor".into()),
            },
        )
        .await
        .unwrap_err();
    assert!(
        matches!(err, ChannelError::AskUnsupported(_)),
        "expected ChannelError::AskUnsupported, got {err:?}"
    );

    // Integration: Cursor Tmux (inherited Ask, already can't ask) -> Start fresh succeeds.
    let res = env
        .routes
        .reset_session("s-cursor-tty", &ResetBody::default())
        .await
        .expect("Start fresh on already-cannot-ask inherited-Ask session must succeed");
    assert_ne!(res.new_session_id, "s-cursor-tty");
}

#[test]
fn ask_unsupported_message_tells_an_agent_caller_a_person_must_change_it() {
    use vst_agents::registry::resolve_plugin;
    use vst_routes::permission_routes::{
        format_ask_unsupported_message, format_ask_unsupported_message_for,
    };
    use vst_types::CliId;

    let cursor = resolve_plugin(CliId::Cursor);
    let human = format_ask_unsupported_message(cursor.as_ref(), Channel::Json);
    assert!(
        human.ends_with("Set this agent to Auto-approve."),
        "{human}"
    );
    assert_eq!(
        human,
        format_ask_unsupported_message_for(cursor.as_ref(), Channel::Json, false)
    );
    let agent = format_ask_unsupported_message_for(cursor.as_ref(), Channel::Json, true);
    assert!(
        agent.ends_with("A person must set this agent to Auto-approve."),
        "{agent}"
    );
    assert!(!agent.contains(". Set this agent"), "{agent}");
}
